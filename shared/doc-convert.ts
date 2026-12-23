import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import AdmZip from 'adm-zip';

const execFileAsync = promisify(execFile);
const CONVERTER_TIMEOUT_MS = 60_000;

export interface EnsureDocxResult {
  buffer: Buffer;
  convertedFromDoc: boolean;
  converterUsed?: string;
}

function isZipMagic(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function isOle2Magic(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  );
}

function isTextDisguisedDoc(buf: Buffer): boolean {
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return (
    head.startsWith('{\\rtf') ||
    head.startsWith('<html') ||
    head.startsWith('<!doctype') ||
    head.startsWith('<?xml') ||
    head.startsWith('mime-version:') ||
    head.startsWith('<meta') ||
    head.startsWith('<head') ||
    head.includes('<html')
  );
}

function isValidDocxBuffer(buf: Buffer): boolean {
  if (!isZipMagic(buf)) return false;
  try {
    const zip = new AdmZip(buf);
    return Boolean(zip.getEntry('word/document.xml'));
  } catch {
    return false;
  }
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

async function tryWindowsComConvert(inPath: string, outPath: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;

  const psScript = `
$ErrorActionPreference = 'Stop'
$inPath = '${escapePsSingleQuoted(inPath)}'
$outPath = '${escapePsSingleQuoted(outPath)}'
$progIds = @('Word.Application', 'Kwps.Application', 'WPS.Application')

foreach ($progId in $progIds) {
  $app = $null
  $doc = $null
  try {
    $app = New-Object -ComObject $progId
    try { $app.Visible = $false } catch {}
    try { $app.DisplayAlerts = 0 } catch {}
    try { $app.AutomationSecurity = 3 } catch {}

    $doc = $app.Documents.Open($inPath, $false, $true, $false)
    try {
      $doc.SaveAs2($outPath, 12)
    } catch {
      $doc.SaveAs($outPath, 12)
    }

    if (Test-Path -LiteralPath $outPath) {
      Write-Output "CONVERTED:$progId"
      exit 0
    }
  } catch {
    # try next COM ProgID
  } finally {
    if ($null -ne $doc) {
      try { $doc.Close($false) } catch {}
      try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($doc) | Out-Null } catch {}
    }
    if ($null -ne $app) {
      try { $app.Quit() } catch {}
      try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($app) | Out-Null } catch {}
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
  }
}

exit 1
`;

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: CONVERTER_TIMEOUT_MS, windowsHide: true },
    );
    const match = stdout.match(/CONVERTED:([^\r\n]+)/);
    if (match) return match[1].trim();
    return null;
  } catch {
    return null;
  }
}

async function resolveSofficeBinary(): Promise<string | null> {
  const candidates: string[] = ['soffice'];
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
  }

  for (const bin of candidates) {
    if (bin === 'soffice') {
      try {
        await execFileAsync(bin, ['--version'], { timeout: 5000, windowsHide: true });
        return bin;
      } catch {
        continue;
      }
    }
    try {
      await fs.access(bin);
      return bin;
    } catch {
      continue;
    }
  }
  return null;
}

async function tryLibreOfficeConvert(inPath: string, tmpDir: string, outPath: string): Promise<string | null> {
  const soffice = await resolveSofficeBinary();
  if (!soffice) return null;

  const profileDir = path.join(tmpDir, 'lo-profile');
  const profileUrl = `file:///${profileDir.replace(/\\/g, '/').replace(/^\/+/, '')}`;

  try {
    await execFileAsync(
      soffice,
      [
        '--headless',
        `-env:UserInstallation=${profileUrl}`,
        '--convert-to',
        'docx',
        '--outdir',
        tmpDir,
        inPath,
      ],
      { timeout: CONVERTER_TIMEOUT_MS, windowsHide: true },
    );

    const produced = path.join(tmpDir, `${path.basename(inPath, path.extname(inPath))}.docx`);
    if (produced !== outPath) {
      await fs.rename(produced, outPath);
    }
    return 'LibreOffice';
  } catch {
    return null;
  }
}

async function tryMacTextutilConvert(inPath: string, outPath: string): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    await execFileAsync('textutil', ['-convert', 'docx', inPath, '-output', outPath], {
      timeout: CONVERTER_TIMEOUT_MS,
    });
    return 'macOS textutil';
  } catch {
    return null;
  }
}

/**
 * Accepts a .docx or legacy .doc (OLE2 / RTF / HTML / MHTML / renamed .docx) buffer
 * and returns a verified .docx Buffer ready for OOXML unpacking.
 */
export async function ensureDocxBuffer(
  buffer: Buffer,
  originalFileName: string,
): Promise<EnsureDocxResult> {
  // Fast-path: already a valid .docx ZIP (including .docx renamed to .doc)
  if (isValidDocxBuffer(buffer)) {
    return { buffer, convertedFromDoc: false };
  }

  const lowerName = (originalFileName || '').toLowerCase();
  const looksLikeDoc =
    lowerName.endsWith('.doc') || isOle2Magic(buffer) || isTextDisguisedDoc(buffer);

  if (!looksLikeDoc) {
    throw new Error('无法读取该 Word 文档，请确认上传的是有效的 .docx 或 .doc 文件。');
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quizflow-doc-'));
  const inPath = path.join(tmpDir, 'source.doc');
  const outPath = path.join(tmpDir, 'converted.docx');

  try {
    await fs.writeFile(inPath, buffer);

    let converterUsed: string | null = null;
    if (process.platform === 'win32') {
      converterUsed = await tryWindowsComConvert(inPath, outPath);
    }
    if (!converterUsed) {
      converterUsed = await tryLibreOfficeConvert(inPath, tmpDir, outPath);
    }
    if (!converterUsed && process.platform === 'darwin') {
      converterUsed = await tryMacTextutilConvert(inPath, outPath);
    }

    if (!converterUsed) {
      throw new Error(
        '无法自动转换老版 .doc 文件（未检测到可用的 Word / WPS / LibreOffice，或原文件已加密/损坏）。请用 Word / WPS / 腾讯文档打开并「另存为 .docx」后再导入。',
      );
    }

    const convertedBuf = await fs.readFile(outPath);
    if (!isValidDocxBuffer(convertedBuf)) {
      throw new Error(
        '转换后的 .docx 文件结构无效（原 .doc 文件可能已加密或损坏）。请用 Word / WPS 打开并「另存为 .docx」后再导入。',
      );
    }

    return {
      buffer: convertedBuf,
      convertedFromDoc: true,
      converterUsed,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
