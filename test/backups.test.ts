import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkDatabase, createBackup, getBackupAge, listBackups, restoreBackup } from '../src/backups.ts';
import { openDatabase } from '../src/database.ts';
import { createSaves } from '../src/saves.ts';

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'plant-backup-'));
  return { root, file: join(root, 'game.db'), dir: join(root, 'backups') };
};
const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12));

test('копия работающей базы проверяется, старые удаляются', async () => {
  const { root, file, dir } = setup();
  const db = openDatabase(file);
  createSaves(db);
  for (let n = 1; n <= 4; n++) assert.equal((await createBackup(file, dir, 3, day(n))).count, 0);
  assert.deepEqual(listBackups(dir), [2, 3, 4].map((n) => `game-2026-01-0${n}_12-00-00.db`));
  assert.ok(getBackupAge(dir) < 60_000);
  assert.equal(getBackupAge(join(root, 'нет')), Infinity);
  db.close();
  rmSync(root, { recursive: true });
});

test('восстановление возвращает старые данные и не теряет нынешние', async () => {
  const { root, file, dir } = setup();
  let db = openDatabase(file);
  createSaves(db);
  db.exec('CREATE TABLE note (text TEXT); INSERT INTO note VALUES (\'старое\')');
  const { name } = await createBackup(file, dir, 3);
  db.exec('UPDATE note SET text = \'новое\'');
  db.close();

  const { previous } = await restoreBackup(file, dir, name);
  const read = (path: string) => {
    db = openDatabase(path);
    const row = db.prepare('SELECT text FROM note').get() as { text: string };
    db.close();
    return row.text;
  };
  assert.equal(read(file), 'старое');
  assert.equal(read(previous!), 'новое');
  rmSync(root, { recursive: true });
});

test('повреждённая копия и чужое имя не трогают базу', async () => {
  const { root, file, dir } = setup();
  const db = openDatabase(file);
  createSaves(db);
  await createBackup(file, dir, 3);
  db.close();
  writeFileSync(join(dir, 'game-2026-01-01_12-00-00.db'), 'мусор');
  await assert.rejects(restoreBackup(file, dir, 'game-2026-01-01_12-00-00.db'));
  await assert.rejects(restoreBackup(file, dir, '../game.db'));
  assert.equal(checkDatabase(file), 0);
  assert.ok(!existsSync(`${file}.restore`));
  rmSync(root, { recursive: true });
});
