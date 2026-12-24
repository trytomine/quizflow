import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import { build as esbuild } from 'esbuild';
import { PROJECT_ROOT } from '../shared/store.js';
import {
  APP_REPO_SLUG,
  UPDATE_MANIFEST_ASSET,
  UPDATE_ZIP_ASSET,
  normalizeVersion,
} from '../shared/version.js';
import type { UpdateManifest } from '../shared/types.js';

const RELEASE_DIR = path.join(PROJECT_ROOT, 'release');
const BUNDLE_NAME = 'QuizFlow-Portable';
const BUNDLE_DIR = path.join(RELEASE_DIR, BUNDLE_NAME);
const ZIP_PATH = path.join(RELEASE_DIR, 'QuizFlow-Windows-Portable.zip');
const UPDATE_ZIP_PATH = path.join(RELEASE_DIR, UPDATE_ZIP_ASSET);
const UPDATE_MANIFEST_PATH = path.join(RELEASE_DIR, UPDATE_MANIFEST_ASSET);

// Pure 7-bit ASCII labels and messages (CRLF) to avoid Windows cmd.exe UTF-8 label/parse bugs
const LAUNCHER_BAT = [
  '@echo off',
  'setlocal',
  'chcp 65001 >nul',
  'title QuizFlow',
  '',
  'set "ROOT=%~dp0"',
  'set "QUIZFLOW_LAUNCHER=bat-v2"',
  'set "OPEN_ARG=--open"',
  '',
  'if not exist "%ROOT%runtime\\node.exe" goto :missing_node',
  'if not exist "%ROOT%app\\server.mjs" goto :missing_server',
  '',
  ':start_loop',
  'if exist "%ROOT%.update\\pending\\app\\server.mjs" goto :apply_update',
  '"%ROOT%runtime\\node.exe" "%ROOT%app\\server.mjs" %OPEN_ARG%',
  'if "%ERRORLEVEL%"=="42" goto :restart_after_update',
  'if errorlevel 1 goto :run_error',
  'goto :eof',
  '',
  ':restart_after_update',
  'set "OPEN_ARG="',
  'goto :start_loop',
  '',
  ':apply_update',
  'echo.',
  'echo ============================================================',
  'echo   [QuizFlow] Applying staged update (keeping your data)...',
  'echo ============================================================',
  '"%ROOT%runtime\\node.exe" "%ROOT%.update\\apply-pending.mjs" "%ROOT%"',
  'if errorlevel 1 goto :update_failed',
  'set "OPEN_ARG="',
  'goto :start_loop',
  '',
  ':update_failed',
  'echo.',
  'echo ============================================================',
  'echo   [ERROR] Failed to apply update. Previous version kept.',
  'echo ============================================================',
  'echo.',
  'pause',
  'exit /b 1',
  '',
  ':missing_node',
  'echo.',
  'echo ============================================================',
  'echo   [ERROR] Cannot find runtime\\node.exe',
  'echo ============================================================',
  'echo.',
  'echo   Possible reasons:',
  'echo   1. Opened directly inside the ZIP without extracting.',
  'echo      -^> Right-click the ZIP and choose Extract All first.',
  'echo   2. Moved this .bat file alone to Desktop.',
  'echo      -^> Put it back in QuizFlow-Portable, or create a shortcut.',
  'echo.',
  'pause',
  'exit /b 1',
  '',
  ':missing_server',
  'echo.',
  'echo ============================================================',
  'echo   [ERROR] Cannot find app\\server.mjs',
  'echo ============================================================',
  'echo.',
  'echo   Please re-extract the complete ZIP archive and try again.',
  'echo.',
  'pause',
  'exit /b 1',
  '',
  ':run_error',
  'echo.',
  'echo ============================================================',
  'echo   QuizFlow exited unexpectedly. See message above.',
  'echo ============================================================',
  'echo.',
  'pause',
  'exit /b 1',
  '',
].join('\r\n');

