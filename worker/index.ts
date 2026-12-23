import {
  mergeBankProgress,
  validateProgressSnapshot,
  validateSyncCode,
} from '../shared/engine.js';
import type { BankProgress, CloudSyncResponse, ProgressSnapshot } from '../shared/types.js';

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface FetcherLike {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  ASSETS?: FetcherLike;
  SYNC_KV?: KVNamespaceLike;
}

const MAX_SYNC_BODY_BYTES = 512 * 1024;
const SYNC_KV_TTL_SECONDS = 180 * 24 * 60 * 60; // 180 days
const textEncoder = new TextEncoder();

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-QuizFlow-Sync-Code',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

async function hashSyncKey(normalizedCode: string): Promise<string> {
  const data = textEncoder.encode(`quizflow-sync-v1:${normalizedCode}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `sync:${hex}`;
}

function readSyncCodeFromRequest(request: Request): { code?: string; error?: string } {
  const raw = request.headers.get('X-QuizFlow-Sync-Code');
  if (!raw || !raw.trim()) {
    return { error: '缺少同步码请求头（X-QuizFlow-Sync-Code）。' };
  }
  try {
    return { code: validateSyncCode(raw) };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : '同步码格式无效。' };
  }
}

async function handleSyncRequest(request: Request, env: WorkerEnv, pathname: string): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (pathname === '/api/sync/health' && method === 'GET') {
    return jsonResponse({
      ok: true,
      kvConfigured: Boolean(env.SYNC_KV),
      maxBytes: MAX_SYNC_BODY_BYTES,
    });
  }

  if (pathname === '/api/sync' && method === 'GET') {
    const parsedCode = readSyncCodeFromRequest(request);
    if (!parsedCode.code) return errorResponse(parsedCode.error ?? '同步码无效。', 400);
    if (!env.SYNC_KV) {
      return errorResponse('云端同步存储（SYNC_KV）尚未绑定，请在 Cloudflare 中绑定 KV 命名空间。', 503);
    }

    const kvKey = await hashSyncKey(parsedCode.code);
    const raw = await env.SYNC_KV.get(kvKey);
    if (!raw) {
      return jsonResponse({ exists: false, snapshot: null, updatedAt: null });
    }
    try {
      const snapshot = validateProgressSnapshot(JSON.parse(raw));
      return jsonResponse({
        exists: true,
        snapshot,
        updatedAt: snapshot.exportedAt,
      });
    } catch {
      return jsonResponse({ exists: false, snapshot: null, updatedAt: null });
    }
  }

  if (pathname === '/api/sync' && method === 'DELETE') {
    const parsedCode = readSyncCodeFromRequest(request);
    if (!parsedCode.code) return errorResponse(parsedCode.error ?? '同步码无效。', 400);
    if (!env.SYNC_KV) {
      return errorResponse('云端同步存储（SYNC_KV）尚未绑定，请在 Cloudflare 中绑定 KV 命名空间。', 503);
    }

    const kvKey = await hashSyncKey(parsedCode.code);
    await env.SYNC_KV.delete(kvKey);
    return jsonResponse({ ok: true });
  }

  if (pathname === '/api/sync/merge' && method === 'POST') {
    const parsedCode = readSyncCodeFromRequest(request);
    if (!parsedCode.code) return errorResponse(parsedCode.error ?? '同步码无效。', 400);
    if (!env.SYNC_KV) {
      return errorResponse('云端同步存储（SYNC_KV）尚未绑定，请在 Cloudflare 中绑定 KV 命名空间。', 503);
    }

    const contentLengthHeader = request.headers.get('Content-Length');
    if (contentLengthHeader) {
      const declaredLen = Number(contentLengthHeader);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_SYNC_BODY_BYTES) {
        return errorResponse('进度数据超过 512 KB 上限，无法同步。', 413);
      }
    }

    const rawBody = await request.text();
    if (textEncoder.encode(rawBody).byteLength > MAX_SYNC_BODY_BYTES) {
      return errorResponse('进度数据超过 512 KB 上限，无法同步。', 413);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return errorResponse('请求体不是有效的 JSON。', 400);
    }

    const rawSnapshot =
      payload && typeof payload === 'object' && 'snapshot' in payload
        ? (payload as { snapshot: unknown }).snapshot
        : payload;

    let clientSnapshot: ProgressSnapshot;
    try {
      clientSnapshot = validateProgressSnapshot(rawSnapshot);
    } catch (err: unknown) {
      return errorResponse(err instanceof Error ? err.message : '进度快照格式无效。', 400);
    }

    const kvKey = await hashSyncKey(parsedCode.code);
    const existingRaw = await env.SYNC_KV.get(kvKey);
    let cloudSnapshot: ProgressSnapshot | null = null;
    if (existingRaw) {
      try {
        cloudSnapshot = validateProgressSnapshot(JSON.parse(existingRaw));
      } catch {
        cloudSnapshot = null;
      }
    }

    const nowIso = new Date().toISOString();
    const mergedBanks: Record<string, BankProgress> = {};
    const allBankIds = new Set<string>([
      ...Object.keys(cloudSnapshot?.banks ?? {}),
      ...Object.keys(clientSnapshot.banks),
    ]);

    let cloudChanged = false;
    let addedCount = 0;
    let updatedCount = 0;
    let keptCloudCount = 0;

    for (const bankId of allBankIds) {
      const cloudBank = cloudSnapshot?.banks[bankId];
      const clientBank = clientSnapshot.banks[bankId];

      if (cloudBank && !clientBank) {
        mergedBanks[bankId] = cloudBank;
        keptCloudCount += Object.keys(cloudBank.records).length;
        continue;
      }

      if (!cloudBank && clientBank) {
        mergedBanks[bankId] = clientBank;
        const count = Object.keys(clientBank.records).length;
        addedCount += count;
        if (count > 0 || !cloudSnapshot) {
          cloudChanged = true;
        }
        continue;
      }

      if (cloudBank && clientBank) {
        const res = mergeBankProgress(cloudBank, clientBank, nowIso);
        mergedBanks[bankId] = res.progress;
        addedCount += res.addedCount;
        updatedCount += res.updatedCount;
        keptCloudCount += res.keptLocalCount;
        if (res.addedCount > 0 || res.updatedCount > 0) {
          cloudChanged = true;
        }
      }
    }

    const updatedAt = !cloudSnapshot || cloudChanged ? nowIso : cloudSnapshot.exportedAt;
    const mergedSnapshot: ProgressSnapshot = {
      format: 'quizflow-progress-v1',
      exportedAt: updatedAt,
      banks: mergedBanks,
    };

    const mergedJson = JSON.stringify(mergedSnapshot);
    if (textEncoder.encode(mergedJson).byteLength > MAX_SYNC_BODY_BYTES) {
      return errorResponse('合并后的进度数据超过 512 KB 上限，无法写入云端。', 413);
    }

    const shouldWrite = !cloudSnapshot || cloudChanged;
    if (shouldWrite) {
      await env.SYNC_KV.put(kvKey, mergedJson, { expirationTtl: SYNC_KV_TTL_SECONDS });
    }

    const responseBody: CloudSyncResponse = {
      snapshot: mergedSnapshot,
      updatedAt,
      wroteCloud: shouldWrite,
      stats: {
        totalBanks: Object.keys(mergedBanks).length,
        addedCount,
        updatedCount,
        keptCloudCount,
      },
    };
    return jsonResponse(responseBody, 200);
  }

  return errorResponse('Not found', 404);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync' || url.pathname.startsWith('/api/sync/')) {
      return handleSyncRequest(request, env, url.pathname);
    }
    if (url.pathname.startsWith('/api/')) {
      if (request.method.toUpperCase() === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      return errorResponse('Not found', 404);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};
