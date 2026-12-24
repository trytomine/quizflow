import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import AdmZip from 'adm-zip';
import { PROJECT_ROOT, getSettings, saveSettings } from '../shared/store.js';
import {
  APP_REPO_SLUG,
  UPDATE_ZIP_ASSET,
  buildDirectGithubApiLatestUrl,
  buildDirectGithubAssetUrl,
  buildDirectGithubManifestUrl,
  compareVersions,
  isSafeUpdateTag,
  normalizeBaseUrl,
  normalizeMirrorPrefix,
  normalizeVersion,
  parseGithubReleaseApiToManifest,
  validateUpdateManifest,
} from '../shared/version.js';
import type {
  UpdateCheckResult,
  UpdateInfoResponse,
  UpdateManifest,
  UpdateSource,
} from '../shared/types.js';

declare const __APP_VERSION__: string | undefined;
declare const __QUIZFLOW_DEFAULT_WORKER_URL__: string | undefined;

export const EXIT_CODE_RESTART_FOR_UPDATE = 42;
export const MAX_UPDATE_ZIP_BYTES = 50 * 1024 * 1024; // 50 MB safety cap

export const ALLOWED_TOP_LEVEL_ENTRIES = new Set([
  'app',
  'dist',
  '启动QuizFlow.bat',
  '使用说明.txt',
  'README.md',
]);

export const FORBIDDEN_TOP_LEVEL_ENTRIES = new Set([
  'data',
  'runtime',
  '.update',
  '.git',
  'node_modules',
]);

let currentUpdateState: {
  state: UpdateInfoResponse['state'];
  message?: string;
} = { state: 'idle' };

let activeUpdateInFlight = false;

export function getDefaultWorkerUrl(): string {
  const fromEnv = (process.env.QUIZFLOW_DEFAULT_WORKER_URL ?? '').trim();
  if (fromEnv) return fromEnv;
  if (typeof __QUIZFLOW_DEFAULT_WORKER_URL__ === 'string' && __QUIZFLOW_DEFAULT_WORKER_URL__.trim()) {
    return __QUIZFLOW_DEFAULT_WORKER_URL__.trim();
  }
  return '';
}

function readCurrentVersion(projectRoot: string, isPortable: boolean): string {
  const candidates = isPortable
    ? [path.join(projectRoot, 'app', 'version.json'), path.join(projectRoot, 'package.json')]
    : [path.join(projectRoot, 'package.json'), path.join(projectRoot, 'app', 'version.json')];

  for (const filePath of candidates) {
    try {
      const raw = fsSync.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return normalizeVersion(parsed.version);
      }
    } catch {
      // try next candidate
    }
  }
  if (typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()) {
    return normalizeVersion(__APP_VERSION__);
  }
  return '1.1.0';
}

export function detectRuntimeInfo(projectRoot = PROJECT_ROOT): UpdateInfoResponse {
  const hasRuntimeNode = fsSync.existsSync(path.join(projectRoot, 'runtime', 'node.exe'));
  const hasBundledServer = fsSync.existsSync(path.join(projectRoot, 'app', 'server.mjs'));
  const hasGitDir = fsSync.existsSync(path.join(projectRoot, '.git'));
  const isPortable = hasRuntimeNode && hasBundledServer && !hasGitDir;

  return {
    version: readCurrentVersion(projectRoot, isPortable),
    runtimeMode: isPortable ? 'portable' : 'source',
    canSelfUpdate: isPortable,
    repo: APP_REPO_SLUG,
    defaultWorkerUrl: getDefaultWorkerUrl(),
    state: currentUpdateState.state,
    ...(currentUpdateState.message ? { message: currentUpdateState.message } : {}),
  };
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 10000): Promise<Response> {
  return fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': 'QuizFlow-Desktop/1.1',
      Accept: 'application/json',
    },
  });
}

