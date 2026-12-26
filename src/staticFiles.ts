import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const findFile = async (path: string) => {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? { path, size: info.size } : null;
};

/** Отдаёт файл собранной игры. Страницы игры (/shop, /profile) открывает index.html */
export const serveStatic = async (root: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const base = resolve(root);
  const target = resolve(base, `.${decoded}`);
  if (decoded.includes('\0') || (target !== base && !target.startsWith(base + sep))) return false;

  const file = (await findFile(target)) ?? (extname(target) ? null : await findFile(resolve(base, 'index.html')));
  if (!file) return false;

  res.writeHead(200, {
    'Content-Type': TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': file.size,
    // В именах файлов из assets есть хеш содержимого, остальные проверяются при каждом открытии
    'Cache-Control': decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(file.path), res);
  return true;
};
