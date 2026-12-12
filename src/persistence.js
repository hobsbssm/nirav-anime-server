'use strict';
/*
 * Permanent DB persistence for the free tier (ephemeral disk resets the
 * SQLite file on every redeploy — live incident 2026-12-12).
 *
 * Route chosen: periodic SQLite snapshot (VACUUM INTO) uploaded to the
 * owner's S3 / Cloudflare R2 bucket (free 10 GB), restored on boot when
 * the local DB is missing. Zero dependencies, no async refactor of the
 * ~190 synchronous db.prepare call sites (a Postgres migration would
 * require rewriting every one of them — see docs plan in README).
 *
 * Enable by setting env: BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET,
 * S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY (optional BACKUP_S3_KEY,
 * BACKUP_S3_REGION, BACKUP_INTERVAL_SEC). Inert when unset.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** SigV4 signing region derived from the endpoint host. Backblaze B2
 *  endpoints look like s3.us-east-005.backblazeb2.com and REQUIRE that
 *  region in the credential scope ('auto' → 403 SignatureDoesNotMatch,
 *  live incident 2026-12-12). Cloudflare R2 uses 'auto'. */
function deriveRegion(endpoint) {
  let host = '';
  try { host = new URL(endpoint).host; } catch { return 'auto'; }
  const m = host.match(/^s3[.-]([a-z0-9-]+)\.(?:backblazeb2|amazonaws)\.com$/i);
  if (m) return m[1];
  return 'auto';
}

function backupConfig(env = process.env) {
  const endpoint = (env.BACKUP_S3_ENDPOINT || '').replace(/\/$/, '');
  const bucket = env.BACKUP_S3_BUCKET || '';
  const accessKey = env.S3_ACCESS_KEY_ID || '';
  const secretKey = env.S3_SECRET_ACCESS_KEY || '';
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  const envRegion = env.BACKUP_S3_REGION || '';
  return {
    endpoint, bucket, accessKey, secretKey,
    region: (envRegion && envRegion !== 'auto') ? envRegion : deriveRegion(endpoint),
    key: env.BACKUP_S3_KEY || 'nirav-backup/nirav.db',
    intervalSec: Math.max(60, parseInt(env.BACKUP_INTERVAL_SEC || '300', 10) || 300),
  };
}

function s3Sign(method, url, payloadHash, cfg, now = new Date()) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const headers = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers).sort().map((k) => `${k}:${headers[k]}\n`).join('');
  const canonical = [method, url.pathname, url.search.replace(/^\?/, ''),
    canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
  const k = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
  const signingKey = k(k(k(k('AWS4' + cfg.secretKey, dateStamp), cfg.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  headers.Authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

function objectUrl(cfg) {
  return new URL(`${cfg.endpoint}/${cfg.bucket}/${cfg.key.split('/').map(encodeURIComponent).join('/')}`);
}

async function uploadSnapshot(cfg, file, fetchImpl = fetch) {
  const body = fs.readFileSync(file);
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const url = objectUrl(cfg);
  const r = await fetchImpl(url, { method: 'PUT', headers: s3Sign('PUT', url, hash, cfg), body,
    signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('backup upload HTTP ' + r.status);
  return body.length;
}

async function downloadSnapshot(cfg, destFile, fetchImpl = fetch) {
  const url = objectUrl(cfg);
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const r = await fetchImpl(url, { method: 'GET', headers: s3Sign('GET', url, emptyHash, cfg),
    signal: AbortSignal.timeout(10000) });
  // Empty bucket / no snapshot yet: B2 answers 403 (no List permission
  // reveals existence) or 404. Either way: start fresh, never crash.
  if (r.status === 404 || r.status === 403) {
    console.log(`[persistence] no backup snapshot yet (HTTP ${r.status}), starting fresh`);
    return false;
  }
  if (!r.ok) throw new Error('backup download HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 100 || buf.subarray(0, 15).toString() !== 'SQLite format 3') {
    throw new Error('backup snapshot is not a SQLite database');
  }
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile + '.restore-tmp', buf);
  fs.renameSync(destFile + '.restore-tmp', destFile);
  return true;
}

/** Restore before the DB is opened. Returns true when a snapshot was
 *  restored. NEVER throws: any backup failure logs and the app starts
 *  fresh — persistence must never take the server down. */
async function restoreIfNeeded(dataDir, env = process.env, fetchImpl = fetch) {
  try {
    const cfg = backupConfig(env);
    if (!cfg) return false;
    const dbFile = path.join(dataDir, 'nirav.db');
    if (fs.existsSync(dbFile) && fs.statSync(dbFile).size > 0) return false;
    const ok = await downloadSnapshot(cfg, dbFile, fetchImpl);
    if (ok) console.log('[persistence] database restored from backup snapshot');
    return ok;
  } catch (e) {
    console.error('[persistence] restore failed, starting fresh:', e.message);
    return false;
  }
}

/** Periodic snapshot upload. db: node:sqlite DatabaseSync. */
function startBackups(db, dataDir, env = process.env, fetchImpl = fetch) {
  const cfg = backupConfig(env);
  if (!cfg) return null;
  let running = false;
  async function snapshot() {
    if (running) return;
    running = true;
    const tmp = path.join(dataDir, 'backup-snapshot.db');
    try {
      fs.rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const bytes = await uploadSnapshot(cfg, tmp, fetchImpl);
      console.log(`[persistence] backup snapshot uploaded (${bytes} bytes)`);
    } catch (e) {
      console.error('[persistence] backup failed:', e.message);
    } finally {
      fs.rmSync(tmp, { force: true });
      running = false;
    }
  }
  const timer = setInterval(snapshot, cfg.intervalSec * 1000);
  timer.unref();
  const first = setTimeout(snapshot, 30 * 1000);
  first.unref();
  return { snapshot, stop: () => { clearInterval(timer); clearTimeout(first); } };
}

module.exports = { backupConfig, deriveRegion, s3Sign, uploadSnapshot, downloadSnapshot, restoreIfNeeded, startBackups };
