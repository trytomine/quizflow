import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PROJECT_ROOT } from '../shared/store.js';
import { handleApiRequest } from './router.js';

const BASE_PORT = Number(process.env.PORT ?? 3175);
const SHOULD_OPEN =
  (process.argv.includes('--open') || process.env.QUIZFLOW_OPEN === '1') &&
  process.env.QUIZFLOW_NO_OPEN !== '1';
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
};

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const safePath = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);

  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }
  } catch {
    filePath = path.join(DIST_DIR, 'index.html');
  }

  try {
    const content = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
    res.end(content);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('dist/ not found. Run "npm run build" first or use "npm run dev".');
  }
}

function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    }
  } catch {
    // ignore browser launch failures; URL is printed in console
  }
}

async function isExistingQuizFlow(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/banks`, {
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { banks?: unknown };
    return Array.isArray(data?.banks);
  } catch {
    return false;
  }
}

function startServer(port: number, maxPort: number): void {
  const server = http.createServer(async (req, res) => {
    const handled = await handleApiRequest(req, res);
    if (!handled) {
      await serveStatic(req, res);
    }
  });

  server.on('error', async (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      const url = `http://localhost:${port}`;
      if (SHOULD_OPEN && (await isExistingQuizFlow(port))) {
        console.log('');
        console.log('============================================================');
        console.log('  QuizFlow 已经在运行中，正在为你直接打开刷题页面...');
        console.log(`  地址：${url}`);
        console.log('============================================================');
        openBrowser(url);
        setTimeout(() => process.exit(0), 1500);
        return;
      }
      if (port < maxPort) {
        startServer(port + 1, maxPort);
        return;
      }
      console.error(`无法启动 QuizFlow：端口 ${BASE_PORT}-${maxPort} 均被占用。`);
      process.exit(1);
    }
    console.error('QuizFlow 启动失败：', err);
    process.exit(1);
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log('');
    console.log('============================================================');
    console.log('  QuizFlow 复习刷题工具 已启动！');
    console.log('============================================================');
    console.log('');
    console.log('  浏览器会自动打开刷题页面。');
    console.log('  如果没有自动打开，请复制下面的网址到浏览器地址栏回车：');
    console.log('');
    console.log(`      ${url}`);
    console.log('');
    console.log('  小提示：');
    console.log('  - 刷题期间请保持本窗口开启（可以点击右上角「—」最小化）。');
    console.log('  - 用完直接关掉本窗口即可，所有进度和错题已自动保存在 data 文件夹。');
    console.log('============================================================');
    console.log('');
    if (SHOULD_OPEN) {
      openBrowser(url);
    }
  });
}

startServer(BASE_PORT, BASE_PORT + 20);
