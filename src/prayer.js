'use strict';
/*
 * Prayer-time calculation (astronomical, no external API).
 * Standard solar-position algorithm (as used by PrayTimes/Adhan):
 * sun declination + equation of time -> hour angles for each prayer.
 * Methods: MWL, Egyptian, UmmAlQura, ISNA, Karachi, Dubai, Kuwait,
 * Qatar, Turkey (Diyanet), Tehran, Jafari.
 */

// fajrAngle, ishaAngle OR ishaMinutes (after maghrib), maghribAngle (0 = sunset)
const METHODS = {
  MWL:       { fajr: 18,   isha: 17,   maghrib: 0,   labelAr: 'رابطة العالم الإسلامي' },
  Egyptian:  { fajr: 19.5, isha: 17.5, maghrib: 0,   labelAr: 'الهيئة المصرية العامة للمساحة' },
  UmmAlQura: { fajr: 18.5, ishaMinutes: 90, maghrib: 0, labelAr: 'أم القرى — مكة المكرمة' },
  ISNA:      { fajr: 15,   isha: 15,   maghrib: 0,   labelAr: 'أمريكا الشمالية (ISNA)' },
  Karachi:   { fajr: 18,   isha: 18,   maghrib: 0,   labelAr: 'جامعة كراتشي' },
  Dubai:     { fajr: 18.2, isha: 18.2, maghrib: 0,   labelAr: 'دبي' },
  Kuwait:    { fajr: 18,   isha: 17.5, maghrib: 0,   labelAr: 'الكويت' },
  Qatar:     { fajr: 18,   ishaMinutes: 90, maghrib: 0, labelAr: 'قطر' },
  Turkey:    { fajr: 18,   isha: 17,   maghrib: 0,   labelAr: 'الشؤون الدينية التركية' },
  Tehran:    { fajr: 17.7, isha: 14,   maghrib: 4.5, labelAr: 'طهران' },
  Jafari:    { fajr: 16,   isha: 14,   maghrib: 4,   labelAr: 'الجعفري' },
};

const PRAYERS = [
  { key: 'fajr', nameAr: 'الفجر' },
  { key: 'dhuhr', nameAr: 'الظهر' },
  { key: 'asr', nameAr: 'العصر' },
  { key: 'maghrib', nameAr: 'المغرب' },
  { key: 'isha', nameAr: 'العشاء' },
];

const dtr = (d) => (d * Math.PI) / 180;
const rtd = (r) => (r * 180) / Math.PI;
const sin = (d) => Math.sin(dtr(d));
const cos = (d) => Math.cos(dtr(d));
const tan = (d) => Math.tan(dtr(d));
const asin = (x) => rtd(Math.asin(x));
const acos = (x) => rtd(Math.acos(x));
const atan = (x) => rtd(Math.atan(x));
const atan2 = (y, x) => rtd(Math.atan2(y, x));
const fixAngle = (a) => ((a % 360) + 360) % 360;
const fixHour = (h) => ((h % 24) + 24) % 24;

function julianDate(y, m, d) {
  if (m <= 2) { y -= 1; m += 12; }
  const A = Math.floor(y / 100);
  const B = 2 - A + Math.floor(A / 4);
  return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + d + B - 1524.5;
}

// Sun position: declination (deg) and equation of time (hours) at Julian day jd.
function sunPosition(jd) {
  const D = jd - 2451545.0;
  const g = fixAngle(357.529 + 0.98560028 * D);          // mean anomaly
  const q = fixAngle(280.459 + 0.98564736 * D);          // mean longitude
  const L = fixAngle(q + 1.915 * sin(g) + 0.020 * sin(2 * g)); // ecliptic longitude
  const e = 23.439 - 0.00000036 * D;                     // obliquity
  const RA = fixHour(atan2(cos(e) * sin(L), cos(L)) / 15);     // right ascension (hours)
  const decl = asin(sin(e) * sin(L));
  const eqt = q / 15 - RA;                               // equation of time (hours)
  return { decl, eqt };
}

