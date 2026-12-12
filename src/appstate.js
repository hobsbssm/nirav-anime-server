'use strict';
/*
 * App state for the viewer app: prayer-time lock + maintenance mode.
 * Owner order (2026-12-12): at prayer time the viewer locks for
 * lockMinutes (default 10) with an advice message, with a reminder
 * reminderMinutesBefore (default 5) before closing. Times are either
 * automatic (astronomical calculation, src/prayer.js) or manual
 * (owner-set). Maintenance mode lets the owner close the app anytime.
 */
const prayer = require('./prayer');

const DEFAULT_PRAYER_LOCK = {
  enabled: true,
  mode: 'auto', // auto | manual
  manualTimes: [
    { name: 'fajr', time: '04:54' },
    { name: 'dhuhr', time: '11:54' },
    { name: 'asr', time: '15:10' },
    { name: 'maghrib', time: '17:35' },
    { name: 'isha', time: '19:05' },
  ],
  auto: {
    latitude: 12.7855, longitude: 45.0187, // Aden, Yemen
    timezone: 'Asia/Aden', calculationMethod: 'UmmAlQura', asrFactor: 1,
  },
  reminderMinutesBefore: 5,
  lockMinutes: 10,
  message: 'لا تدع شيئًا يلهيك عن الصلاة',
};
const DEFAULT_MAINTENANCE = {
  enabled: false,
  message: 'التطبيق في وضع الصيانة حاليًا، نعود إليكم قريبًا بإذن الله',
  until: null,
};

