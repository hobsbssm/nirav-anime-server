'use strict';
/*
 * NIRAV Anime — FCM instant push (zero dependencies).
 *
 * Sends broadcast notifications through FCM HTTP v1 so they arrive
 * instantly (sound + vibration) even when the viewer app is closed.
 * Polling remains the fallback: if no credentials are configured this
 * module is inert and broadcasts still deliver via
 * GET /api/public/notifications.
 *
 * Credentials (never in source, never logged):
 *   FCM_SERVICE_ACCOUNT_JSON  — full service-account JSON in env, or
 *   FCM_SERVICE_ACCOUNT_PATH  — path to the JSON file
 *                               (default /etc/secrets/nirav-firebase-adminsdk.json,
 *                                the Render Secret File mount).
 * Test hooks: FCM_TOKEN_URL / FCM_API_BASE override the Google endpoints.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');

const DEFAULT_SECRET_PATH = '/etc/secrets/nirav-firebase-adminsdk.json';
const CHANNEL_ID = 'broadcasts_v2'; // must match viewer Notify.CH_BROADCASTS_V2

function loadCredentials(env) {
  try {
    if (env.FCM_SERVICE_ACCOUNT_JSON) {
      const c = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON);
      if (c.client_email && c.private_key && c.project_id) return c;
      console.error('[fcm] FCM_SERVICE_ACCOUNT_JSON missing client_email/private_key/project_id');
      return null;
    }
    const p = env.FCM_SERVICE_ACCOUNT_PATH || DEFAULT_SECRET_PATH;
    if (fs.existsSync(p)) {
      const c = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (c.client_email && c.private_key && c.project_id) return c;
      console.error('[fcm] service account file missing client_email/private_key/project_id:', p);
      return null;
    }
  } catch (e) {
    console.error('[fcm] failed to load service account:', e.message);
  }
  return null;
}

function createFcm({ db, env = process.env, fetchImpl = fetch, logger = console } = {}) {
  let creds = loadCredentials(env);
  let accessToken = null;
  let accessTokenExpMs = 0;

  function configured() {
    if (!creds) creds = loadCredentials(env); // secret file may appear after boot
    return !!creds;
  }

  async function getAccessToken() {
    if (accessToken && Date.now() < accessTokenExpMs - 60_000) return accessToken;
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    })).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const signature = signer.sign(creds.private_key).toString('base64url');
    const assertion = `${header}.${claims}.${signature}`;

    const tokenUrl = env.FCM_TOKEN_URL || 'https://oauth2.googleapis.com/token';
    const r = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) {
      throw new Error(`FCM token exchange failed: HTTP ${r.status}`);
    }
    accessToken = data.access_token;
    accessTokenExpMs = Date.now() + (data.expires_in || 3600) * 1000;
    return accessToken;
  }

  function messageFor(token, row) {
    const data = {
      type: 'broadcast',
      tab: 'notifications',
      broadcastId: String(row.id),
    };
    if (row.anime_id) data.serverAnimeId = String(row.anime_id);
    if (row.episode_id) data.serverEpisodeId = String(row.episode_id);
    if (row.image_url) data.imageUrl = row.image_url;
    const notification = { title: row.title, body: row.body || '' };
    if (row.image_url) notification.image = row.image_url;
    return {
      message: {
        token,
        notification,
        data,
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: CHANNEL_ID,
            sound: 'default',
            notification_priority: 'PRIORITY_HIGH',
            visibility: 'PUBLIC',
            ...(row.image_url ? { image: row.image_url } : {}),
          },
        },
      },
    };
  }

  /**
   * Push one broadcast row to every registered device.
   * Fire-and-forget from the broadcast route: never throws.
   * Audience 'followers' is skipped: follows are account-based and
   * devices are guest-registered, so pushing to all devices would leak
   * followers-only content — polling still delivers it to followers.
   */
  let lastPushResult = null;
  function record(row, result, devices) {
    lastPushResult = { at: new Date().toISOString(), broadcastId: row.id,
      devices: devices == null ? null : devices, sent: result.sent,
      pruned: result.pruned, failed: result.failed, skipped: result.skipped };
    return result;
  }

  async function sendBroadcast(row) {
    const result = { configured: configured(), sent: 0, pruned: 0, failed: 0, skipped: null };
    if (!result.configured) {
      result.skipped = 'no-credentials';
      logger.log(`[fcm] broadcast ${row.id}: push skipped (no service account configured), polling fallback active`);
      return record(row, result, 0);
    }
    if (row.audience && row.audience !== 'all') {
      result.skipped = 'followers-audience';
      logger.log(`[fcm] broadcast ${row.id}: push skipped (followers audience, polling delivers)`);
      return record(row, result, 0);
    }
    const devices = db.prepare('SELECT device_id, fcm_token FROM devices WHERE fcm_token IS NOT NULL AND fcm_token != \'\'').all();
    if (!devices.length) {
      result.skipped = 'no-devices';
      logger.log(`[fcm] broadcast ${row.id}: no registered devices yet`);
      return record(row, result, 0);
    }
    let token;
    try {
      token = await getAccessToken();
    } catch (e) {
      result.failed = devices.length;
      logger.error(`[fcm] broadcast ${row.id}: ${e.message}`);
      return record(row, result, devices.length);
    }
    const apiBase = (env.FCM_API_BASE || 'https://fcm.googleapis.com').replace(/\/$/, '');
    const url = `${apiBase}/v1/projects/${creds.project_id}/messages:send`;
    const prune = db.prepare('DELETE FROM devices WHERE fcm_token=?');

    // Bounded concurrency so a large device list cannot stall the server.
    const queue = [...devices];
    async function worker() {
      while (queue.length) {
        const d = queue.shift();
        try {
          const r = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify(messageFor(d.fcm_token, row)),
          });
          if (r.ok) { result.sent++; continue; }
          const data = await r.json().catch(() => ({}));
          const details = (data.error && data.error.details) || [];
          const fcmCode = (details.find((x) => x && x.errorCode) || {}).errorCode || '';
          if (r.status === 404 || fcmCode === 'UNREGISTERED' || fcmCode === 'SENDER_ID_MISMATCH') {
            prune.run(d.fcm_token);
            result.pruned++;
          } else {
            result.failed++;
            logger.error(`[fcm] broadcast ${row.id}: send failed HTTP ${r.status} ${fcmCode}`.trim());
          }
        } catch (e) {
          result.failed++;
          logger.error(`[fcm] broadcast ${row.id}: send error ${e.message}`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(10, devices.length) }, worker));
    logger.log(`[fcm] broadcast ${row.id}: sent=${result.sent} pruned=${result.pruned} failed=${result.failed}`);
    return record(row, result, devices.length);
  }

  /**
   * Push one message to a single registered device (support replies).
   * Never throws; returns {configured, sent, pruned, failed, skipped}.
   * data carries the deep link (e.g. deepLink:'support', threadId).
   */
  async function sendToDevice(deviceId, { title, body, data = {} } = {}) {
    const result = { configured: configured(), sent: 0, pruned: 0, failed: 0, skipped: null };
    if (!result.configured) { result.skipped = 'no-credentials'; return result; }
    const device = db.prepare('SELECT device_id, fcm_token FROM devices WHERE device_id=?').get(deviceId);
    if (!device || !device.fcm_token) { result.skipped = 'no-device'; return result; }
    let token;
    try { token = await getAccessToken(); }
    catch (e) { result.failed = 1; logger.error(`[fcm] support push: ${e.message}`); return result; }
    const apiBase = (env.FCM_API_BASE || 'https://fcm.googleapis.com').replace(/\/$/, '');
    const url = `${apiBase}/v1/projects/${creds.project_id}/messages:send`;
    const payload = { message: {
      token: device.fcm_token,
      notification: { title: title || '', body: body || '' },
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
      android: { priority: 'HIGH', notification: {
        channel_id: CHANNEL_ID, sound: 'default',
        notification_priority: 'PRIORITY_HIGH', visibility: 'PUBLIC' } },
    } };
    try {
      const r = await fetchImpl(url, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload) });
      if (r.ok) { result.sent = 1; return result; }
      const respData = await r.json().catch(() => ({}));
      const details = (respData.error && respData.error.details) || [];
      const fcmCode = (details.find((x) => x && x.errorCode) || {}).errorCode || '';
      if (r.status === 404 || fcmCode === 'UNREGISTERED' || fcmCode === 'SENDER_ID_MISMATCH') {
        db.prepare('DELETE FROM devices WHERE fcm_token=?').run(device.fcm_token);
        result.pruned = 1;
      } else {
        result.failed = 1;
        logger.error(`[fcm] support push failed HTTP ${r.status} ${fcmCode}`.trim());
      }
    } catch (e) { result.failed = 1; logger.error(`[fcm] support push error ${e.message}`); }
    return result;
  }

  return { configured, sendBroadcast, sendToDevice, lastPush: () => lastPushResult, CHANNEL_ID };
}

module.exports = { createFcm, DEFAULT_SECRET_PATH, CHANNEL_ID };
