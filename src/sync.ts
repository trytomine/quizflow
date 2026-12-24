import type {
  AppSettings,
  CloudSyncResponse,
  ProgressMergeStats,
  ProgressSnapshot,
} from '../shared/types';
import { validateSyncCode } from '../shared/engine';
import {
  IS_STATIC_MODE,
  exportProgressSnapshotApi,
  mergeProgressSnapshotApi,
  updateSettingsApi,
} from './api';

export interface RunCloudSyncResult {
  settings: AppSettings;
  localMerge: ProgressMergeStats;
  cloudStats: CloudSyncResponse['stats'];
  syncedAt: string;
  wroteCloud: boolean;
}

export interface PullCloudSyncResult {
  exists: boolean;
  updated: boolean;
  cloudUpdatedAt: string | null;
  localMerge: ProgressMergeStats | null;
  settings?: AppSettings;
}

export function normalizeSyncServerUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('云同步地址格式无效，请填写完整的 https://... 网址。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('云同步地址必须以 https:// 或 http:// 开头。');
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${basePath}`;
}

export function resolveSyncBaseUrl(serverUrl?: string): string {
  const normalized = normalizeSyncServerUrl(serverUrl);
  if (normalized) return normalized;
  if (IS_STATIC_MODE) return '';
  throw new Error('请先填写已部署的 Cloudflare 网页版地址（例如 https://quizflow.xxx.workers.dev）。');
}

export function buildSyncPairUrl(code: string, serverUrl?: string): string | null {
  let normalizedCode: string;
  try {
    normalizedCode = validateSyncCode(code);
  } catch {
    return null;
  }

  let origin = '';
  if (IS_STATIC_MODE && typeof window !== 'undefined') {
    origin = window.location.origin.replace(/\/+$/, '');
  } else {
    try {
      origin = normalizeSyncServerUrl(serverUrl);
    } catch {
      return null;
    }
  }
  if (!origin) return null;
  return `${origin}/#sync=${encodeURIComponent(normalizedCode)}`;
}

function formatSyncNetworkError(err: unknown): string {
  if (err instanceof Error && err.message) {
    if (/failed to fetch|networkerror|load failed/i.test(err.message)) {
      return '无法连接到云同步服务，请检查网络与 Cloudflare 网页版地址是否正确。';
    }
    return err.message;
  }
  return '云同步请求失败，请稍后重试。';
}