const GUIDE_TXT = [
  '======================================================================',
  '                 QuizFlow 复习刷题工具 · 使用说明',
  '======================================================================',
  '',
  '无需安装任何软件或编程环境，解压后双击即可在浏览器里刷题！',
  '所有刷题记录、错题本、标记和 AI 解析都保存在本地，断网也能正常使用。',
  '',
  '----------------------------------------------------------------------',
  '一、三步开始使用（Windows 电脑）',
  '----------------------------------------------------------------------',
  '',
  '第 1 步：先完整解压压缩包（非常重要！）',
  '  右键收到的压缩包 -> 点击「全部解压缩」，解压到桌面或任意文件夹。',
  '  注意：请不要直接在压缩包预览窗口里双击运行，否则会提示找不到文件！',
  '',
  '第 2 步：双击启动',
  '  打开解压出来的 QuizFlow-Portable 文件夹，双击「启动QuizFlow.bat」。',
  '  提示：如果 Windows 弹出蓝色“已保护你的电脑”窗口，点「更多信息」->「仍要运行」即可。',
  '',
  '第 3 步：开始刷题',
  '  - 屏幕上会出现一个黑色小窗口，同时浏览器会自动打开刷题页面。',
  '  - 刷题期间请保持黑窗口开启（可以点右上角「—」最小化放一边）。',
  '  - 刷完想退出时，直接点黑窗口右上角「×」关掉即可，进度会自动保存。',
  '',
  '----------------------------------------------------------------------',
  '二、核心功能怎么用',
  '----------------------------------------------------------------------',
  '',
  '1. 智能权重抽题 & 多题型练习（首页「总览」）',
  '   - 随机抽题采用智能权重：连续答对越多，再次刷到的概率越低；一旦答错，权重立刻重置。',
  '   - 支持单选、多选、判断、填空（支持多空与「算我答对」纠偏）、简答/计算/证明（要点自检与 AI 批改），并支持 LaTeX 数学公式渲染。',
  '   - 键盘快捷键：A-D / 1-4 选单选，T/F 选判断，Enter 确认/下一题，左右方向键切题，M 键标记重点。',
  '',
  '2. 自动错题本 & 重点标记',
  '   - 做错的题会自动进入错题本，首页可一键抽错题重做。',
  '   - 错题答对后会自动移出（可在右上角齿轮「设置」里改成“连续答对 2 次再移出”）。',
  '   - 蒙对的题或重要考点可以点右上角「标记」收藏，方便考前单独复习。',
  '',
  '3. 题库浏览与维护（防剧透）',
  '   - 点顶部「题库」，可按全部/错题/标记/未做、题型或章节标签筛选，也支持关键词搜索。',
  '   - 默认隐藏答案，点眼睛图标才显示，防止复习时不小心剧透。',
  '   - 支持「追加题目」「回填答案」以及「导出包」分享给朋友。',
  '',
  '4. AI 题目解析 & 错题诊断（不用配 API 也能免费用！）',
  '   【免费省心方式（推荐）】',
  '   - 答题后点「AI 解析」->「复制提问」，粘贴到豆包 / Kimi / DeepSeek / ChatGPT 里问。',
  '   - AI 答完后把内容复制回来，点「粘贴/编辑解析」保存，下次复习就能直接看。',
  '   - 首页错题本里还可以点「错题诊断」，一键复制错题清单让 AI 帮你总结薄弱知识点。',
  '',
  '   【一键直出方式（可选）】',
  '   - 如果你有 DeepSeek / 硅基流动 / OpenAI 等 API Key，点右上角齿轮「设置」填进去，',
  '     以后就能直接在页面里一键生成解析，不用来回复制粘贴。',
  '',
  '----------------------------------------------------------------------',
  '三、常见问题（Q&A）',
  '----------------------------------------------------------------------',
  '',
  'Q1：双击后一闪而过，或者提示找不到 runtime\\node.exe？',
  'A1：请确认已经右键压缩包选择了「全部解压缩」，并且没有把「启动QuizFlow.bat」',
  '    单独拖到桌面。如果想从桌面启动，请右键「启动QuizFlow.bat」->「发送到」->「桌面快捷方式」。',
  '',
  'Q2：浏览器没有自动弹出页面怎么办？',
  'A2：手动打开 Edge 或 Chrome 浏览器，在顶部地址栏输入 http://localhost:3175 回车即可',
  '    （如果黑窗口里显示了其他端口号，以黑窗口里显示的网址为准）。',
  '',
  'Q3：刷题记录保存在哪里？换电脑怎么带走？',
  'A3：全部保存在本文件夹里的 data 文件夹中。换电脑或备份时，把整个 QuizFlow-Portable',
  '    文件夹一起拷走即可。请不要删除或改名 app、dist、runtime 这几个文件夹。',
  '',
  'Q4：以后怎么导入新的 Word / PDF 题库（含图片、公式或独立答案）及分享给朋友？',
  'A4：点左上角题库下拉菜单 ->「导入新题库」（或在已有题库页点「追加题目」）：',
  '    - Word (.docx / .doc)：自动提取图片并生成「标注版 Word」，发给豆包/Kimi/DeepSeek 转成 JSON 粘回即可。',
  '    - PDF 题库：自动识别章节切片，支持附加独立答案文件并一键下载「题+答合一 PDF」发给 AI，数学公式自动 LaTeX 渲染。',
  '    - 漏图/错图纠错：点「溯源/纠错」可看 Word 原文，或在原 PDF 页面直接框选裁剪补图，也支持 Ctrl+V 粘贴截图替换。',
  '    - 在「题库」页点「回填答案」可批量补全/替换标准答案；点「导出包」可生成 .zip 题库包发给朋友一键导入。',
  '',
  'Q5：以后有新版本怎么升级？会覆盖我的题库和刷题进度吗？',
  'A5：不会！点右上角齿轮「设置」->「版本与更新」->「检查更新」：',
  '    - 发现新版本后点「一键更新并重启」，程序只会下载几 MB 的轻量程序更新包，自动校验并原地重启。',
  '    - 你的 data 文件夹（所有题库、错题本、进度、图片与 API 设置）会 100% 完整保留。',
  '    - 如果网络连不上 GitHub，也可以让朋友发一个 quizflow-update.zip，点「导入本地更新包」同样一键无损升级。',
  '',
].join('\r\n');

