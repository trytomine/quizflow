import type {
  UpdateCheckResult,
  UpdateInfoResponse,
  UpdateManifest,
  UpdateSource,
} from '../shared/types';
import {
  APP_REPO_SLUG,
  buildDirectGithubApiLatestUrl,
  buildDirectGithubManifestUrl,
  compareVersions,
  normalizeBaseUrl,
  normalizeMirrorPrefix,
  normalizeVersion,
  parseGithubReleaseApiToManifest,
  validateUpdateManifest,
} from '../shared/version';
import { IS_STATIC_MODE, updateSettingsApi } from './api';
import { checkPwaSwUpdate } from './pwaUpdate';

export const CURRENT_APP_VERSION: string =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()
    ? normalizeVersion(__APP_VERSION__)
    : '1.1.0';

export const DEFAULT_WORKER_URL: string =
  typeof __QUIZFLOW_DEFAULT_WORKER_URL__ === 'string'
    ? __QUIZFLOW_DEFAULT_WORKER_URL__.trim()
    : '';

export async function fetchUpdateInfoApi(): Promise<UpdateInfoResponse> {
  if (IS_STATIC_MODE) {
    return {
      version: CURRENT_APP_VERSION,
      runtimeMode: 'pwa',
      canSelfUpdate: false,
      repo: APP_REPO_SLUG,
      defaultWorkerUrl:
        typeof window !== 'undefined' ? window.location.origin.replace(/\/+$/, '') : '',
      state: 'idle',
    };
  }
  const res = await fetch('/api/update/info', { cache: 'no-store' });
  const data = (await res.json().catch(() => ({}))) as Partial<UpdateInfoResponse> & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `获取版本信息失败 (${res.status})`);
  }
  return data as UpdateInfoResponse;
}

