import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { serveStatic } from '../src/staticFiles.ts';

const dir = mkdtempSync(join(tmpdir(), 'plant-static-'));
const script = 'const plant = "растение";\n'.repeat(500);
const picture = randomBytes(5000);
const server = createServer((req, res) => void serveStatic(dir, req.url ?? '/', req, res));

before(async () => {
  writeFileSync(join(dir, 'game.js'), script);
  writeFileSync(join(dir, 'small.js'), 'let a');
  writeFileSync(join(dir, 'pot.png'), picture);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true });
});

// Не fetch: он сам распаковывает ответ и скрывает, что пришло на самом деле
const get = (path: string, accept?: string, method = 'GET', known?: string) => new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }>((done, fail) => {
  request({ port: (server.address() as AddressInfo).port, path, method, headers: { ...(accept && { 'Accept-Encoding': accept }), ...(known && { 'If-None-Match': known }) } }, (res) => {
    const parts: Buffer[] = [];
    res.on('data', (part: Buffer) => parts.push(part)).on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) })).on('error', fail);
  }).on('error', fail).end();
});

test('сжимает файлы так, как понимает браузер', async () => {
  const br = await get('/game.js', 'gzip, deflate, br, zstd');
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers.vary, 'Accept-Encoding');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.ok(br.body.length < script.length / 10);
  assert.equal(brotliDecompressSync(br.body).toString(), script);

  const gz = await get('/game.js', 'gzip, br;q=0');
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gz.body).toString(), script);

  const plain = await get('/game.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body.toString(), script);

  const head = await get('/game.js', 'br', 'HEAD');
  assert.equal(head.headers['content-length'], br.headers['content-length']);
  assert.equal(head.body.length, 0);
});

test('картинки и мелкие файлы отдаёт как есть', async () => {
  const png = await get('/pot.png', 'br');
  assert.equal(png.headers['content-encoding'], undefined);
  assert.deepEqual(png.body, picture);
  assert.equal((await get('/small.js', 'br')).body.toString(), 'let a');
});

test('после обновления файла отдаёт новую версию', async () => {
  const next = script + 'let updated;';
  writeFileSync(join(dir, 'game.js'), next);
  assert.equal(brotliDecompressSync((await get('/game.js', 'br')).body).toString(), next);
});

test('картинку, которая уже есть у игрока, второй раз не отправляет', async () => {
  const first = await get('/pot.png');
  assert.equal(first.status, 200);
  assert.match(first.headers['cache-control'] ?? '', /max-age=3600/);
  const again = await get('/pot.png', undefined, 'GET', first.headers.etag);
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);

  writeFileSync(join(dir, 'pot.png'), randomBytes(6000));
  const changed = await get('/pot.png', undefined, 'GET', first.headers.etag);
  assert.equal(changed.status, 200);
  assert.equal(changed.body.length, 6000);
  assert.equal((await get('/small.js')).headers['cache-control'], 'no-cache');
});