function parseCliArgs(argv: string[]): {
  clean: boolean;
  updateOnly: boolean;
  tag?: string;
  notes?: string;
} {
  let clean = false;
  let updateOnly = false;
  let tag: string | undefined;
  let notes: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--clean') clean = true;
    else if (arg === '--update-only') updateOnly = true;
    else if (arg === '--tag' && argv[i + 1]) {
      tag = argv[i + 1];
      i += 1;
    } else if (arg === '--notes' && argv[i + 1]) {
      notes = argv[i + 1];
      i += 1;
    }
  }
  return { clean, updateOnly, tag, notes };
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function addDirToZip(zip: AdmZip, srcDir: string, zipPrefix: string): Promise<void> {
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(srcDir, entry.name);
    const zipPath = zipPrefix ? `${zipPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await addDirToZip(zip, fullPath, zipPath);
    } else if (entry.isFile()) {
      const data = await fs.readFile(fullPath);
      zip.addFile(zipPath, data);
    }
  }
}

async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  const buf = await fs.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, size: buf.byteLength };
}

async function readAppVersion(): Promise<string> {
  const raw = await fs.readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8');
  const parsed = JSON.parse(raw) as { version?: string };
  return normalizeVersion(parsed.version ?? '1.1.0');
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const version = await readAppVersion();
  const tag = opts.tag?.trim() || `v${version}`;
  const defaultWorkerUrl = (process.env.QUIZFLOW_DEFAULT_WORKER_URL ?? '').trim();

  console.log(`[1/6] 运行前端构建与类型检查 (npm run build, v${version})...`);
  const buildCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const buildRes = spawnSync(buildCmd, ['run', 'build'], {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (buildRes.status !== 0) {
    throw new Error(`npm run build failed with exit code ${buildRes.status ?? -1}`);
  }

  console.log('[2/6] 准备便携包目录结构...');
  await fs.mkdir(RELEASE_DIR, { recursive: true });
  try {
    await fs.rm(BUNDLE_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EBUSY') throw err;
    const existing = await fs.readdir(BUNDLE_DIR).catch(() => []);
    for (const name of existing) {
      await fs.rm(path.join(BUNDLE_DIR, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
  }
  await fs.mkdir(path.join(BUNDLE_DIR, 'app'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'banks'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'progress'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'assets'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'sources'), { recursive: true });
  if (!opts.updateOnly) {
    await fs.mkdir(path.join(BUNDLE_DIR, 'runtime'), { recursive: true });
  }

  console.log('[3/6] 打包后端单文件服务 (app/server.mjs) 并写入版本元数据...');
  await esbuild({
    entryPoints: [path.join(PROJECT_ROOT, 'server', 'index.ts')],
    outfile: path.join(BUNDLE_DIR, 'app', 'server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    define: {
      __APP_VERSION__: JSON.stringify(version),
      __QUIZFLOW_DEFAULT_WORKER_URL__: JSON.stringify(defaultWorkerUrl),
    },
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });

  await fs.writeFile(
    path.join(BUNDLE_DIR, 'app', 'version.json'),
    JSON.stringify(
      {
        version,
        tag,
        builtAt: new Date().toISOString(),
        portable: true,
        ...(defaultWorkerUrl ? { defaultWorkerUrl } : {}),
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log('[4/6] 复制前端产物、文档与启动脚本...');
  await copyDir(path.join(PROJECT_ROOT, 'dist'), path.join(BUNDLE_DIR, 'dist'));
  await fs.copyFile(path.join(PROJECT_ROOT, 'README.md'), path.join(BUNDLE_DIR, 'README.md'));
  await fs.writeFile(path.join(BUNDLE_DIR, '使用说明.txt'), GUIDE_TXT, 'utf8');
  await fs.writeFile(path.join(BUNDLE_DIR, '启动QuizFlow.bat'), LAUNCHER_BAT, 'utf8');

  console.log(`[5/6] 生成轻量增量更新包 (${UPDATE_ZIP_ASSET})...`);
  const updateZip = new AdmZip();
  await addDirToZip(updateZip, path.join(BUNDLE_DIR, 'app'), 'app');
  await addDirToZip(updateZip, path.join(BUNDLE_DIR, 'dist'), 'dist');
  for (const docFile of ['启动QuizFlow.bat', '使用说明.txt', 'README.md']) {
    const content = await fs.readFile(path.join(BUNDLE_DIR, docFile));
    updateZip.addFile(docFile, content);
  }
  await fs.rm(UPDATE_ZIP_PATH, { force: true });
  updateZip.writeZip(UPDATE_ZIP_PATH);
  const updateZipInfo = await sha256File(UPDATE_ZIP_PATH);

  let bankFiles: string[] = [];
  let portableZipInfo: { sha256: string; size: number } | null = null;

  if (!opts.updateOnly) {
    if (!opts.clean) {
      const srcBanksDir = path.join(PROJECT_ROOT, 'data', 'banks');
      const banksStat = await fs.stat(srcBanksDir).catch(() => null);
      if (banksStat?.isDirectory()) {
        bankFiles = (await fs.readdir(srcBanksDir)).filter((f) => f.endsWith('.json'));
        for (const file of bankFiles) {
          await fs.copyFile(
            path.join(srcBanksDir, file),
            path.join(BUNDLE_DIR, 'data', 'banks', file),
          );
        }
      }
      for (const sub of ['assets', 'sources'] as const) {
        const srcSub = path.join(PROJECT_ROOT, 'data', sub);
        const stat = await fs.stat(srcSub).catch(() => null);
        if (stat?.isDirectory()) {
          await copyDir(srcSub, path.join(BUNDLE_DIR, 'data', sub));
        }
      }
    }

    await fs.copyFile(process.execPath, path.join(BUNDLE_DIR, 'runtime', 'node.exe'));

    console.log('[6/6] 压缩生成 Windows 完整便携版 ZIP...');
    await fs.rm(ZIP_PATH, { force: true });
    const psCommand = `Compress-Archive -Path '${BUNDLE_DIR.replace(/'/g, "''")}' -DestinationPath '${ZIP_PATH.replace(/'/g, "''")}' -Force`;
    const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCommand], {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
    });
    if (zipRes.status !== 0) {
      throw new Error(`Compress-Archive failed with exit code ${zipRes.status ?? -1}`);
    }
    portableZipInfo = await sha256File(ZIP_PATH);
  } else {
    console.log('[6/6] 已跳过完整便携包（--update-only 模式）。');
  }

  const manifest: UpdateManifest = {
    format: 'quizflow-update-manifest-v1',
    version,
    tag,
    publishedAt: new Date().toISOString(),
    releaseUrl: `https://github.com/${APP_REPO_SLUG}/releases/tag/${encodeURIComponent(tag)}`,
    notes: opts.notes?.trim() || `QuizFlow ${tag} 版本更新`,
    updateZip: {
      name: UPDATE_ZIP_ASSET,
      size: updateZipInfo.size,
      sha256: updateZipInfo.sha256,
    },
    ...(portableZipInfo
      ? {
          portableZip: {
            name: `QuizFlow-Windows-Portable-${tag}.zip`,
            size: portableZipInfo.size,
            sha256: portableZipInfo.sha256,
          },
        }
      : {}),
  };
  await fs.writeFile(UPDATE_MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');

  const updateMb = (updateZipInfo.size / (1024 * 1024)).toFixed(2);
  console.log('');
  console.log('============================================================');
  console.log(`  QuizFlow v${version} 打包完成！`);
  console.log(`  轻量更新包：${UPDATE_ZIP_PATH} (${updateMb} MB)`);
  console.log(`  更新清单  ：${UPDATE_MANIFEST_PATH}`);
  console.log(`  更新包SHA ：${updateZipInfo.sha256}`);
  if (portableZipInfo) {
    const portableMb = (portableZipInfo.size / (1024 * 1024)).toFixed(2);
    console.log(`  完整便携包：${ZIP_PATH} (${portableMb} MB)`);
    console.log(`  已内置题库：${opts.clean ? '(纯净版，无内置题库)' : bankFiles.join(', ') || '(无)'}`);
  }
  console.log('  隐私检查  ：未包含个人答题进度 (data/progress) 与 API 设置');
  console.log('============================================================');
}

main().catch((err) => {
  console.error('打包失败:', err);
  process.exit(1);
});
