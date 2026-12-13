'use strict';
/*
 * Permanent media storage for uploaded episode files.
 *
 * Render free disk is ephemeral: a redeploy wipes UPLOAD_DIR, so an
 * uploaded 367 MB episode would vanish even if the upload succeeded.
 * Completed uploads are therefore streamed to the owner's Backblaze B2
 * bucket (same S3 credentials as the DB backup; MEDIA_S3_BUCKET can
 * point at a dedicated bucket later, default = backup bucket under
 * the media/ prefix) and /media/<name> proxies Range requests to B2.
 *
 * Everything streams: putFile sends a file read-stream with
 * UNSIGNED-PAYLOAD signing (no whole-file hash, no buffering), and
 * getObject returns the fetch response for the caller to pipe.
 * Zero dependencies; signing reuses persistence.s3Sign.
 */
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const persistence = require('./persistence');

function mediaConfig(env = process.env) {
  let endpoint = (env.MEDIA_S3_ENDPOINT || env.BACKUP_S3_ENDPOINT || '').trim().replace(/\/$/, '');
  const bucket = (env.MEDIA_S3_BUCKET || env.BACKUP_S3_BUCKET || '').trim();
  const accessKey = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretKey = (env.S3_SECRET_ACCESS_KEY || '').trim();
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  if (!/^https?:\/\//i.test(endpoint)) endpoint = 'https://' + endpoint;
  try {
    const u = new URL(endpoint);
    if (u.pathname === '/' + bucket) { u.pathname = '/'; endpoint = u.origin; }
  } catch { /* signing surfaces the error */ }
  const envRegion = (env.BACKUP_S3_REGION || '').trim();
  return {
    endpoint, bucket, accessKey, secretKey,
    region: (envRegion && envRegion !== 'auto') ? envRegion : persistence.deriveRegion(endpoint),
    prefix: (env.MEDIA_S3_PREFIX || 'media/').replace(/^\//, ''),
  };
}

const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex');

function createMedia(env = process.env, fetchImpl = fetch) {
  const cfg = mediaConfig(env);
  const status = { configured: !!cfg, lastUploadAt: null, lastUploadBytes: null,
    lastError: null, lastErrorAt: null, uploads: 0, failures: 0 };
  const keyFor = (name) => (cfg ? cfg.prefix : 'media/') + name;
  const urlFor = (key) => new URL(
    `${cfg.endpoint}/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`);
  function recordError(e) {
    status.lastError = String(e && e.message || e).slice(0, 300);
    status.lastErrorAt = new Date().toISOString();
    status.failures++;
  }
  async function errorCode(r) {
    try {
      const text = await r.text();
      const m = text.match(/<Code>([^<]+)<\/Code>/);
      return m ? m[1] : '';
    } catch { return ''; }
  }

  /** Stream a local file to B2 via raw http(s) request — fetch/undici
   *  buffers streamed request bodies in RAM (measured +378 MB RSS for
   *  a 400 MB file), which is exactly the OOM we are fixing. */
  function putFile(filePath, name, contentType) {
    if (!cfg) return Promise.reject(new Error('media storage not configured'));
    const size = fs.statSync(filePath).size;
    const url = urlFor(keyFor(name));
    const headers = { ...persistence.s3Sign('PUT', url, 'UNSIGNED-PAYLOAD', cfg),
      'content-length': String(size),
      'content-type': contentType || 'application/octet-stream' };
    return new Promise((resolve, reject) => {
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.request(url, { method: 'PUT', headers }, (res) => {
        let body = '';
        res.on('data', (c) => { if (body.length < 4096) body += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            status.lastUploadAt = new Date().toISOString();
            status.lastUploadBytes = size;
            status.lastError = null; status.lastErrorAt = null;
            status.uploads++;
            resolve({ key: keyFor(name), bytes: size });
          } else {
            const m = body.match(/<Code>([^<]+)<\/Code>/);
            const e = new Error(`media upload HTTP ${res.statusCode} ${m ? m[1] : ''}`.trim());
            recordError(e); reject(e);
          }
        });
      });
      req.setTimeout(15 * 60 * 1000, () => req.destroy(new Error('media upload timeout')));
      req.on('error', (e) => { recordError(e); reject(e); });
      fs.createReadStream(filePath).on('error', (e) => req.destroy(e)).pipe(req);
    });
  }

  /** Signed GET (Range passthrough). Returns the fetch Response or null on 404. */
  async function getObject(name, range) {
    if (!cfg) return null;
    const url = urlFor(keyFor(name));
    const headers = { ...persistence.s3Sign('GET', url, EMPTY_HASH, cfg) };
    if (range) headers.Range = range;
    const r = await fetchImpl(url, { method: 'GET', headers,
      signal: AbortSignal.timeout(60 * 1000) });
    if (r.status === 404) { if (r.body) { try { await r.body.cancel(); } catch {} } return null; }
    return r;
  }

  async function headObject(name) {
    if (!cfg) return null;
    const url = urlFor(keyFor(name));
    const r = await fetchImpl(url, { method: 'HEAD',
      headers: persistence.s3Sign('HEAD', url, EMPTY_HASH, cfg),
      signal: AbortSignal.timeout(15000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`media head HTTP ${r.status}`);
    const len = r.headers && r.headers.get
      ? parseInt(r.headers.get('content-length') || '0', 10) : 0;
    return { bytes: len || null };
  }

  async function deleteObject(name) {
    if (!cfg) return false;
    const url = urlFor(keyFor(name));
    const r = await fetchImpl(url, { method: 'DELETE',
      headers: persistence.s3Sign('DELETE', url, EMPTY_HASH, cfg),
      signal: AbortSignal.timeout(15000) });
    if (r.body) { try { await r.body.cancel(); } catch {} }
    return r.ok || r.status === 404;
  }

  return { configured: () => !!cfg, putFile, getObject, headObject, deleteObject,
    getStatus: () => ({ ...status }), keyFor };
}

module.exports = { createMedia, mediaConfig };
