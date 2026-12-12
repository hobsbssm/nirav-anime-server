'use strict';
/* Regression: Render runs `node src/boot.js`. Boot must open the port and
 * reach the real server even when S3 restore fails (403 empty bucket) or
 * hangs, and when the FCM secret is absent or malformed.
 * Live incident 2026-12-12: "Application exited early", no port opened. */
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(port, child, timeoutMs = 25000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`boot exited early code=${child.exitCode} log=${child._log}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      const j = await r.json().catch(() => ({}));
      last = JSON.stringify(j);
      if (r.ok && j.status === 'ok' && 'push' in j) return j;
    } catch { /* port not open yet */ }
    await sleep(250);
  }
  throw new Error(`health never ok (last=${last}) log=${child._log}`);
}

async function runCase(name, s3Handler, extraEnv) {
  const s3 = http.createServer(s3Handler);
  await new Promise((r) => s3.listen(0, '127.0.0.1', r));
  const port = 19000 + Math.floor(Math.random() * 2000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-boot-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'boot.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, JWT_SECRET: 'test-secret',
      BACKUP_S3_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, BACKUP_S3_BUCKET: 'fake',
      S3_ACCESS_KEY_ID: 'fake', S3_SECRET_ACCESS_KEY: 'fake',
      RESTORE_TIMEOUT_MS: '2000', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child._log = '';
  child.stdout.on('data', (d) => { child._log += d; });
  child.stderr.on('data', (d) => { child._log += d; });
  try {
    const health = await waitHealth(port, child);
    assert.strictEqual(child.exitCode, null, `${name}: process still alive`);
    console.log(`boot case ok: ${name} push=${JSON.stringify(health.push)}`);
  } finally {
    child.kill('SIGKILL');
    s3.closeAllConnections && s3.closeAllConnections();
    s3.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  // Empty B2 bucket → 403; FCM secret absent.
  await runCase('s3-403 + no fcm secret',
    (req, res) => { res.writeHead(403); res.end('<Error/>'); },
    { FCM_SERVICE_ACCOUNT_PATH: '/nonexistent/nirav-firebase-adminsdk.json' });
  // S3 hangs forever; FCM secret malformed. Restore timeout must save boot.
  const bad = path.join(os.tmpdir(), 'nirav-bad-fcm.json');
  fs.writeFileSync(bad, '{not json');
  await runCase('s3-hang + malformed fcm secret',
    () => { /* never respond */ },
    { FCM_SERVICE_ACCOUNT_PATH: bad });
  fs.rmSync(bad, { force: true });
  console.log('BOOT TESTS PASS (2/2)');
})().catch((e) => { console.error('BOOT TEST FAIL:', e.message); process.exit(1); });
