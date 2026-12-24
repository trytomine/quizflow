import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { defineConfig, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { handleApiRequest } from './server/router.js';

function readPackageVersion(): string {
  try {
    const raw = fsSync.readFileSync(path.resolve(import.meta.dirname, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : '1.1.0';
  } catch {
    return '1.1.0';
  }
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function listFilesRecursive(rootDir: string, relPrefix = ''): Promise<string[]> {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full, rel)));
    } else if (entry.isFile()) {
      results.push(`/${rel}`);
    }
  }
  return results;
}

function buildServiceWorkerSource(
  cacheName: string,
  precacheUrls: string[],
  appVersion: string,
): string {
  return `const CACHE_NAME = ${JSON.stringify(cacheName)};
const APP_VERSION = ${JSON.stringify(appVersion)};
const PRECACHE_URLS = ${JSON.stringify(precacheUrls, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('quizflow-pwa-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('/index.html')),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      });
    }),
  );
});
`;
}

export default defineConfig(({ mode }) => {
  const isStatic = mode === 'static';
  const appVersion = readPackageVersion();
  const defaultWorkerUrl = (process.env.QUIZFLOW_DEFAULT_WORKER_URL ?? '').trim();
  const plugins: PluginOption[] = [react(), tailwindcss()];

  if (!isStatic) {
    plugins.push({
      name: 'quizflow-local-api',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith('/api')) {
            next();
            return;
          }
          handleApiRequest(req, res).catch((err) => {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: String(err) }));
          });
        });
      },
    });

    plugins.push({
      name: 'quizflow-pdfjs-assets',
      configureServer(server) {
        const pdfjsRoot = path.resolve(import.meta.dirname, 'node_modules', 'pdfjs-dist');
        server.middlewares.use((req, res, next) => {
          const rawUrl = req.url ?? '';
          const pathname = rawUrl.split('?')[0];
          let subDir: 'cmaps' | 'standard_fonts' | null = null;
          let rel = '';
          if (pathname.startsWith('/pdfjs/cmaps/')) {
            subDir = 'cmaps';
            rel = pathname.slice('/pdfjs/cmaps/'.length);
          } else if (pathname.startsWith('/pdfjs/standard_fonts/')) {
            subDir = 'standard_fonts';
            rel = pathname.slice('/pdfjs/standard_fonts/'.length);
          }
          if (!subDir || !rel) {
            next();
            return;
          }
          const safeName = path.basename(decodeURIComponent(rel));
          if (!safeName || safeName === '.' || safeName === '..') {
            res.statusCode = 400;
            res.end('Invalid asset path');
            return;
          }
          const filePath = path.join(pdfjsRoot, subDir, safeName);
          fs.readFile(filePath)
            .then((buf) => {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/octet-stream');
              res.setHeader('Cache-Control', 'public, max-age=86400');
              res.end(buf);
            })
            .catch(() => {
              res.statusCode = 404;
              res.end('Not found');
            });
        });
      },
      async closeBundle() {
        const pdfjsRoot = path.resolve(import.meta.dirname, 'node_modules', 'pdfjs-dist');
        const distPdfjs = path.resolve(import.meta.dirname, 'dist', 'pdfjs');
        for (const subDir of ['cmaps', 'standard_fonts'] as const) {
          const srcDir = path.join(pdfjsRoot, subDir);
          const stat = await fs.stat(srcDir).catch(() => null);
          if (stat?.isDirectory()) {
            await copyDirRecursive(srcDir, path.join(distPdfjs, subDir));
          }
        }
      },
    });
  } else {
    plugins.push({
      name: 'quizflow-pwa-sw',
      async closeBundle() {
        const distDir = path.resolve(import.meta.dirname, 'dist');
        const allFiles = await listFilesRecursive(distDir);
        const precacheSet = new Set<string>(['/', '/index.html']);
        for (const file of allFiles) {
          if (file === '/sw.js' || file === '/_redirects') continue;
          if (
            file === '/manifest.webmanifest' ||
            file.startsWith('/assets/') ||
            file.startsWith('/icons/')
          ) {
            precacheSet.add(file);
          }
        }
        const cacheName = `quizflow-pwa-${appVersion}-${Date.now().toString(36)}`;
        const swSource = buildServiceWorkerSource(cacheName, Array.from(precacheSet).sort(), appVersion);
        await fs.writeFile(path.join(distDir, 'sw.js'), swSource, 'utf8');
      },
    });
  }

  return {
    plugins,
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
      __QUIZFLOW_DEFAULT_WORKER_URL__: JSON.stringify(defaultWorkerUrl),
    },
    server: {
      port: 5173,
      host: '127.0.0.1',
      watch: {
        ignored: ['**/data/**', '**/release/**'],
      },
    },
  };
});
