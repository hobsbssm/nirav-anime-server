'use strict';
/* Prayer-lock + maintenance tests: algorithm vs Aden reference, app-state flow. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const prayer = require('../src/prayer');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
const fmt = (m) => { m = Math.round(m); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };

// --- algorithm vs published Aden timetable, 2026-12-12 (Asia/Aden, +3) ---
// Umm al-Qura reference: Fajr 04:54 Sunrise 06:12 Dhuhr 11:54 Asr 15:10 Maghrib 17:35 Isha 19:05
{
  const t = prayer.prayerMinutes(2026, 12, 12, 12.7855, 45.0187, 3, 'UmmAlQura', 1);
  const ref = { fajr: '04:54', sunrise: '06:12', dhuhr: '11:54', asr: '15:10', maghrib: '17:35', isha: '19:05' };
  for (const k of Object.keys(ref))
    check(`Aden UmmAlQura ${k} = ${ref[k]}`, fmt(t[k]) === ref[k], fmt(t[k]));
  // MWL reference (Yemen convention): Fajr 04:56, Isha 18:47
  const m = prayer.prayerMinutes(2026, 12, 12, 12.7855, 45.0187, 3, 'MWL', 1);
  check('Aden MWL fajr = 04:56', fmt(m.fajr) === '04:56', fmt(m.fajr));
  check('Aden MWL isha = 18:47', fmt(m.isha) === '18:47', fmt(m.isha));
  // ordering + Hanafi asr later than standard
  check('times ordered', t.fajr < t.sunrise && t.sunrise < t.dhuhr && t.dhuhr < t.asr && t.asr < t.maghrib && t.maghrib < t.isha);
  const h = prayer.prayerMinutes(2026, 12, 12, 12.7855, 45.0187, 3, 'UmmAlQura', 2);
  check('Hanafi asr later', h.asr > t.asr + 30, fmt(h.asr));
  // every method produces finite ordered times for Aden
  for (const key of Object.keys(prayer.METHODS)) {
    const x = prayer.prayerMinutes(2026, 6, 21, 12.7855, 45.0187, 3, key, 1);
    check(`method ${key} finite+ordered`,
      [x.fajr, x.dhuhr, x.asr, x.maghrib, x.isha].every(isFinite) &&
      x.fajr < x.dhuhr && x.dhuhr < x.asr && x.asr < x.maghrib && x.maghrib < x.isha,
      JSON.stringify(Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fmt(v)]))));
  }
  check('tz offset Asia/Aden = +3', prayer.tzOffsetHours('Asia/Aden', Date.UTC(2026, 11, 12)) === 3);
}

// --- HTTP flow ---
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-prayer-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');
let base;
async function call(method, p, body, token) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
// current HH:mm in Asia/Aden, shifted by delta minutes
function adenTime(deltaMin) {
  const nowAden = new Date(Date.now() + 3 * 3600000 + deltaMin * 60000);
  return String(nowAden.getUTCHours()).padStart(2, '0') + ':' + String(nowAden.getUTCMinutes()).padStart(2, '0');
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  // public app-state with defaults (auto, Aden)
  let r = await call('GET', '/api/public/app-state');
  check('app-state public 200', r.status === 200, r.text);
  check('defaults: prayerLock enabled auto', r.json.prayerLock.enabled === true && r.json.prayerLock.mode === 'auto');
  check('defaults: reminder 5 / lock 10',
    r.json.prayerLock.reminderMinutesBefore === 5 && r.json.prayerLock.lockMinutes === 10);
  check('defaults: advice message', r.json.prayerLock.message.includes('يلهيك عن الصلاة'));
  check('todayTimes has 5 prayers', r.json.prayerLock.todayTimes.length === 5);
  check('nextPrayer present with lock window',
    !!r.json.prayerLock.nextPrayer &&
    Date.parse(r.json.prayerLock.nextPrayer.lockEnd) - Date.parse(r.json.prayerLock.nextPrayer.lockStart) === 10 * 60000 &&
    Date.parse(r.json.prayerLock.nextPrayer.lockStart) - Date.parse(r.json.prayerLock.nextPrayer.reminderAt) === 5 * 60000);
  check('maintenance off by default', r.json.maintenance.enabled === false);
  check('serverTime present', !!r.json.serverTime);

  await call('POST', '/api/admin/setup', { username: 'owner', email: 'owner@example.com', password: 'test-password-123' });
  r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('admin login', !!token, r.text);

  r = await call('GET', '/api/admin/app-state-settings');
  check('admin settings requires auth', r.status === 401, r.text);
  r = await call('GET', '/api/admin/app-state-settings', undefined, token);
  check('admin settings GET', r.status === 200 && r.json.methods.length === 11 && !!r.json.preview, r.text);

  // validation
  r = await call('PUT', '/api/admin/app-state-settings', { prayerLock: { mode: 'x' } }, token);
  check('bad mode rejected', r.status === 400, r.text);
  r = await call('PUT', '/api/admin/app-state-settings', { prayerLock: { manualTimes: [{ name: 'fajr', time: '25:99' }] } }, token);
  check('bad manual time rejected', r.status === 400, r.text);
  r = await call('PUT', '/api/admin/app-state-settings', { prayerLock: { auto: { latitude: 999 } } }, token);
  check('bad latitude rejected', r.status === 400, r.text);
  r = await call('PUT', '/api/admin/app-state-settings', { prayerLock: { auto: { calculationMethod: 'Nope' } } }, token);
  check('bad method rejected', r.status === 400, r.text);

  // manual mode: prayer 3 minutes from now -> reminder already due, not locked yet
  r = await call('PUT', '/api/admin/app-state-settings', {
    prayerLock: { mode: 'manual', manualTimes: [{ name: 'maghrib', time: adenTime(3) }] },
  }, token);
  check('manual mode saved', r.status === 200 && r.json.prayerLock.mode === 'manual', r.text);
  r = await call('GET', '/api/public/app-state');
  check('manual nextPrayer is maghrib soon',
    r.json.prayerLock.nextPrayer.name === 'maghrib' &&
    Date.parse(r.json.prayerLock.nextPrayer.time) - Date.now() < 4 * 60000, r.text);
  check('not locked before prayer', r.json.prayerLock.currentlyLocked === false);

  // manual mode: prayer 2 minutes ago -> currently locked (10-min window)
  await call('PUT', '/api/admin/app-state-settings', {
    prayerLock: { manualTimes: [{ name: 'maghrib', time: adenTime(-2) }] },
  }, token);
  r = await call('GET', '/api/public/app-state');
  check('locked during prayer window', r.json.prayerLock.currentlyLocked === true &&
    r.json.prayerLock.currentPrayer.name === 'maghrib', r.text);

  // disabling prayer lock clears currentlyLocked
  await call('PUT', '/api/admin/app-state-settings', { prayerLock: { enabled: false } }, token);
  r = await call('GET', '/api/public/app-state');
  check('disabled lock never locks', r.json.prayerLock.currentlyLocked === false && r.json.prayerLock.enabled === false);

  // maintenance on with message + until in future; legacy flag synced
  const until = new Date(Date.now() + 3600000).toISOString();
  r = await call('PUT', '/api/admin/app-state-settings', {
    maintenance: { enabled: true, message: 'صيانة مجدولة', until },
  }, token);
  check('maintenance saved', r.status === 200 && r.json.maintenance.enabled === true, r.text);
  r = await call('GET', '/api/public/app-state');
  check('maintenance active in app-state', r.json.maintenance.enabled === true &&
    r.json.maintenance.message === 'صيانة مجدولة' && r.json.maintenance.until === until, r.text);
  r = await call('GET', '/api/health');
  check('legacy health maintenance synced', r.json.maintenance === true, r.text);

  // maintenance until in the past -> auto-expired
  await call('PUT', '/api/admin/app-state-settings', {
    maintenance: { until: new Date(Date.now() - 60000).toISOString() },
  }, token);
  r = await call('GET', '/api/public/app-state');
  check('maintenance auto-expires after until', r.json.maintenance.enabled === false, r.text);

  // legacy settings toggle still drives maintenance
  await call('PUT', '/api/admin/settings', { maintenance_mode: '1' }, token);
  r = await call('GET', '/api/public/app-state');
  check('legacy maintenance_mode toggle works', r.json.maintenance.enabled === true, r.text);
  await call('PUT', '/api/admin/settings', { maintenance_mode: '0' }, token);

  // back to auto with a different method/city
  r = await call('PUT', '/api/admin/app-state-settings', {
    prayerLock: { enabled: true, mode: 'auto',
      auto: { latitude: 15.3694, longitude: 44.191, timezone: 'Asia/Aden', calculationMethod: 'MWL' },
      reminderMinutesBefore: 5, lockMinutes: 10 },
  }, token);
  check('auto Sanaa MWL saved', r.status === 200 && r.json.preview.prayerLock.todayTimes.length === 5, r.text);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