async function fetchDirectGithubManifestBrowser(): Promise<{
  hasRelease: boolean;
  manifest: UpdateManifest | null;
  endpoint: string;
}> {
  // In browser static mode, GitHub API supports CORS reliably while github.com/releases/download may not.
  const apiUrl = buildDirectGithubApiLatestUrl(APP_REPO_SLUG);
  const res = await fetch(apiUrl, {
    method: 'GET',
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (res.status === 404) {
    return { hasRelease: false, manifest: null, endpoint: apiUrl };
  }
  if (!res.ok) {
    throw new Error(`无法连接 GitHub Releases (${res.status})`);
  }
  const data = await res.json().catch(() => null);
  const manifest = parseGithubReleaseApiToManifest(data, APP_REPO_SLUG);
  return { hasRelease: Boolean(manifest), manifest, endpoint: apiUrl };
}

async function fetchWorkerLatestBrowser(baseUrl: string): Promise<{
  hasRelease: boolean;
  manifest: UpdateManifest | null;
  endpoint: string;
}> {
  const endpoint = `${baseUrl}/api/update/latest`;
  const res = await fetch(endpoint, { method: 'GET', cache: 'no-store' });
  const data = (await res.json().catch(() => ({}))) as {
    hasRelease?: boolean;
    manifest?: unknown;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `云端转发服务异常 (${res.status})`);
  }
  if (!data.hasRelease || !data.manifest) {
    return { hasRelease: false, manifest: null, endpoint };
  }
  return {
    hasRelease: true,
    manifest: validateUpdateManifest(data.manifest),
    endpoint,
  };
}

export async function checkForUpdatesApi(opts?: {
  source?: UpdateSource;
  customProxyUrl?: string;
}): Promise<UpdateCheckResult> {
  if (!IS_STATIC_MODE) {
    const res = await fetch('/api/update/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(opts?.source ? { source: opts.source } : {}),
        ...(opts?.customProxyUrl !== undefined ? { customProxyUrl: opts.customProxyUrl } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<UpdateCheckResult> & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || `检查更新失败 (${res.status})`);
    }
    return data as UpdateCheckResult;
  }

  // Static PWA mode: also trigger SW update check in parallel
  void checkPwaSwUpdate();

  const source: UpdateSource = opts?.source ?? 'worker';
  const rawCustomUrl = (opts?.customProxyUrl ?? '').trim();

  let hasRelease = false;
  let manifest: UpdateManifest | null = null;
  let usedChannel: UpdateSource = source;
  let usedEndpoint = '';
  let fallbackNotice: string | undefined;

  if (source === 'worker') {
    const workerBase = rawCustomUrl ? normalizeBaseUrl(rawCustomUrl) : '';
    try {
      const res = await fetchWorkerLatestBrowser(workerBase);
      hasRelease = res.hasRelease;
      manifest = res.manifest;
      usedChannel = 'worker';
      usedEndpoint = res.endpoint;
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : '连接失败';
      const direct = await fetchDirectGithubManifestBrowser();
      hasRelease = direct.hasRelease;
      manifest = direct.manifest;
      usedChannel = 'github';
      usedEndpoint = direct.endpoint;
      fallbackNotice = `云端转发暂不可用（${reason}），已自动降级为直连 GitHub。`;
    }
  } else if (source === 'github') {
    const direct = await fetchDirectGithubManifestBrowser();
    hasRelease = direct.hasRelease;
    manifest = direct.manifest;
    usedChannel = 'github';
    usedEndpoint = direct.endpoint;
  } else {
    const prefix = normalizeMirrorPrefix(rawCustomUrl);
    const endpoint = `${prefix}${buildDirectGithubManifestUrl(APP_REPO_SLUG)}`;
    const res = await fetch(endpoint, { method: 'GET', cache: 'no-store' });
    if (res.status === 404) {
      hasRelease = false;
      manifest = null;
    } else if (!res.ok) {
      throw new Error(`镜像站请求失败 (${res.status})`);
    } else {
      const data = await res.json().catch(() => null);
      hasRelease = Boolean(data);
      manifest = data ? validateUpdateManifest(data) : null;
    }
    usedChannel = 'mirror';
    usedEndpoint = endpoint;
  }

  const checkedAt = new Date().toISOString();
  const hasUpdate = Boolean(manifest && compareVersions(manifest.version, CURRENT_APP_VERSION) > 0);
  void updateSettingsApi({ update: { lastCheckedAt: checkedAt } as never }).catch(() => undefined);

  return {
    currentVersion: CURRENT_APP_VERSION,
    runtimeMode: 'pwa',
    canSelfUpdate: false,
    hasRelease,
    hasUpdate,
    ...(manifest
      ? {
          latestVersion: manifest.version,
          tag: manifest.tag,
          publishedAt: manifest.publishedAt,
          releaseUrl: manifest.releaseUrl,
          notes: manifest.notes,
          ...(manifest.updateZip ? { updateZip: manifest.updateZip } : {}),
        }
      : {}),
    usedChannel,
    usedEndpoint,
    ...(fallbackNotice ? { fallbackNotice } : {}),
    checkedAt,
  };
}

export async function applyOnlineUpdateApi(opts: {
  tag?: string;
  source?: UpdateSource;
  customProxyUrl?: string;
}): Promise<{ ok: boolean; targetVersion: string; restarting: boolean; launcherManaged: boolean }> {
  const res = await fetch('/api/update/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    targetVersion?: string;
    restarting?: boolean;
    launcherManaged?: boolean;
    error?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `应用更新失败 (${res.status})`);
  }
  return {
    ok: true,
    targetVersion: data.targetVersion || '',
    restarting: Boolean(data.restarting),
    launcherManaged: Boolean(data.launcherManaged),
  };
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取更新包文件失败。'));
    reader.readAsDataURL(file);
  });
}

export async function applyLocalUpdateZipApi(
  file: File,
): Promise<{ ok: boolean; targetVersion: string; restarting: boolean; launcherManaged: boolean }> {
  const base64 = await readFileAsBase64(file);
  const res = await fetch('/api/update/apply-local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ base64 }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    targetVersion?: string;
    restarting?: boolean;
    launcherManaged?: boolean;
    error?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `导入更新包失败 (${res.status})`);
  }
  return {
    ok: true,
    targetVersion: data.targetVersion || '',
    restarting: Boolean(data.restarting),
    launcherManaged: Boolean(data.launcherManaged),
  };
}

export async function waitForServerRestart(
  expectedVersion?: string,
  timeoutMs = 35000,
): Promise<{ ok: boolean; version?: string }> {
  await new Promise((r) => window.setTimeout(r, 1500));
  const deadline = Date.now() + timeoutMs;
  let sawDisconnect = false;

  while (Date.now() < deadline) {
    try {
      const res = await fetch('/api/update/info', { cache: 'no-store' });
      if (res.ok) {
        const info = (await res.json().catch(() => null)) as UpdateInfoResponse | null;
        if (info && info.state !== 'restarting') {
          if (expectedVersion && info.version === normalizeVersion(expectedVersion)) {
            return { ok: true, version: info.version };
          }
          if (sawDisconnect) {
            return { ok: true, version: info.version };
          }
        }
      }
    } catch {
      sawDisconnect = true;
    }
    await new Promise((r) => window.setTimeout(r, 1000));
  }
  return { ok: false };
}
