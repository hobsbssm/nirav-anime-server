'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const P = require('../src/persistence');

(async () => {
  let n = 0; const ok = (c, m) => { assert(c, m); n++; };
  ok(P.backupConfig({}) === null, 'inert without env');
  const env = { BACKUP_S3_ENDPOINT: 'https://x.r2.cloudflarestorage.com', BACKUP_S3_BUCKET: 'b',
    S3_ACCESS_KEY_ID: 'ak', S3_SECRET_ACCESS_KEY: 'sk' };
  const cfg = P.backupConfig(env);
  ok(cfg && cfg.key === 'nirav-backup/nirav.db' && cfg.intervalSec === 300, 'config defaults');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-persist-'));
  const db = new DatabaseSync(path.join(dir, 'nirav.db'));
  db.exec('CREATE TABLE t(v TEXT)'); db.prepare('INSERT INTO t VALUES(?)').run('hello');

  // mock S3 store
  const store = new Map();
  const mockFetch = async (url, opts = {}) => {
    const key = url.pathname;
    if (opts.method === 'PUT') { store.set(key, Buffer.from(opts.body)); return { ok: true, status: 200 }; }
    if (!store.has(key)) return { ok: false, status: 404 };
    const buf = store.get(key);
    return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
  };

  const backups = P.startBackups(db, dir, env, mockFetch);
  await backups.snapshot();
  ok(store.size === 1, 'snapshot uploaded');
  backups.stop(); db.close();

  // simulate redeploy: fresh empty data dir -> restore
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-persist2-'));
  ok(await P.restoreIfNeeded(dir2, env, mockFetch) === true, 'restored on fresh dir');
  const db2 = new DatabaseSync(path.join(dir2, 'nirav.db'));
  ok(db2.prepare('SELECT v FROM t').get().v === 'hello', 'restored data intact');
  db2.close();
  ok(await P.restoreIfNeeded(dir2, env, mockFetch) === false, 'no overwrite of existing DB');
  ok(await P.restoreIfNeeded(dir2, {}, mockFetch) === false, 'inert restore without env');

  // signing is deterministic for a fixed date
  const h1 = P.s3Sign('GET', new URL('https://x.r2.cloudflarestorage.com/b/k'), 'abc', cfg, new Date('2026-12-12T00:00:00Z'));
  const h2 = P.s3Sign('GET', new URL('https://x.r2.cloudflarestorage.com/b/k'), 'abc', cfg, new Date('2026-12-12T00:00:00Z'));
  ok(h1.Authorization === h2.Authorization && h1.Authorization.includes('Credential=ak/20261212/auto/s3/aws4_request'), 'sigv4 stable');

  console.log(`persistence tests: ${n}/${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
