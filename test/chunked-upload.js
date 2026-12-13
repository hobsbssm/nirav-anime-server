'use strict';
/* Regression: owner episodes ~367 MB failed at 100% («السيرفر واجه
   مشكلة مؤقتة», 7 of 8) because the server buffered the whole file
   in RAM on Render free (~512 MB).
   This test uploads a real 400 MB file in 8 MB chunks against a mock
   B2 (S3) endpoint and asserts: flat memory, resume after a missing
   chunk, assembly integrity, B2 move (video local copy RETAINED for
   cut analysis — B2 download-bandwidth fix — then Range playback
   proxied from B2 once the retained copy is released). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.homedir(), '.nirav-chunked-test-')) // /tmp is 512MB tmpfs here;
const s3dir = path.join(tmp, 's3'); fs.mkdirSync(s3dir);
const objects = new Map(); // key -> file

const s3 = http.createServer((req, res) => {
  const key = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1));
  if (req.method === 'PUT') {
    const dest = path.join(s3dir, crypto.randomBytes(6).toString('hex'));
    const out = fs.createWriteStream(dest);
    req.pipe(out);
    out.on('finish', () => { objects.set(key, dest); res.writeHead(200); res.end(); });
    out.on('error', () => { res.writeHead(500); res.end(); });
    return;
  }
  const file = objects.get(key);
  if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
  const size = fs.statSync(file).size;
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': size }); return res.end();
  }
  if (req.method === 'GET') {
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = Math.min(m[2] ? parseInt(m[2], 10) : size - 1, size - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Length': size });
    return fs.createReadStream(file).pipe(res);
  }
  res.writeHead(405); res.end();
});

let base, passed = 0, failed = 0;
const check = (n, c, x) => { c ? (passed++, console.log('PASS', n)) : (failed++, console.log('FAIL', n, x || '')); };
async function call(method, p, body, token) {
  const r = await fetch(base + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
function putChunk(id, index, file, offset, len, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${base}/api/admin/upload/${id}/chunk/${index}`);
    const req = http.request(u, { method: 'PUT',
      headers: { Authorization: 'Bearer ' + token,
        'Content-Type': 'application/octet-stream', 'Content-Length': len } }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode,
        json: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    fs.createReadStream(file, { start: offset, end: offset + len - 1 }).pipe(req);
  });
}

(async () => {
  await new Promise((r) => s3.listen(0, r));
  process.env.DATA_DIR = path.join(tmp, 'data');
  process.env.PORT = '0';
  process.env.BACKUP_S3_ENDPOINT = `http://127.0.0.1:${s3.address().port}`;
  process.env.BACKUP_S3_BUCKET = 'nirav-backup';
  process.env.S3_ACCESS_KEY_ID = 'test-key-id';
  process.env.S3_SECRET_ACCESS_KEY = 'test-secret';
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  const health = await call('GET', '/api/health');
  check('health: media configured + chunked upload advertised',
    health.json.media.configured === true && health.json.upload.chunked === true,
    health.text);

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login',
    { username: 'owner', password: 'test-password-123' })).json.token;

  // 400 MB patterned file (streamed generation, no RAM blowup here either)
  const SIZE = 400 * 1024 * 1024;
  const src = path.join(tmp, '05.mp4');
  {
    const out = fs.createWriteStream(src);
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 400; i++) {
      block.fill(i % 251);
      if (!out.write(block)) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r) => out.end(r));
  }
  const srcHash = await new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(src).on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')));
  });

  let r = await call('POST', '/api/admin/upload/init',
    { filename: '05.mp4', size: SIZE, chunkSize: 8 * 1024 * 1024 }, token);
  check('init session', r.status === 201 && r.json.totalChunks === 50, r.text);
  const id = r.json.uploadId;
  const CH = r.json.chunkSize;

  const rss0 = process.memoryUsage().rss;
  let rssPeak = rss0;
  const sampler = setInterval(() => {
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  }, 50);

  // Upload all chunks except #17 (simulated drop), then complete -> 409
  for (let i = 0; i < 50; i++) {
    if (i === 17) continue;
    const up = await putChunk(id, i, src, i * CH, Math.min(CH, SIZE - i * CH), token);
    if (up.status !== 200) { check(`chunk ${i}`, false, JSON.stringify(up)); break; }
  }
  r = await call('POST', `/api/admin/upload/${id}/complete`, {}, token);
  check('complete with missing chunk -> 409 naming the gap',
    r.status === 409 && /ناقص/.test(r.json.error), r.text);

  // Resume: re-init same filename+size returns same session + received
  r = await call('POST', '/api/admin/upload/init',
    { filename: '05.mp4', size: SIZE, chunkSize: CH }, token);
  check('re-init resumes same session with 49/50 chunks',
    r.json.uploadId === id && r.json.received.length === 49 &&
    !r.json.received.includes(17), r.text.slice(0, 200));

  const up17 = await putChunk(id, 17, src, 17 * CH, CH, token);
  check('missing chunk lands on resume', up17.status === 200 &&
    up17.json.received.length === 50, JSON.stringify(up17).slice(0, 200));

  r = await call('POST', `/api/admin/upload/${id}/complete`, {}, token);
  clearInterval(sampler);
  check('complete: published to B2 storage',
    r.status === 201 && r.json.storage === 'b2' && r.json.bytes === SIZE, r.text);
  const stored = r.json.file;
  // Bandwidth fix: the just-uploaded video stays local (marked) so
  // cut analysis reads it from disk instead of re-downloading from B2.
  check('video local copy retained + marked after B2 move',
    r.json.localRetained === true &&
    fs.existsSync(path.join(tmp, 'data', 'uploads', stored)) &&
    fs.existsSync(path.join(tmp, 'data', 'uploads', '.analysis-cache',
      stored + '.json')));
  const b2file = objects.get(`nirav-backup/media/${stored}`);
  check('object exists in B2 bucket under media/', !!b2file);
  const b2Hash = await new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(b2file).on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')));
  });
  check('assembled file byte-identical (sha256)', b2Hash === srcHash);

  const growthMB = Math.round((rssPeak - rss0) / 1048576);
  console.log(`  memory: rss start ${Math.round(rss0 / 1048576)}MB peak ${Math.round(rssPeak / 1048576)}MB growth ${growthMB}MB for 400MB upload`);
  check('memory stays flat (<150MB growth for 400MB file)', growthMB < 150);

  // Range playback: retained local copy serves first (no B2 download);
  // after analysis releases it, Range proxies from B2. Byte at offset
  // 17*8MB = block 136 -> 136%251.
  const off = 17 * CH + 12345;
  const rangeLocal = await fetch(`${base}/media/${encodeURIComponent(stored)}`,
    { headers: { Range: `bytes=${off}-${off + 99}` } });
  const rangeLocalBuf = Buffer.from(await rangeLocal.arrayBuffer());
  check('Range request served from retained local copy with correct bytes',
    rangeLocal.status === 206 && rangeLocalBuf.length === 100 &&
    rangeLocalBuf.every((b) => b === (Math.floor(off / 1048576) % 251)),
    `status=${rangeLocal.status} len=${rangeLocalBuf.length}`);
  // Simulate post-analysis release, then B2 proxy must take over.
  fs.rmSync(path.join(tmp, 'data', 'uploads', stored), { force: true });
  fs.rmSync(path.join(tmp, 'data', 'uploads', '.analysis-cache',
    stored + '.json'), { force: true });
  const rangeRes = await fetch(`${base}/media/${encodeURIComponent(stored)}`,
    { headers: { Range: `bytes=${off}-${off + 99}` } });
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  check('Range request proxied from B2 after local release, correct bytes',
    rangeRes.status === 206 && rangeBuf.length === 100 &&
    rangeBuf.every((b) => b === (Math.floor(off / 1048576) % 251)),
    `status=${rangeRes.status} len=${rangeBuf.length}`);

  // Idempotent complete + legacy streamed upload still works
  r = await call('POST', `/api/admin/upload/${id}/complete`, {}, token);
  check('complete is idempotent', r.status === 201 && r.json.file === stored, r.text);
  const legacy = await fetch(`${base}/api/admin/upload?filename=poster.jpg`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: Buffer.alloc(5000, 3) });
  const legacyJson = await legacy.json();
  check('legacy single-POST streams + lands in B2',
    legacy.status === 201 && legacyJson.storage === 'b2' && legacyJson.bytes === 5000,
    JSON.stringify(legacyJson));
  check('non-video local copy still removed after B2 move (not retained)',
    !legacyJson.localRetained &&
    !fs.existsSync(path.join(tmp, 'data', 'uploads', legacyJson.file)));

  console.log(`\nchunked-upload: ${passed} passed, ${failed} failed`);
  server.close(); s3.close(); fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
