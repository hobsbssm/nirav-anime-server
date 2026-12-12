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

  // B2 region derivation (live 403 incident: 'auto' breaks B2 signing)
  ok(P.deriveRegion('https://s3.us-east-005.backblazeb2.com') === 'us-east-005', 'B2 region from endpoint');
  ok(P.deriveRegion('https://x.r2.cloudflarestorage.com') === 'auto', 'R2 region auto');
  const b2cfg = P.backupConfig({ BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
    BACKUP_S3_BUCKET: 'nirav-backup', S3_ACCESS_KEY_ID: 'ak', S3_SECRET_ACCESS_KEY: 'sk' });
  ok(b2cfg.region === 'us-east-005', 'backup config B2 region');
  const hb = P.s3Sign('GET', new URL('https://s3.us-east-005.backblazeb2.com/nirav-backup/k'),
    'abc', b2cfg, new Date('2026-12-12T00:00:00Z'));
  ok(hb.Authorization.includes('/us-east-005/s3/aws4_request'), 'B2 credential scope');

  // empty bucket: 403 (B2) and 404 both mean "no snapshot yet"
  const b2env = { BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
    BACKUP_S3_BUCKET: 'nirav-backup', S3_ACCESS_KEY_ID: 'ak', S3_SECRET_ACCESS_KEY: 'sk' };
  for (const status of [403, 404]) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-persist-empty-'));
    const r = await P.restoreIfNeeded(d, b2env, async () => ({ ok: false, status }));
    ok(r === false && !fs.existsSync(path.join(d, 'nirav.db')), `restore HTTP ${status} starts fresh`);
  }
  // network failure / garbage snapshot: log + continue, never throw
  const dNet = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-persist-net-'));
  ok(await P.restoreIfNeeded(dNet, b2env, async () => { throw new Error('ECONNRESET'); }) === false,
    'restore network error never throws');
  const dBad = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-persist-bad-'));
  ok(await P.restoreIfNeeded(dBad, b2env, async () => ({ ok: true, status: 200,
    arrayBuffer: async () => new TextEncoder().encode('not a db').buffer })) === false,
    'restore garbage snapshot never throws');

  console.log(`persistence tests: ${n}/${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