async function fetchDirectGithubManifest(): Promise<{
  hasRelease: boolean;
  manifest: UpdateManifest | null;
  endpoint: string;
}> {
  const manifestUrl = buildDirectGithubManifestUrl(APP_REPO_SLUG);
  try {
    const res = await fetchJsonWithTimeout(manifestUrl, 10000);
    if (res.ok) {
      const raw = await res.json().catch(() => null);
      if (raw) {
        return {
          hasRelease: true,
          manifest: validateUpdateManifest(raw),
          endpoint: manifestUrl,
        };
      }
    }
  } catch {
    // fall through to API fallback
  }

  const apiUrl = buildDirectGithubApiLatestUrl(APP_REPO_SLUG);
  const apiRes = await fetch(apiUrl, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(10000),
    headers: {
      'User-Agent': 'QuizFlow-Desktop/1.1',
      Accept: 'application/vnd.github+json',
    },
  });
  if (apiRes.status === 404) {
    return { hasRelease: false, manifest: null, endpoint: apiUrl };
  }
  if (!apiRes.ok) {
    throw new Error(`无法获取 GitHub 最新版本 (${apiRes.status})。`);
  }
  const data = await apiRes.json().catch(() => null);
  const manifest = parseGithubReleaseApiToManifest(data, APP_REPO_SLUG);
  return {
    hasRelease: Boolean(manifest),
    manifest,
    endpoint: apiUrl,
  };
}