export async function checkSyncHealth(
  serverUrl?: string,
): Promise<{ ok: boolean; kvConfigured: boolean; maxBytes?: number }> {
  const baseUrl = resolveSyncBaseUrl(serverUrl);
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/sync/health`, { method: 'GET' });
  } catch (err: unknown) {
    throw new Error(formatSyncNetworkError(err));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `云同步服务检查失败 (${res.status})`);
  }
  return data as { ok: boolean; kvConfigured: boolean; maxBytes?: number };
}

export async function runCloudSync(opts: {
  code: string;
  serverUrl?: string;
  autoSync?: boolean;
}): Promise<RunCloudSyncResult> {
  const normalizedCode = validateSyncCode(opts.code);
  const normalizedServerUrl = normalizeSyncServerUrl(opts.serverUrl);
  const baseUrl = resolveSyncBaseUrl(normalizedServerUrl);

  const localSnapshot = await exportProgressSnapshotApi();

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/sync/merge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-QuizFlow-Sync-Code': normalizedCode,
      },
      body: JSON.stringify({ snapshot: localSnapshot }),
    });
  } catch (err: unknown) {
    throw new Error(formatSyncNetworkError(err));
  }

  const rawText = await res.text().catch(() => '');
  let parsed: Record<string, unknown> = {};
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }

  if (!res.ok) {
    const serverMsg = typeof parsed.error === 'string' ? parsed.error : '';
    if (res.status === 404) {
      throw new Error('该地址尚未启用云端同步接口，请确认 Cloudflare 已部署最新版 Worker。');
    }
    if (res.status === 413) {
      throw new Error(serverMsg || '进度数据超过 512 KB 上限，无法同步。');
    }
    if (res.status === 503) {
      throw new Error(serverMsg || '云端同步存储（SYNC_KV）尚未绑定。');
    }
    throw new Error(serverMsg || `云同步失败 (${res.status})`);
  }

  const cloudData = parsed as unknown as CloudSyncResponse;
  if (!cloudData || !cloudData.snapshot) {
    throw new Error('云同步返回数据异常，请确认 Cloudflare 网页版地址填写正确。');
  }

  const localMerge = await mergeProgressSnapshotApi(cloudData.snapshot);
  const syncedAt = cloudData.updatedAt || new Date().toISOString();
  const updatedSettings = await updateSettingsApi({
    sync: {
      code: normalizedCode,
      serverUrl: normalizedServerUrl,
      lastSyncedAt: syncedAt,
      ...(opts.autoSync !== undefined ? { autoSync: opts.autoSync } : {}),
    },
  });

  return {
    settings: updatedSettings,
    localMerge,
    cloudStats: cloudData.stats,
    syncedAt,
    wroteCloud: Boolean(cloudData.wroteCloud),
  };
}

export async function pullCloudSyncIfNewer(opts: {
  code: string;
  serverUrl?: string;
  lastSyncedAt?: string;
  forceMerge?: boolean;
}): Promise<PullCloudSyncResult> {
  const normalizedCode = validateSyncCode(opts.code);
  const normalizedServerUrl = normalizeSyncServerUrl(opts.serverUrl);
  const baseUrl = resolveSyncBaseUrl(normalizedServerUrl);

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/sync`, {
      method: 'GET',
      headers: {
        'X-QuizFlow-Sync-Code': normalizedCode,
      },
    });
  } catch (err: unknown) {
    throw new Error(formatSyncNetworkError(err));
  }

  const rawText = await res.text().catch(() => '');
  let parsed: Record<string, unknown> = {};
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }

  if (!res.ok) {
    const serverMsg = typeof parsed.error === 'string' ? parsed.error : '';
    if (res.status === 404) {
      throw new Error('该地址尚未启用云端同步接口，请确认 Cloudflare 已部署最新版 Worker。');
    }
    if (res.status === 503) {
      throw new Error(serverMsg || '云端同步存储（SYNC_KV）尚未绑定。');
    }
    throw new Error(serverMsg || `检查云端进度失败 (${res.status})`);
  }

  const data = parsed as {
    exists?: boolean;
    snapshot?: ProgressSnapshot | null;
    updatedAt?: string | null;
  };

  if (!data.exists || !data.snapshot) {
    return {
      exists: false,
      updated: false,
      cloudUpdatedAt: null,
      localMerge: null,
    };
  }

  const cloudUpdatedAt = typeof data.updatedAt === 'string' && data.updatedAt.trim()
    ? data.updatedAt.trim()
    : null;

  if (!opts.forceMerge && opts.lastSyncedAt && cloudUpdatedAt) {
    const cloudTs = Date.parse(cloudUpdatedAt);
    const localTs = Date.parse(opts.lastSyncedAt);
    if (Number.isFinite(cloudTs) && Number.isFinite(localTs) && cloudTs <= localTs) {
      return {
        exists: true,
        updated: false,
        cloudUpdatedAt,
        localMerge: null,
      };
    }
  }

  const localMerge = await mergeProgressSnapshotApi(data.snapshot);
  const syncedAt = cloudUpdatedAt || new Date().toISOString();
  const updatedSettings = await updateSettingsApi({
    sync: {
      code: normalizedCode,
      serverUrl: normalizedServerUrl,
      lastSyncedAt: syncedAt,
    },
  });

  return {
    exists: true,
    updated: localMerge.addedCount > 0 || localMerge.updatedCount > 0,
    cloudUpdatedAt,
    localMerge,
    settings: updatedSettings,
  };
}

export async function clearCloudSyncData(opts: {
  code: string;
  serverUrl?: string;
}): Promise<void> {
  const normalizedCode = validateSyncCode(opts.code);
  const baseUrl = resolveSyncBaseUrl(opts.serverUrl);

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/sync`, {
      method: 'DELETE',
      headers: {
        'X-QuizFlow-Sync-Code': normalizedCode,
      },
    });
  } catch (err: unknown) {
    throw new Error(formatSyncNetworkError(err));
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data as { error?: string }).error;
    if (res.status === 404) {
      throw new Error('该地址尚未启用云端同步接口。');
    }
    throw new Error(msg || `清空云端副本失败 (${res.status})`);
  }
}
