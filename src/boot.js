'use strict';
/* Entry point (Render startCommand: node src/boot.js).
 *
 * Order matters, two live incidents 2026-12-12:
 *  1. server.js only listened under `require.main === module`, which is
 *     false when boot.js requires it → no port, "Application exited early".
 *  2. A hanging S3 restore fetch blocked boot forever (no timeout).
 *
 * So: open the HTTP port IMMEDIATELY with a booting placeholder, run the
 * DB-snapshot restore under a hard timeout with catch-all (persistence
 * must never block or kill the app), then swap in the real server.
 * Restore still completes before server.js opens the SQLite DB, so a
 * restored snapshot is never clobbered by a fresh empty database. */
const http = require('node:http');
const path = require('node:path');
const { restoreIfNeeded } = require('./persistence');

const PORT = parseInt(process.env.PORT || '3000', 10);
const RESTORE_TIMEOUT_MS = parseInt(process.env.RESTORE_TIMEOUT_MS || '15000', 10) || 15000;

const placeholder = http.createServer((req, res) => {
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ service: 'nirav-anime-server', status: 'booting' }));
});
placeholder.on('error', (e) => console.error('[boot] placeholder listen error:', e.message));
placeholder.listen(PORT, () => console.log(`[boot] port :${PORT} open, restoring database snapshot if needed…`));

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), ms); t.unref(); }),
  ]);
}

(async () => {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  try {
    const r = await withTimeout(
      Promise.resolve().then(() => restoreIfNeeded(dataDir)).catch((e) => {
        console.error('[persistence] restore failed, starting fresh:', e.message);
        return false;
      }),
      RESTORE_TIMEOUT_MS);
    if (r === 'timeout') console.error(`[persistence] restore timed out after ${RESTORE_TIMEOUT_MS}ms, starting fresh`);
  } catch (e) {
    console.error('[persistence] restore failed, starting fresh:', e.message);
  }
  // Swap placeholder → real server on the same port.
  await new Promise((resolve) => {
    if (!placeholder.listening) return resolve();
    placeholder.close(() => resolve());
    if (placeholder.closeAllConnections) placeholder.closeAllConnections();
    setTimeout(resolve, 2000).unref();
  });
  try {
    require('./server.js').start(PORT);
  } catch (e) {
    console.error('[boot] failed to start server:', e && e.stack || e);
    // Keep the process alive serving 503 rather than crash-looping
    // silently; Render health checks will surface the failure.
    if (!placeholder.listening) placeholder.listen(PORT);
  }
})();