module.exports = function createAppState({ db, getSetting, audit, send, err, readJson, requirePerm }) {
  const setSetting = (key, value) => db.prepare(
    'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(key, value);
  const parse = (s, def) => { try { return s ? JSON.parse(s) : def; } catch { return def; } };

  function getPrayerLock() {
    const stored = parse(getSetting('prayer_lock', null), {});
    return {
      ...DEFAULT_PRAYER_LOCK, ...stored,
      auto: { ...DEFAULT_PRAYER_LOCK.auto, ...(stored.auto || {}) },
      manualTimes: Array.isArray(stored.manualTimes) && stored.manualTimes.length
        ? stored.manualTimes : DEFAULT_PRAYER_LOCK.manualTimes,
    };
  }
  function getMaintenance() {
    const stored = parse(getSetting('maintenance', null), null);
    if (stored) return { ...DEFAULT_MAINTENANCE, ...stored };
    // legacy fallback: old settings screen toggle
    return { ...DEFAULT_MAINTENANCE, enabled: getSetting('maintenance_mode', '0') === '1' };
  }
  // keep legacy maintenance_mode in sync both ways
  function syncLegacyMaintenance(value) {
    const m = getMaintenance();
    m.enabled = value === '1' || value === true;
    if (m.enabled) m.until = null; // legacy toggle has no expiry
    setSetting('maintenance', JSON.stringify(m));
  }

  function dayEntries(cfg, date) {
    const tz = cfg.auto.timezone || 'Asia/Aden';
    let minutes = {};
    if (cfg.mode === 'manual') {
      for (const t of cfg.manualTimes) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(t.time || '');
        if (m) minutes[t.name] = (+m[1]) * 60 + (+m[2]);
      }
    } else {
      const noonMs = prayer.localInstantMs(date, 720, tz);
      minutes = prayer.prayerMinutes(date.y, date.m, date.d,
        cfg.auto.latitude, cfg.auto.longitude,
        prayer.tzOffsetHours(tz, noonMs), cfg.auto.calculationMethod, cfg.auto.asrFactor || 1);
    }
    return prayer.PRAYERS
      .filter((p) => isFinite(minutes[p.key]))
      .map((p) => {
        const startMs = prayer.localInstantMs(date, minutes[p.key], tz);
        return {
          name: p.key, nameAr: p.nameAr,
          time: new Date(startMs).toISOString(),
          lockStart: new Date(startMs).toISOString(),
          lockEnd: new Date(startMs + cfg.lockMinutes * 60000).toISOString(),
          reminderAt: new Date(startMs - cfg.reminderMinutesBefore * 60000).toISOString(),
          _startMs: startMs, _endMs: startMs + cfg.lockMinutes * 60000,
        };
      })
      .sort((a, b) => a._startMs - b._startMs);
  }

  function computeAppState(nowMs = Date.now()) {
    const cfg = getPrayerLock();
    const maint = getMaintenance();
    const tz = cfg.auto.timezone || 'Asia/Aden';
    const today = prayer.localDate(tz, nowMs);
    const shift = (date, days) => {
      const t = new Date(Date.UTC(date.y, date.m - 1, date.d + days));
      return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
    };
    const all = [-1, 0, 1].flatMap((o) => dayEntries(cfg, shift(today, o)));
    const strip = ({ _startMs, _endMs, ...rest }) => rest;
    const current = all.find((e) => nowMs >= e._startMs && nowMs < e._endMs) || null;
    const next = all.find((e) => e._endMs > nowMs) || null;
    const maintActive = !!maint.enabled && (!maint.until || nowMs < Date.parse(maint.until));
    return {
      maintenance: { enabled: maintActive, message: maint.message, until: maint.until || null },
      prayerLock: {
        enabled: !!cfg.enabled,
        mode: cfg.mode,
        message: cfg.message,
        reminderMinutesBefore: cfg.reminderMinutesBefore,
        lockMinutes: cfg.lockMinutes,
        timezone: tz,
        currentlyLocked: !!cfg.enabled && !!current,
        currentPrayer: cfg.enabled && current ? strip(current) : null,
        nextPrayer: next ? strip(next) : null,
        todayTimes: dayEntries(cfg, today).map(strip),
      },
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  function validatePrayerLock(input, current) {
    const cfg = { ...current, auto: { ...current.auto } };
    if (input.enabled !== undefined) cfg.enabled = !!input.enabled;
    if (input.mode !== undefined) {
      if (!['auto', 'manual'].includes(input.mode)) return { error: 'mode must be auto|manual' };
      cfg.mode = input.mode;
    }
    if (input.reminderMinutesBefore !== undefined) {
      const v = Number(input.reminderMinutesBefore);
      if (!isFinite(v) || v < 0 || v > 60) return { error: 'reminderMinutesBefore 0..60' };
      cfg.reminderMinutesBefore = Math.round(v);
    }
    if (input.lockMinutes !== undefined) {
      const v = Number(input.lockMinutes);
      if (!isFinite(v) || v < 1 || v > 180) return { error: 'lockMinutes 1..180' };
      cfg.lockMinutes = Math.round(v);
    }
    if (input.message !== undefined) {
      if (typeof input.message !== 'string' || input.message.length > 500) return { error: 'message too long' };
      cfg.message = input.message;
    }
    if (input.manualTimes !== undefined) {
      if (!Array.isArray(input.manualTimes)) return { error: 'manualTimes[] required' };
      const names = prayer.PRAYERS.map((p) => p.key);
      const cleaned = [];
      for (const t of input.manualTimes) {
        if (!names.includes(t.name) || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(t.time || ''))
          return { error: `bad manual time ${JSON.stringify(t)} (name + HH:mm)` };
        cleaned.push({ name: t.name, time: t.time.padStart(5, '0') });
      }
      if (!cleaned.length) return { error: 'manualTimes empty' };
      cfg.manualTimes = cleaned;
    }
    if (input.auto !== undefined) {
      const a = input.auto || {};
      if (a.latitude !== undefined) {
        const v = Number(a.latitude);
        if (!isFinite(v) || v < -90 || v > 90) return { error: 'latitude -90..90' };
        cfg.auto.latitude = v;
      }
      if (a.longitude !== undefined) {
        const v = Number(a.longitude);
        if (!isFinite(v) || v < -180 || v > 180) return { error: 'longitude -180..180' };
        cfg.auto.longitude = v;
      }
      if (a.timezone !== undefined) {
        try { new Intl.DateTimeFormat('en', { timeZone: a.timezone }); }
        catch { return { error: 'bad timezone' }; }
        cfg.auto.timezone = a.timezone;
      }
      if (a.calculationMethod !== undefined) {
        if (!prayer.METHODS[a.calculationMethod]) return { error: 'unknown calculationMethod' };
        cfg.auto.calculationMethod = a.calculationMethod;
      }
      if (a.asrFactor !== undefined) {
        if (![1, 2].includes(Number(a.asrFactor))) return { error: 'asrFactor 1|2' };
        cfg.auto.asrFactor = Number(a.asrFactor);
      }
    }
    return { cfg };
  }

  function validateMaintenance(input, current) {
    const m = { ...current };
    if (input.enabled !== undefined) m.enabled = !!input.enabled;
    if (input.message !== undefined) {
      if (typeof input.message !== 'string' || input.message.length > 500) return { error: 'message too long' };
      m.message = input.message;
    }
    if (input.until !== undefined) {
      if (input.until !== null && isNaN(Date.parse(input.until))) return { error: 'until must be ISO date or null' };
      m.until = input.until ? new Date(input.until).toISOString() : null;
    }
    return { cfg: m };
  }

  async function handlePublic(req, res, p) {
    if (p === '/api/public/app-state' && req.method === 'GET') {
      send(res, 200, computeAppState());
      return true;
    }
    return false;
  }

  async function handleAdmin(req, res, p) {
    if (p === '/api/admin/app-state-settings' && req.method === 'GET') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      send(res, 200, {
        prayerLock: getPrayerLock(),
        maintenance: getMaintenance(),
        methods: Object.entries(prayer.METHODS).map(([key, v]) => ({ key, labelAr: v.labelAr })),
        preview: computeAppState(),
      });
      return true;
    }
    if (p === '/api/admin/app-state-settings' && req.method === 'PUT') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      const b = await readJson(req);
      if (b.prayerLock !== undefined) {
        const { cfg, error } = validatePrayerLock(b.prayerLock || {}, getPrayerLock());
        if (error) { err(res, 400, error); return true; }
        setSetting('prayer_lock', JSON.stringify(cfg));
      }
      if (b.maintenance !== undefined) {
        const { cfg, error } = validateMaintenance(b.maintenance || {}, getMaintenance());
        if (error) { err(res, 400, error); return true; }
        setSetting('maintenance', JSON.stringify(cfg));
        setSetting('maintenance_mode', cfg.enabled ? '1' : '0'); // legacy sync
      }
      audit(a, 'appstate.update', Object.keys(b).join(','), 'ok', req.socket.remoteAddress);
      send(res, 200, { ok: true, prayerLock: getPrayerLock(), maintenance: getMaintenance(),
        preview: computeAppState() });
      return true;
    }
    return false;
  }

  return { handlePublic, handleAdmin, computeAppState, getPrayerLock, getMaintenance, syncLegacyMaintenance };
};
