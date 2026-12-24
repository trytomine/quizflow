import type {
  UpdateManifest,
  UpdateManifestAsset,
  UpdateSettings,
} from './types.js';

export const APP_REPO_OWNER = 'trytomine';
export const APP_REPO_NAME = 'quizflow';
export const APP_REPO_SLUG = `${APP_REPO_OWNER}/${APP_REPO_NAME}`;
export const GITHUB_RELEASES_URL = `https://github.com/${APP_REPO_SLUG}/releases`;
export const UPDATE_MANIFEST_ASSET = 'update-manifest.json';
export const UPDATE_ZIP_ASSET = 'quizflow-update.zip';

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  autoCheck: true,
  source: 'worker',
  customProxyUrl: '',
};

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^[vV]+/, '');
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const clean = normalizeVersion(raw);
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const na = normalizeVersion(a);
    const nb = normalizeVersion(b);
    if (na === nb) return 0;
    return na > nb ? 1 : -1;
  }

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // release > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      // SemVer: numeric identifiers always have lower precedence than non-numeric
      return aNum ? -1 : 1;
    } else {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

export function isSafeUpdateTag(tag: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag.trim());
}

export function isAllowedProxyAsset(name: string): boolean {
  const clean = name.trim();
  return clean === UPDATE_MANIFEST_ASSET || clean === UPDATE_ZIP_ASSET;
}

export function normalizeBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('地址格式无效，请填写完整的 https://... 网址。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('地址必须以 https:// 或 http:// 开头。');
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${basePath}`;
}

export function normalizeMirrorPrefix(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    throw new Error('请填写自定义 GitHub 镜像前缀（例如 https://gh-proxy.com/）。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('镜像前缀格式无效，请填写完整的 https://... 网址。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('镜像前缀必须以 https:// 或 http:// 开头。');
  }
  const clean = trimmed.replace(/\/+$/, '');
  return `${clean}/`;
}

export function buildDirectGithubManifestUrl(repo = APP_REPO_SLUG): string {
  return `https://github.com/${repo}/releases/latest/download/${UPDATE_MANIFEST_ASSET}`;
}

export function buildDirectGithubApiLatestUrl(repo = APP_REPO_SLUG): string {
  return `https://api.github.com/repos/${repo}/releases/latest`;
}

export function buildDirectGithubAssetUrl(
  tag: string,
  asset: string,
  repo = APP_REPO_SLUG,
): string {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
}

function sanitizeAsset(raw: unknown): UpdateManifestAsset | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name) return undefined;
  const size = typeof obj.size === 'number' && Number.isFinite(obj.size) ? Math.max(0, Math.floor(obj.size)) : 0;
  const sha256 =
    typeof obj.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(obj.sha256.trim())
      ? obj.sha256.trim().toLowerCase()
      : undefined;
  const downloadUrl =
    typeof obj.downloadUrl === 'string' && /^https?:\/\//i.test(obj.downloadUrl.trim())
      ? obj.downloadUrl.trim()
      : undefined;
  return {
    name,
    size,
    ...(sha256 ? { sha256 } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
  };
}

export function validateUpdateManifest(raw: unknown): UpdateManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('更新清单格式无效（需要 JSON 对象）。');
  }
  const obj = raw as Record<string, unknown>;
  const rawVersion = typeof obj.version === 'string' ? normalizeVersion(obj.version) : '';
  const rawTag = typeof obj.tag === 'string' ? obj.tag.trim() : rawVersion ? `v${rawVersion}` : '';
  if (!rawVersion || !isSafeUpdateTag(rawVersion)) {
    throw new Error('更新清单缺少有效的版本号。');
  }
  if (!rawTag || !isSafeUpdateTag(rawTag)) {
    throw new Error('更新清单缺少有效的 Release 标签。');
  }

  const publishedAt =
    typeof obj.publishedAt === 'string' && obj.publishedAt.trim()
      ? obj.publishedAt.trim()
      : new Date().toISOString();
  const releaseUrl =
    typeof obj.releaseUrl === 'string' && /^https?:\/\//i.test(obj.releaseUrl.trim())
      ? obj.releaseUrl.trim()
      : `https://github.com/${APP_REPO_SLUG}/releases/tag/${encodeURIComponent(rawTag)}`;
  const notes = typeof obj.notes === 'string' ? obj.notes : '';
  const updateZip = sanitizeAsset(obj.updateZip);
  const portableZip = sanitizeAsset(obj.portableZip);

  return {
    format: 'quizflow-update-manifest-v1',
    version: rawVersion,
    tag: rawTag,
    publishedAt,
    releaseUrl,
    notes,
    ...(updateZip ? { updateZip } : {}),
    ...(portableZip ? { portableZip } : {}),
  };
}

export function parseGithubReleaseApiToManifest(
  data: unknown,
  repo = APP_REPO_SLUG,
): UpdateManifest | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  const tagName = typeof obj.tag_name === 'string' ? obj.tag_name.trim() : '';
  if (!tagName || !isSafeUpdateTag(tagName)) return null;

  const version = normalizeVersion(tagName);
  const publishedAt =
    typeof obj.published_at === 'string' && obj.published_at.trim()
      ? obj.published_at.trim()
      : new Date().toISOString();
  const releaseUrl =
    typeof obj.html_url === 'string' && /^https?:\/\//i.test(obj.html_url.trim())
      ? obj.html_url.trim()
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;
  const notes = typeof obj.body === 'string' ? obj.body : '';

  let updateZip: UpdateManifestAsset | undefined;
  let portableZip: UpdateManifestAsset | undefined;
  if (Array.isArray(obj.assets)) {
    for (const item of obj.assets) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      const name = typeof a.name === 'string' ? a.name.trim() : '';
      const size = typeof a.size === 'number' && Number.isFinite(a.size) ? Math.max(0, Math.floor(a.size)) : 0;
      const downloadUrl =
        typeof a.browser_download_url === 'string' && /^https?:\/\//i.test(a.browser_download_url)
          ? a.browser_download_url
          : undefined;
      if (name === UPDATE_ZIP_ASSET) {
        updateZip = { name, size, ...(downloadUrl ? { downloadUrl } : {}) };
      } else if (/^QuizFlow-Windows-Portable.*\.zip$/i.test(name)) {
        portableZip = { name, size, ...(downloadUrl ? { downloadUrl } : {}) };
      }
    }
  }

  return {
    format: 'quizflow-update-manifest-v1',
    version,
    tag: tagName,
    publishedAt,
    releaseUrl,
    notes,
    ...(updateZip ? { updateZip } : {}),
    ...(portableZip ? { portableZip } : {}),
  };
}