async function fetchWorkerLatestManifest(workerBaseUrl: string): Promise<{
  hasRelease: boolean;
  manifest: UpdateManifest | null;
  endpoint: string;
}> {
  const endpoint = `${workerBaseUrl}/api/update/latest`;
  const res = await fetchJsonWithTimeout(endpoint, 10000);
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    hasRelease?: boolean;
    manifest?: unknown;
    error?: string;
    disabled?: boolean;
  };
  if (!res.ok) {
    throw new Error(data.error || `云端转发服务返回异常 (${res.status})`);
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

async function fetchMirrorLatestManifest(mirrorPrefix: string): Promise<{
  hasRelease: boolean;
  manifest: UpdateManifest | null;
  endpoint: string;
}> {
  const endpoint = `${mirrorPrefix}${buildDirectGithubManifestUrl(APP_REPO_SLUG)}`;
  const res = await fetchJsonWithTimeout(endpoint, 12000);
  if (res.status === 404) {
    return { hasRelease: false, manifest: null, endpoint };
  }
  if (!res.ok) {
    throw new Error(`镜像站请求失败 (${res.status})，请检查镜像前缀是否正确。`);
  }
  const data = await res.json().catch(() => null);
  return {
    hasRelease: true,
    manifest: validateUpdateManifest(data),
    endpoint,
  };
}

export async function checkForUpdatesServer(opts?: {
  source?: UpdateSource;
  customProxyUrl?: string;
  projectRoot?: string;
}): Promise<UpdateCheckResult> {
  const projectRoot = opts?.projectRoot ?? PROJECT_ROOT;
  const info = detectRuntimeInfo(projectRoot);
  const settings = await getSettings();

  const source: UpdateSource = opts?.source ?? settings.update?.source ?? 'worker';
  const rawCustomUrl =
    opts?.customProxyUrl !== undefined
      ? opts.customProxyUrl
      : (settings.update?.customProxyUrl ?? '');

  let hasRelease = false;
  let manifest: UpdateManifest | null = null;
  let usedChannel: UpdateSource = source;
  let usedEndpoint = '';
  let fallbackNotice: string | undefined;

  if (source === 'worker') {
    const rawWorkerCandidate =
      rawCustomUrl.trim() ||
      (settings.sync?.serverUrl ?? '').trim() ||
      info.defaultWorkerUrl.trim();
    let workerBase = '';
    if (rawWorkerCandidate) {
      workerBase = normalizeBaseUrl(rawWorkerCandidate);
    }

    if (workerBase) {
      try {
        const res = await fetchWorkerLatestManifest(workerBase);
        hasRelease = res.hasRelease;
        manifest = res.manifest;
        usedChannel = 'worker';
        usedEndpoint = res.endpoint;
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : '连接超时';
        const direct = await fetchDirectGithubManifest();
        hasRelease = direct.hasRelease;
        manifest = direct.manifest;
        usedChannel = 'github';
        usedEndpoint = direct.endpoint;
        fallbackNotice = `云端转发暂不可用（${reason}），已自动降级为直连 GitHub。`;
      }
    } else {
      const direct = await fetchDirectGithubManifest();
      hasRelease = direct.hasRelease;
      manifest = direct.manifest;
      usedChannel = 'github';
      usedEndpoint = direct.endpoint;
      fallbackNotice = '尚未配置云端转发地址，已自动直连 GitHub（可在下方填写你的 Cloudflare 网页地址以启用加速转发）。';
    }
  } else if (source === 'github') {
    const direct = await fetchDirectGithubManifest();
    hasRelease = direct.hasRelease;
    manifest = direct.manifest;
    usedChannel = 'github';
    usedEndpoint = direct.endpoint;
  } else {
    const prefix = normalizeMirrorPrefix(rawCustomUrl);
    const res = await fetchMirrorLatestManifest(prefix);
    hasRelease = res.hasRelease;
    manifest = res.manifest;
    usedChannel = 'mirror';
    usedEndpoint = res.endpoint;
  }

  const checkedAt = new Date().toISOString();
  const hasUpdate = Boolean(manifest && compareVersions(manifest.version, info.version) > 0);

  void saveSettings({
    update: {
      autoCheck: settings.update?.autoCheck ?? true,
      source: settings.update?.source ?? 'worker',
      customProxyUrl: settings.update?.customProxyUrl ?? '',
      ...(settings.update?.ignoredVersion ? { ignoredVersion: settings.update.ignoredVersion } : {}),
      lastCheckedAt: checkedAt,
    },
  }).catch(() => undefined);

  return {
    currentVersion: info.version,
    runtimeMode: info.runtimeMode,
    canSelfUpdate: info.canSelfUpdate,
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

function buildApplyPendingScript(): string {
  return `import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const rootDir = path.resolve(args[0] || process.cwd());
const waitPidIdx = args.indexOf('--wait-pid');
const waitPid = waitPidIdx >= 0 ? Number(args[waitPidIdx + 1]) : 0;
const shouldRelaunch = args.includes('--relaunch');
const allowBatOverwrite = args.includes('--allow-bat-overwrite');

const updateDir = path.join(rootDir, '.update');
const pendingDir = path.join(updateDir, 'pending');
const backupDir = path.join(updateDir, 'backup');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function copyRecursive(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function replaceDir(src, dest) {
  await fs.rm(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await copyRecursive(src, dest);
}

async function main() {
  if (waitPid > 0) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && isPidAlive(waitPid)) {
      await sleep(150);
    }
    await sleep(250);
  }

  const pendingServer = path.join(pendingDir, 'app', 'server.mjs');
  const pendingIndex = path.join(pendingDir, 'dist', 'index.html');
  if (!fsSync.existsSync(pendingServer) || !fsSync.existsSync(pendingIndex)) {
    throw new Error('Pending update is incomplete (missing app/server.mjs or dist/index.html).');
  }

  // Backup existing app/ and dist/ (NEVER touch data/ or runtime/)
  await fs.rm(backupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  await fs.mkdir(backupDir, { recursive: true });
  const appDir = path.join(rootDir, 'app');
  const distDir = path.join(rootDir, 'dist');
  if (fsSync.existsSync(appDir)) {
    await copyRecursive(appDir, path.join(backupDir, 'app'));
  }
  if (fsSync.existsSync(distDir)) {
    await copyRecursive(distDir, path.join(backupDir, 'dist'));
  }

  try {
    await replaceDir(path.join(pendingDir, 'app'), appDir);
    await replaceDir(path.join(pendingDir, 'dist'), distDir);

    const docFiles = ['使用说明.txt', 'README.md'];
    if (allowBatOverwrite) {
      docFiles.push('启动QuizFlow.bat');
    }
    for (const fileName of docFiles) {
      const srcFile = path.join(pendingDir, fileName);
      if (fsSync.existsSync(srcFile)) {
        await fs.copyFile(srcFile, path.join(rootDir, fileName));
      }
    }
  } catch (err) {
    // Automatic rollback
    try {
      if (fsSync.existsSync(path.join(backupDir, 'app'))) {
        await replaceDir(path.join(backupDir, 'app'), appDir);
      }
      if (fsSync.existsSync(path.join(backupDir, 'dist'))) {
        await replaceDir(path.join(backupDir, 'dist'), distDir);
      }
    } catch {
      // ignore secondary rollback errors
    }
    throw err;
  }

  await fs.rm(pendingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  await fs.rm(path.join(updateDir, 'pending.json'), { force: true });

  if (shouldRelaunch) {
    const nodeExe = path.join(rootDir, 'runtime', 'node.exe');
    const serverEntry = path.join(rootDir, 'app', 'server.mjs');
    if (fsSync.existsSync(nodeExe) && fsSync.existsSync(serverEntry)) {
      spawn(nodeExe, [serverEntry], {
        cwd: rootDir,
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
  }
}

main().catch((err) => {
  console.error('[QuizFlow Updater] Failed to apply update:', err);
  process.exit(1);
});
`;
}

export async function stageUpdateZipBuffer(
  zipBuffer: Buffer,
  opts?: { projectRoot?: string; expectedSha256?: string },
): Promise<{
  targetVersion: string;
  sha256: string;
  entryCount: number;
  pendingDir: string;
}> {
  const projectRoot = opts?.projectRoot ?? PROJECT_ROOT;
  if (!zipBuffer || zipBuffer.byteLength === 0) {
    throw new Error('更新包内容为空。');
  }
  if (zipBuffer.byteLength > MAX_UPDATE_ZIP_BYTES) {
    throw new Error('更新包体积超过 50 MB 安全限制，已拒绝应用。');
  }

  const actualSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  if (opts?.expectedSha256) {
    const expected = opts.expectedSha256.trim().toLowerCase();
    if (expected && actualSha256 !== expected) {
      throw new Error('更新包 SHA-256 校验失败，文件可能已损坏或被篡改，请重试。');
    }
  }

  let zip: AdmZip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch {
    throw new Error('更新包不是有效的 ZIP 文件。');
  }

  const entries = zip.getEntries();
  if (entries.length === 0) {
    throw new Error('更新包内没有任何文件。');
  }

  const validatedFiles: Array<{ relPath: string; entry: AdmZip.IZipEntry }> = [];
  const filePathSet = new Set<string>();

  for (const entry of entries) {
    const rawName = entry.entryName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rawName || rawName.endsWith('/')) continue;

    if (
      rawName.includes('\0') ||
      rawName.startsWith('/') ||
      rawName.includes(':') ||
      rawName.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      throw new Error(`更新包包含不安全路径（${rawName}），已拒绝应用。`);
    }

    const topSegment = rawName.split('/')[0];
    if (FORBIDDEN_TOP_LEVEL_ENTRIES.has(topSegment) || !ALLOWED_TOP_LEVEL_ENTRIES.has(topSegment)) {
      throw new Error(`更新包包含未授权目录或受保护路径（${rawName}），已拒绝应用。`);
    }

    validatedFiles.push({ relPath: rawName, entry });
    filePathSet.add(rawName);
  }

  if (!filePathSet.has('app/server.mjs') || !filePathSet.has('dist/index.html') || !filePathSet.has('app/version.json')) {
    throw new Error('更新包结构不完整（缺少 app/server.mjs、app/version.json 或 dist/index.html），请确认选择了正确的 quizflow-update.zip。');
  }

  const versionEntry = validatedFiles.find((f) => f.relPath === 'app/version.json');
  let targetVersion = '';
  try {
    const parsed = JSON.parse(versionEntry!.entry.getData().toString('utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && isSafeUpdateTag(parsed.version)) {
      targetVersion = normalizeVersion(parsed.version);
    }
  } catch {
    // handled below
  }
  if (!targetVersion) {
    throw new Error('更新包中的 app/version.json 版本号无效。');
  }

  const updateDir = path.join(projectRoot, '.update');
  const pendingDir = path.join(updateDir, 'pending');
  const resolvedPendingRoot = path.resolve(pendingDir);

  await fs.rm(pendingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  await fs.mkdir(pendingDir, { recursive: true });

  for (const { relPath, entry } of validatedFiles) {
    const targetPath = path.resolve(resolvedPendingRoot, relPath);
    if (!targetPath.startsWith(resolvedPendingRoot + path.sep)) {
      throw new Error(`更新包路径越界（${relPath}），已拒绝应用。`);
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, entry.getData());
  }

  await fs.writeFile(path.join(updateDir, 'apply-pending.mjs'), buildApplyPendingScript(), 'utf8');
  await fs.writeFile(
    path.join(updateDir, 'pending.json'),
    JSON.stringify(
      {
        targetVersion,
        sha256: actualSha256,
        stagedAt: new Date().toISOString(),
        entryCount: validatedFiles.length,
      },
      null,
      2,
    ),
    'utf8',
  );

  return {
    targetVersion,
    sha256: actualSha256,
    entryCount: validatedFiles.length,
    pendingDir,
  };
}

async function downloadBufferWithLimit(url: string, maxBytes: number, timeoutMs = 45000): Promise<Buffer> {
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'QuizFlow-Desktop/1.1' },
  });
  if (!res.ok) {
    throw new Error(`下载更新包失败 (${res.status})`);
  }
  const declaredLen = Number(res.headers.get('Content-Length') ?? '');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new Error('更新包体积超过安全限制（50 MB）。');
  }
  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength > maxBytes) {
    throw new Error('更新包体积超过安全限制（50 MB）。');
  }
  return Buffer.from(arrayBuf);
}

