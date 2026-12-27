import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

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

const IMAGES = new Set(['.svg', '.png', '.jpg', '.webp', '.ico']);
/** Час телефон берёт картинку из памяти. Потом ещё неделю показывает её сразу, а новую проверяет в фоне.
 *  В именах файлов из assets есть хеш содержимого, поэтому они не меняются никогда. Страница проверяется каждый раз */
const IMAGE_CACHE = 'public, max-age=3600, stale-while-revalidate=604800';

const findFile = async (path: string) => {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? { path, size: info.size, modified: info.mtimeMs } : null;
};

type StaticFile = NonNullable<Awaited<ReturnType<typeof findFile>>>;
type Encoding = 'br' | 'gzip';

// Картинки png, jpg, webp и шрифты уже сжаты, а мелкие файлы от сжатия почти не выигрывают
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg']);
const MIN_SIZE = 1024;

const compressors: Record<Encoding, (data: Buffer) => Promise<Buffer>> = {
  br: (data) => promisify(brotliCompress)(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
  gzip: (data) => promisify(gzip)(data, { level: 9 }),
};

/** Сжатые файлы хранятся в памяти: каждый сжимается один раз, а после обновления игры – заново */
const compressed = new Map<string, { version: string; body: Promise<Buffer> }>();

const compress = (file: StaticFile, encoding: Encoding) => {
  const key = `${encoding}:${file.path}`;
  const version = `${file.size}:${file.modified}`;
  const known = compressed.get(key);
  if (known?.version === version) return known.body;
  const body = readFile(file.path).then(compressors[encoding]);
  compressed.set(key, { version, body });
  body.catch(() => compressed.delete(key));
  return body;
};

/** Лучшее сжатие, которое понимает браузер. Запись вида «br;q=0» означает отказ */
const pickEncoding = (header: string | string[] | undefined): Encoding | null => {
  const accepted = String(header ?? '').toLowerCase().split(',').map((part) => part.trim())
    .filter((part) => !/;\s*q=0(\.0*)?$/.test(part)).map((part) => part.split(';')[0].trim());
  return accepted.includes('br') ? 'br' : accepted.includes('gzip') ? 'gzip' : null;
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

  const extension = extname(file.path).toLowerCase();
  const etag = `W/"${file.size.toString(16)}-${Math.round(file.modified).toString(16)}"`;
  const headers = {
    ETag: etag,
    'Cache-Control': decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : IMAGES.has(extension) ? IMAGE_CACHE : 'no-cache',
  };
  // Файл не менялся с прошлого раза – отправлять его ещё раз незачем
  if (String(req.headers['if-none-match'] ?? '').split(',').some((tag) => tag.trim() === etag)) {
    res.writeHead(304, headers).end();
    return true;
  }
  const canCompress = COMPRESSIBLE.has(extension) && file.size >= MIN_SIZE;
  const encoding = canCompress ? pickEncoding(req.headers['accept-encoding']) : null;
  const body = encoding ? await compress(file, encoding) : null;

  res.writeHead(200, {
    'Content-Type': TYPES[extension] ?? 'application/octet-stream',
    'Content-Length': body ? body.length : file.size,
    ...(encoding && { 'Content-Encoding': encoding }),
    ...(canCompress && { Vary: 'Accept-Encoding' }),
    ...headers,
  });
  if (req.method === 'HEAD') res.end();
  else if (body) res.end(body);
  else await pipeline(createReadStream(file.path), res);
  return true;
};