/*
 * Prayer times for one local calendar date.
 * Returns minutes from local midnight (floats, may exceed [0,1440) slightly
 * at extreme latitudes) for fajr, sunrise, dhuhr, asr, maghrib, isha.
 * tzOffsetHours: local UTC offset for that date (e.g. Asia/Aden = +3).
 */
function prayerMinutes(y, m, d, lat, lng, tzOffsetHours, methodKey, asrFactor = 1) {
  const method = METHODS[methodKey] || METHODS.MWL;
  const jd = julianDate(y, m, d) - lng / (15 * 24);
  // midday (solar noon) in local time, hours
  const midDay = (t) => fixHour(12 - sunPosition(jd + t).eqt);
  // time (hours, local) when sun reaches `angle` below horizon; dir: -1 morning, +1 evening
  function sunAngleTime(angle, t, dir) {
    const { decl } = sunPosition(jd + t);
    const noon = midDay(t);
    const cosH = (-sin(angle) - sin(decl) * sin(lat)) / (cos(decl) * cos(lat));
    if (cosH < -1 || cosH > 1) return NaN; // sun never reaches angle (high latitude)
    const H = acos(cosH) / 15;
    return noon + dir * H;
  }
  function asrTime(t) {
    const { decl } = sunPosition(jd + t);
    const angle = -atan(1 / (asrFactor + tan(Math.abs(lat - decl))));
    return sunAngleTime(angle, t, 1);
  }

  // initial guesses (hours) then one refinement pass; sunPosition takes day fraction
  let times = { fajr: 5, sunrise: 6, dhuhr: 12, asr: 13, maghrib: 18, isha: 18 };
  for (let iter = 0; iter < 2; iter++) {
    const sunset = sunAngleTime(0.833, times.maghrib / 24, 1);
    times = {
      fajr: sunAngleTime(method.fajr, times.fajr / 24, -1),
      sunrise: sunAngleTime(0.833, times.sunrise / 24, -1),
      dhuhr: midDay(times.dhuhr / 24),
      asr: asrTime(times.asr / 24),
      maghrib: method.maghrib > 0 ? sunAngleTime(method.maghrib, times.maghrib / 24, 1) : sunset,
      isha: method.ishaMinutes != null ? sunset + method.ishaMinutes / 60
        : sunAngleTime(method.isha, times.isha / 24, 1),
      _sunset: sunset,
    };
  }
  // convert solar-frame hours -> local clock: + tz offset - lng/15
  const adj = tzOffsetHours - lng / 15;
  const out = {};
  for (const k of ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha']) out[k] = (times[k] + adj) * 60;

  // high-latitude fallback (angle-based portion of the night) if fajr/isha undefined
  const night = 1440 - ((times._sunset + adj) * 60 - out.sunrise);
  if (!isFinite(out.fajr)) out.fajr = out.sunrise - (method.fajr / 60) * night;
  if (!isFinite(out.isha)) out.isha = out.maghrib + ((method.isha || 17) / 60) * night;
  return out;
}

// UTC offset (hours, fractional ok) of an IANA timezone at an instant.
function tzOffsetHours(timeZone, instantMs) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const parts = Object.fromEntries(dtf.formatToParts(new Date(instantMs)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return (asUtc - Math.floor(instantMs / 1000) * 1000) / 3600000;
  } catch { return 3; } // Asia/Aden fallback
}

// Local calendar date {y,m,d} of an instant in a timezone.
function localDate(timeZone, instantMs) {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const parts = Object.fromEntries(dtf.formatToParts(new Date(instantMs)).map((p) => [p.type, p.value]));
    return { y: +parts.year, m: +parts.month, d: +parts.day };
  } catch {
    const t = new Date(instantMs + 3 * 3600000);
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
  }
}

// Absolute instant (ms) of `minutes` past local midnight on local date {y,m,d}.
function localInstantMs(date, minutes, timeZone) {
  const guessUtc = Date.UTC(date.y, date.m - 1, date.d) + minutes * 60000;
  const off = tzOffsetHours(timeZone, guessUtc);
  return guessUtc - off * 3600000;
}

module.exports = { METHODS, PRAYERS, prayerMinutes, tzOffsetHours, localDate, localInstantMs };