export async function downloadAndStageOnlineUpdate(opts?: {
  tag?: string;
  source?: UpdateSource;
  customProxyUrl?: string;
  projectRoot?: string;
}): Promise<{ targetVersion: string; sha256: string; entryCount: number }> {
  const projectRoot = opts?.projectRoot ?? PROJECT_ROOT;
  const info = detectRuntimeInfo(projectRoot);
  if (!info.canSelfUpdate) {
    throw new Error('当前为源码运行模式，不支持原地热更新，请使用 git pull && npm install 更新。');
  }
  if (activeUpdateInFlight) {
    throw new Error('已有更新任务正在进行中，请稍候。');
  }

  activeUpdateInFlight = true;
  try {
    currentUpdateState = { state: 'downloading', message: '正在获取更新信息并下载轻量更新包...' };
    const check = await checkForUpdatesServer({
      source: opts?.source,
      customProxyUrl: opts?.customProxyUrl,
      projectRoot,
    });

    const targetTag = (opts?.tag?.trim() || check.tag || '').trim();
    if (!targetTag || !isSafeUpdateTag(targetTag)) {
      throw new Error('当前未找到可下载的正式版本（请确认 GitHub Releases 已发布版本）。');
    }

    const settings = await getSettings();
    const source: UpdateSource = opts?.source ?? settings.update?.source ?? 'worker';
    const rawCustomUrl =
      opts?.customProxyUrl !== undefined
        ? opts.customProxyUrl
        : (settings.update?.customProxyUrl ?? '');

    const directUrl = buildDirectGithubAssetUrl(targetTag, UPDATE_ZIP_ASSET, APP_REPO_SLUG);
    let zipBuffer: Buffer;

    if (source === 'worker') {
      const rawWorker =
        rawCustomUrl.trim() ||
        (settings.sync?.serverUrl ?? '').trim() ||
        info.defaultWorkerUrl.trim();
      const workerBase = rawWorker ? normalizeBaseUrl(rawWorker) : '';
      if (workerBase) {
        const proxyUrl = `${workerBase}/api/update/download?tag=${encodeURIComponent(targetTag)}&asset=${encodeURIComponent(UPDATE_ZIP_ASSET)}`;
        try {
          zipBuffer = await downloadBufferWithLimit(proxyUrl, MAX_UPDATE_ZIP_BYTES);
        } catch {
          zipBuffer = await downloadBufferWithLimit(directUrl, MAX_UPDATE_ZIP_BYTES);
        }
      } else {
        zipBuffer = await downloadBufferWithLimit(directUrl, MAX_UPDATE_ZIP_BYTES);
      }
    } else if (source === 'github') {
      zipBuffer = await downloadBufferWithLimit(directUrl, MAX_UPDATE_ZIP_BYTES);
    } else {
      const prefix = normalizeMirrorPrefix(rawCustomUrl);
      zipBuffer = await downloadBufferWithLimit(`${prefix}${directUrl}`, MAX_UPDATE_ZIP_BYTES);
    }

    currentUpdateState = { state: 'verifying', message: '正在校验更新包完整性...' };
    const staged = await stageUpdateZipBuffer(zipBuffer, {
      projectRoot,
      expectedSha256: check.updateZip?.sha256,
    });
    currentUpdateState = { state: 'staging', message: `已准备就绪 v${staged.targetVersion}` };
    return {
      targetVersion: staged.targetVersion,
      sha256: staged.sha256,
      entryCount: staged.entryCount,
    };
  } catch (err: unknown) {
    currentUpdateState = {
      state: 'error',
      message: err instanceof Error ? err.message : '更新失败',
    };
    throw err;
  } finally {
    activeUpdateInFlight = false;
  }
}

export function triggerRestartForUpdate(projectRoot = PROJECT_ROOT): { launcherManaged: boolean } {
  const launcherManaged = process.env.QUIZFLOW_LAUNCHER === 'bat-v2';
  currentUpdateState = { state: 'restarting', message: '正在应用更新并重启本地服务...' };

  setTimeout(() => {
    if (launcherManaged) {
      process.exit(EXIT_CODE_RESTART_FOR_UPDATE);
    }
    const scriptPath = path.join(projectRoot, '.update', 'apply-pending.mjs');
    spawn(
      process.execPath,
      [
        scriptPath,
        projectRoot,
        '--wait-pid',
        String(process.pid),
        '--relaunch',
        '--allow-bat-overwrite',
      ],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    ).unref();
    process.exit(0);
  }, 400);

  return { launcherManaged };
}
