'use strict';
/* Entry point: restore DB snapshot (when backup env is set and the local
 * DB is gone after a redeploy), then start the server. */
const path = require('node:path');
const { restoreIfNeeded } = require('./persistence');

(async () => {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  try { await restoreIfNeeded(dataDir); }
  catch (e) { console.error('[persistence] restore failed, starting fresh:', e.message); }
  require('./server.js');
})();
