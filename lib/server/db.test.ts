import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { executeReadOnly, tableRowCounts } from './db';

const originalAllowedDirs = process.env.SQLITE_ALLOWED_DIRS;
const tempDirs: string[] = [];

afterEach(() => {
  if (originalAllowedDirs === undefined) delete process.env.SQLITE_ALLOWED_DIRS;
  else process.env.SQLITE_ALLOWED_DIRS = originalAllowedDirs;
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function sqliteProfile(databasePath: string) {
  return {
    dialect: 'sqlite' as const,
    name: 'test',
    description: '',
    path: databasePath,
    ssl: false,
    sslRejectUnauthorized: true,
    timeoutMs: 30_000,
    maxRows: 500,
    maxResponseBytes: 5_000_000,
    allowedObjects: [],
  };
}

test('does not open a database for an already-cancelled query', async () => {
  const abort = new AbortController();
  abort.abort();

  await expect(
    executeReadOnly(
      sqliteProfile('/definitely/missing/queryroom.sqlite'),
      'SELECT 1',
      abort.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

test('rejects a SQLite symlink that escapes the configured directory', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'queryroom-db-test-'));
  tempDirs.push(root);
  const allowed = path.join(root, 'allowed');
  const outside = path.join(root, 'outside.sqlite');
  const link = path.join(allowed, 'linked.sqlite');
  mkdirSync(allowed);
  writeFileSync(outside, 'not opened');
  symlinkSync(outside, link);
  process.env.SQLITE_ALLOWED_DIRS = allowed;

  await expect(executeReadOnly(sqliteProfile(link), 'SELECT 1')).rejects.toThrow(
    'outside the directories allowed',
  );
});

// Counts to a billion: keeps SQLite busy far longer than any test waits.
const SLOW_SQL =
  'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM (SELECT x FROM c LIMIT 1000000000)';

function sqliteFile() {
  const root = mkdtempSync(path.join(tmpdir(), 'queryroom-sqlite-'));
  tempDirs.push(root);
  const file = path.join(root, 'test.sqlite');
  const db = new Database(file);
  db.exec(
    "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER); INSERT INTO users VALUES (1, 'Asha'), (2, 'Ravi'); INSERT INTO orders VALUES (10, 1), (11, 1), (12, 2);",
  );
  db.close();
  return file;
}

test('runs SQLite queries outside the server process', async () => {
  const result = await executeReadOnly(
    sqliteProfile(sqliteFile()),
    'SELECT u.id, o.id FROM users u JOIN orders o ON o.user_id = u.id ORDER BY o.id',
  );
  expect(result.rows).toEqual([
    { id: 1, id_2: 10 },
    { id: 1, id_2: 11 },
    { id: 2, id_2: 12 },
  ]);
  const counts = await tableRowCounts(sqliteProfile(sqliteFile()));
  expect(counts.counts.map(count => [count.table, count.rows])).toEqual([
    ['orders', 3],
    ['users', 2],
  ]);
});

test('stops a long SQLite query at the time limit without blocking the server', async () => {
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 50);
  const started = performance.now();
  try {
    await expect(
      executeReadOnly({ ...sqliteProfile(sqliteFile()), timeoutMs: 1000 }, SLOW_SQL),
    ).rejects.toThrow('after 1s');
  } finally {
    clearInterval(ticker);
  }
  expect(performance.now() - started).toBeLessThan(3000);
  expect(ticks).toBeGreaterThan(10);
});

test('stops a long SQLite query when the run is cancelled', async () => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 300);
  const started = performance.now();
  await expect(
    executeReadOnly({ ...sqliteProfile(sqliteFile()), timeoutMs: 0 }, SLOW_SQL, abort.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(performance.now() - started).toBeLessThan(2000);
});

test('reports SQLite errors from the query process', async () => {
  await expect(
    executeReadOnly(sqliteProfile(sqliteFile()), 'SELECT nope FROM users'),
  ).rejects.toThrow('no such column: nope');
});
