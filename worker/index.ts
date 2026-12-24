import {
  mergeBankProgress,
  validateProgressSnapshot,
  validateSyncCode,
} from '../shared/engine.js';
import {
  APP_REPO_SLUG,
  UPDATE_MANIFEST_ASSET,
  UPDATE_ZIP_ASSET,
  buildDirectGithubApiLatestUrl,
  buildDirectGithubAssetUrl,
  buildDirectGithubManifestUrl,
  isAllowedProxyAsset,
  isSafeUpdateTag,
  parseGithubReleaseApiToManifest,
  validateUpdateManifest,
} from '../shared/version.js';
import type {
  BankProgress,
  CloudSyncResponse,
  ProgressSnapshot,
  UpdateManifest,
} from '../shared/types.js';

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
  DISABLE_UPDATE_PROXY?: string;
  GITHUB_REPO?: string;
}

interface EdgeCacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

function getEdgeCache(): EdgeCacheLike | null {
  try {
    const g = globalThis as unknown as { caches?: { default?: EdgeCacheLike } };
    return g.caches?.default ?? null;
  } catch {
    return null;
  }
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

const UPDATE_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function updateJsonResponse(body: unknown, status = 200, cacheSeconds = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control':
        cacheSeconds > 0
          ? `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`
          : 'no-store',
      ...UPDATE_CORS_HEADERS,
    },
  });
}

async function fetchLatestManifestFromGithub(
  repo: string,
): Promise<{ hasRelease: boolean; manifest: UpdateManifest | null; error?: string }> {
  // Primary: direct release asset CDN (no GitHub REST API 60/hr IP rate limit)
  try {
    const manifestRes = await fetch(buildDirectGithubManifestUrl(repo), {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'QuizFlow-Update-Worker/1.1',
        Accept: 'application/json',
      },
    });
    if (manifestRes.ok) {
      const raw = await manifestRes.json().catch(() => null);
      if (raw) {
        return { hasRelease: true, manifest: validateUpdateManifest(raw) };
      }
    }
  } catch {
    // Fall through to GitHub REST API fallback
  }

  // Fallback: GitHub REST API /releases/latest
  const apiRes = await fetch(buildDirectGithubApiLatestUrl(repo), {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'User-Agent': 'QuizFlow-Update-Worker/1.1',
      Accept: 'application/vnd.github+json',
    },
  });

  if (apiRes.status === 404) {
    return { hasRelease: false, manifest: null };
  }
  if (!apiRes.ok) {
    return {
      hasRelease: false,
      manifest: null,
      error: `GitHub Releases 接口返回异常 (${apiRes.status})`,
    };
  }

  const json = await apiRes.json().catch(() => null);
  const manifest = parseGithubReleaseApiToManifest(json, repo);
  if (!manifest) {
    return { hasRelease: false, manifest: null };
  }
  return { hasRelease: true, manifest };
}

async function handleUpdateProxyRequest(
  request: Request,
  env: WorkerEnv,
  pathname: string,
  url: URL,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: UPDATE_CORS_HEADERS });
  }
  if (method !== 'GET') {
    return updateJsonResponse({ error: 'Method not allowed' }, 405);
  }

  const disabledFlag = (env.DISABLE_UPDATE_PROXY ?? '').trim().toLowerCase();
  if (disabledFlag === '1' || disabledFlag === 'true') {
    return updateJsonResponse(
      { error: '云端更新转发已暂时关闭，客户端将自动改用直连 GitHub。', disabled: true },
      503,
    );
  }

  const repo = (env.GITHUB_REPO ?? APP_REPO_SLUG).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return updateJsonResponse({ error: '服务端 GITHUB_REPO 配置无效。' }, 500);
  }

  const edgeCache = getEdgeCache();

  if (pathname === '/api/update/latest') {
    const cacheKey = new Request(`https://cache.quizflow.internal/update-latest/${repo}`);
    if (edgeCache) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          const headers = new Headers(cached.headers);
          for (const [k, v] of Object.entries(UPDATE_CORS_HEADERS)) {
            headers.set(k, v);
          }
          return new Response(cached.body, { status: cached.status, headers });
        }
      } catch {
        // ignore cache read errors
      }
    }

    let result: { hasRelease: boolean; manifest: UpdateManifest | null; error?: string };
    try {
      result = await fetchLatestManifestFromGithub(repo);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '无法连接 GitHub Releases。';
      return updateJsonResponse({ error: msg }, 502);
    }

    if (result.error) {
      return updateJsonResponse({ error: result.error }, 502);
    }

    const cacheTtl = result.hasRelease ? 300 : 120;
    const response = updateJsonResponse(
      {
        ok: true,
        hasRelease: result.hasRelease,
        manifest: result.manifest,
        cachedAt: new Date().toISOString(),
      },
      200,
      cacheTtl,
    );

    if (edgeCache) {
      try {
        await edgeCache.put(cacheKey, response.clone());
      } catch {
        // ignore cache write errors
      }
    }
    return response;
  }

  if (pathname === '/api/update/download') {
    const tag = (url.searchParams.get('tag') ?? '').trim();
    const asset = (url.searchParams.get('asset') ?? UPDATE_ZIP_ASSET).trim();
    if (!tag || !isSafeUpdateTag(tag)) {
      return updateJsonResponse({ error: '无效的版本标签（tag）参数。' }, 400);
    }
    if (!isAllowedProxyAsset(asset)) {
      return updateJsonResponse(
        { error: '仅允许转发轻量更新包（quizflow-update.zip）或更新清单。' },
        403,
      );
    }

    const cacheKey = new Request(
      `https://cache.quizflow.internal/update-download/${repo}/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`,
    );
    if (edgeCache) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          const headers = new Headers(cached.headers);
          for (const [k, v] of Object.entries(UPDATE_CORS_HEADERS)) {
            headers.set(k, v);
          }
          return new Response(cached.body, { status: cached.status, headers });
        }
      } catch {
        // ignore cache read errors
      }
    }

    let upstream: Response;
    try {
      upstream = await fetch(buildDirectGithubAssetUrl(tag, asset, repo), {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': 'QuizFlow-Update-Worker/1.1',
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '拉取 GitHub 更新包失败。';
      return updateJsonResponse({ error: msg }, 502);
    }

    if (!upstream.ok) {
      return updateJsonResponse(
        { error: upstream.status === 404 ? '未找到对应版本的更新包文件。' : `拉取更新包失败 (${upstream.status})` },
        upstream.status === 404 ? 404 : 502,
      );
    }

    const headers = new Headers(UPDATE_CORS_HEADERS);
    headers.set(
      'Content-Type',
      asset === UPDATE_MANIFEST_ASSET ? 'application/json; charset=utf-8' : 'application/zip',
    );
    headers.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    headers.set('X-QuizFlow-Update-Proxy', '1');
    const contentLength = upstream.headers.get('Content-Length');
    if (contentLength) {
      headers.set('Content-Length', contentLength);
    }

    const response = new Response(upstream.body, { status: 200, headers });
    if (edgeCache) {
      try {
        await edgeCache.put(cacheKey, response.clone());
      } catch {
        // ignore cache write errors
      }
    }
    return response;
  }

  return updateJsonResponse({ error: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync' || url.pathname.startsWith('/api/sync/')) {
      return handleSyncRequest(request, env, url.pathname);
    }
    if (url.pathname === '/api/update' || url.pathname.startsWith('/api/update/')) {
      return handleUpdateProxyRequest(request, env, url.pathname, url);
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
