import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build as esbuild } from 'esbuild';
import { PROJECT_ROOT } from '../shared/store.js';

const RELEASE_DIR = path.join(PROJECT_ROOT, 'release');
const BUNDLE_NAME = 'QuizFlow-Portable';
const BUNDLE_DIR = path.join(RELEASE_DIR, BUNDLE_NAME);
const ZIP_PATH = path.join(RELEASE_DIR, 'QuizFlow-Windows-Portable.zip');

const LAUNCHER_BAT = [
  '@echo off',
  'setlocal',
  'chcp 65001 >nul',
  'title QuizFlow',
  '',
  'set "ROOT=%~dp0"',
  '',
  'if not exist "%ROOT%runtime\\node.exe" goto :missing_node',
  'if not exist "%ROOT%app\\server.mjs" goto :missing_server',
  '',
  '"%ROOT%runtime\\node.exe" "%ROOT%app\\server.mjs" --open',
  'if errorlevel 1 goto :run_error',
  'goto :eof',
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
].join('\r\n');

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

async function main(): Promise<void> {
  console.log('[1/5] 运行前端构建与类型检查 (npm run build)...');
  const buildCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const buildRes = spawnSync(buildCmd, ['run', 'build'], {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (buildRes.status !== 0) {
    throw new Error(`npm run build failed with exit code ${buildRes.status ?? -1}`);
  }

  console.log('[2/5] 准备便携包目录结构...');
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
  await fs.mkdir(path.join(BUNDLE_DIR, 'runtime'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'banks'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'progress'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'assets'), { recursive: true });
  await fs.mkdir(path.join(BUNDLE_DIR, 'data', 'sources'), { recursive: true });

  console.log('[3/5] 打包后端单文件服务 (app/server.mjs)...');
  await esbuild({
    entryPoints: [path.join(PROJECT_ROOT, 'server', 'index.ts')],
    outfile: path.join(BUNDLE_DIR, 'app', 'server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });

  console.log('[4/5] 复制前端产物、题库、图片资产、运行环境与使用说明...');
  await copyDir(path.join(PROJECT_ROOT, 'dist'), path.join(BUNDLE_DIR, 'dist'));

  const srcBanksDir = path.join(PROJECT_ROOT, 'data', 'banks');
  const bankFiles = (await fs.readdir(srcBanksDir)).filter((f) => f.endsWith('.json'));
  for (const file of bankFiles) {
    await fs.copyFile(
      path.join(srcBanksDir, file),
      path.join(BUNDLE_DIR, 'data', 'banks', file),
    );
  }

  for (const sub of ['assets', 'sources'] as const) {
    const srcSub = path.join(PROJECT_ROOT, 'data', sub);
    const stat = await fs.stat(srcSub).catch(() => null);
    if (stat?.isDirectory()) {
      await copyDir(srcSub, path.join(BUNDLE_DIR, 'data', sub));
    }
  }

  await fs.copyFile(process.execPath, path.join(BUNDLE_DIR, 'runtime', 'node.exe'));
  await fs.copyFile(path.join(PROJECT_ROOT, 'README.md'), path.join(BUNDLE_DIR, 'README.md'));
  await fs.writeFile(path.join(BUNDLE_DIR, '使用说明.txt'), GUIDE_TXT, 'utf8');
  await fs.writeFile(path.join(BUNDLE_DIR, '启动QuizFlow.bat'), LAUNCHER_BAT, 'utf8');

  console.log('[5/5] 压缩生成 Windows 便携版 ZIP...');
  await fs.rm(ZIP_PATH, { force: true });
  const psCommand = `Compress-Archive -Path '${BUNDLE_DIR.replace(/'/g, "''")}' -DestinationPath '${ZIP_PATH.replace(/'/g, "''")}' -Force`;
  const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCommand], {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
  });
  if (zipRes.status !== 0) {
    throw new Error(`Compress-Archive failed with exit code ${zipRes.status ?? -1}`);
  }

  const zipStat = await fs.stat(ZIP_PATH);
  const sizeMb = (zipStat.size / (1024 * 1024)).toFixed(2);
  console.log('');
  console.log('============================================================');
  console.log('  QuizFlow Windows 便携版打包完成！');
  console.log(`  压缩包路径：${ZIP_PATH}`);
  console.log(`  压缩包大小：${sizeMb} MB`);
  console.log(`  已内置题库：${bankFiles.join(', ') || '(无)'}`);
  console.log('  隐私检查  ：未包含个人答题进度 (data/progress) 与 API 设置');
  console.log('============================================================');
}

main().catch((err) => {
  console.error('打包失败:', err);
  process.exit(1);
});
