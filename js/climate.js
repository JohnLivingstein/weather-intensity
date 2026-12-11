// Weather Intensity — 30-year hourly climatology from the Open-Meteo archive
// (ERA5 reanalysis). For the location, it fetches each of the last 30 complete
// years around today's date, derives the same quantities the Anomaly Score
// compares (feels-like, 12-h precipitation, 3-h pressure change, …) and keeps
// only a compact table of mean / standard deviation / sample count for every
// (calendar day, hour of day) within ±14 days of the fetch date. The table is
// cached, so the archive is downloaded about once a month per place.

import { feelsLikeF, RARITY_VARS, RARITY_P } from './scoring.js';

const ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';
const HOURLY = 'temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m,wind_gusts_10m,precipitation,snowfall,cloud_cover,pressure_msl';

export const CLIMO = {
  years: 30,          // most recent complete years
  windowDays: 7,      // ± days around the date
  hourSpread: 1,      // ± hours around the hour of day
  coverDays: 14,      // the cached table covers today ± this many days
  minYears: 10,       // fewer usable years than this → no climatology
  partialRetryMs: 6 * 3600e3, // retry a partial download after 6 h
  version: 4, // 4: percentiles for rain and snow totals (Anomaly z from rarity)
};
// Order of the stored stats; also the Anomaly factor keys.
export const CLIMO_VARS = ['feelsLikeF', 'dewPointF', 'windMph', 'gustMph', 'precip12hIn', 'snow12hIn', 'skyPct', 'pressureChange3hMb'];

const DAY = 86400e3;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (t) => { const d = new Date(t); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const mmdd = (t) => { const d = new Date(t); return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };

/** Feb 29 uses Feb 28's statistics (the table is built on a non-leap calendar). */
export function climoDay(m, d) {
  return m === 2 && d === 29 ? { m: 2, d: 28 } : { m, d };
}

export function climoCacheKey(lat, lon) {
  return `wi-climo-v${CLIMO.version}:${lat.toFixed(1)},${lon.toFixed(1)}`;
}

/** Wraps a stored table with a lookup function. */
function wrap(table) {
  return {
    ...table,
    /** Stats for calendar date (month, day) and local hour: { key: {mean, std, n} } or null. */
    statsFor(month, day, h) {
      const { m, d } = climoDay(month, day);
      const row = table.days[`${pad(m)}-${pad(d)}`];
      if (!row) return null;
      const cell = row[h];
      const out = {};
      CLIMO_VARS.forEach((k, i) => {
        const [mean, std, n, q] = cell[i];
        out[k] = n ? { mean, std, n, ...(q ? { q } : {}) } : null;
      });
      return out;
    },
  };
}

/**
 * @param {{lat:number, lon:number, local:{y:number,m:number,d:number}, getJSON:Function, storage?:Storage, concurrency?:number}} o
 */
export async function loadClimatology({ lat, lon, local: localIn, getJSON, storage = null, concurrency = 3, onProgress = () => {} }) {
  const local = { ...localIn, ...climoDay(localIn.m, localIn.d) };
  const key = climoCacheKey(lat, lon);
  const today = `${pad(local.m)}-${pad(local.d)}`;
  // A complete cached table that covers today is used as is. A partial one
  // (some archive years failed) is retried after a few hours.
  let fallback = null;
  if (storage) {
    try {
      const cached = JSON.parse(storage.getItem(key) || 'null');
      if (cached && cached.version === CLIMO.version && cached.days && cached.days[today]) {
        if (!cached.partial || Date.now() - cached.builtAt < CLIMO.partialRetryMs) return wrap({ ...cached, fromCache: true });
        fallback = cached;
      }
    } catch { /* ignore a corrupt cache */ }
  }
  try {
    const table = await buildTable({ lat, lon, local, getJSON, concurrency, onProgress });
    if (fallback && table.yearsLoaded.length < fallback.yearsLoaded.length) return wrap({ ...fallback, fromCache: true });
    if (storage) {
      try { storage.setItem(key, JSON.stringify(table)); } catch { /* storage full: keep in memory only */ }
    }
    return wrap({ ...table, fromCache: false });
  } catch (e) {
    if (fallback) return wrap({ ...fallback, fromCache: true });
    throw e;
  }
}

async function withRetry(fn, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (/HTTP 4\d\d/.test(e.message) && !/HTTP 429/.test(e.message)) break; // a bad request will not improve
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i + Math.random() * 500));
    }
  }
  throw last;
}

async function buildTable({ lat, lon, local, getJSON, concurrency, onProgress }) {

  const lastYear = local.y - 1;
  const years = Array.from({ length: CLIMO.years }, (_, i) => lastYear - i);
  const reach = CLIMO.coverDays + CLIMO.windowDays + 1; // days either side to download

  // Download each year's window (limited concurrency to be polite to the archive).
  const perYear = new Array(years.length).fill(null);
  const failures = [];
  let next = 0;
  async function worker() {
    while (next < years.length) {
      const i = next++;
      const Y = years[i];
      const center = Date.UTC(Y, local.m - 1, local.d);
      const url = `${ARCHIVE}?` + new URLSearchParams({
        latitude: lat.toFixed(4), longitude: lon.toFixed(4),
        start_date: ymd(center - reach * DAY), end_date: ymd(center + reach * DAY),
        hourly: HOURLY, temperature_unit: 'fahrenheit', wind_speed_unit: 'mph',
        precipitation_unit: 'inch', timezone: 'auto',
      });
      try {
        perYear[i] = { year: Y, center, data: derive(await withRetry(() => getJSON(url))) };
        onProgress('climo-year');
      } catch (e) {
        failures.push(`${Y}: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const loaded = perYear.filter(Boolean);
  if (loaded.length < CLIMO.minYears) {
    throw new Error(`only ${loaded.length} of ${CLIMO.years} archive years loaded (${failures[0] || 'unknown error'})`);
  }

  // Build the table for every centre day within ±coverDays.
  const days = {};
  for (let c = -CLIMO.coverDays; c <= CLIMO.coverDays; c++) {
    const label = mmdd(Date.UTC(2001, local.m - 1, local.d) + c * DAY); // non-leap reference year
    const hours = [];
    for (let h = 0; h < 24; h++) {
      const acc = CLIMO_VARS.map((k) => ({ n: 0, sum: 0, sumSq: 0, ...(RARITY_VARS.includes(k) ? { xs: [] } : {}) }));
      for (const yr of loaded) {
        for (let dd = c - CLIMO.windowDays; dd <= c + CLIMO.windowDays; dd++) {
          const dayStart = yr.center + dd * DAY;
          for (let dh = -CLIMO.hourSpread; dh <= CLIMO.hourSpread; dh++) {
            const rec = yr.data.get(dayStart + (h + dh) * 3600e3);
            if (!rec) continue;
            for (let v = 0; v < CLIMO_VARS.length; v++) {
              const x = rec[v];
              if (x == null || !Number.isFinite(x)) continue;
              const a = acc[v];
              a.n++; a.sum += x; a.sumSq += x * x;
              if (a.xs) a.xs.push(x);
            }
          }
        }
      }
      hours.push(acc.map(({ n, sum, sumSq, xs }) => {
        if (n < 2) return [null, null, 0];
        const mean = sum / n;
        const variance = Math.max(0, (sumSq - n * mean * mean) / (n - 1));
        const cell = [round(mean), round(Math.sqrt(variance)), n];
        if (xs) cell.push(rarityTable(xs));
        return cell;
      }));
    }
    days[label] = hours;
  }

  return {
    version: CLIMO.version, lat, lon, builtAt: Date.now(),
    yearsLoaded: loaded.map((y) => y.year).sort(), yearsFailed: failures,
    partial: loaded.length < CLIMO.years,
    firstYear: Math.min(...loaded.map((y) => y.year)), lastYear: Math.max(...loaded.map((y) => y.year)),
    days,
  };
}

const round = (x) => Math.round(x * 1000) / 1000;

/** [share dry, value at each RARITY_P, most on record] for a lopsided total (scoring.js rarityZ). */
export function rarityTable(xs) {
  const v = [...xs].sort((a, b) => a - b);
  const at = (p) => { const r = p * (v.length - 1), lo = Math.floor(r), hi = Math.ceil(r); return v[lo] + (v[hi] - v[lo]) * (r - lo); };
  const dry = v.filter((x) => x <= 0.0005).length / v.length;
  return [Math.round(dry * 10000) / 10000, ...RARITY_P.map((p) => round(at(p))), round(v[v.length - 1])];
}

/**
 * Turn one archive response into Map(naive-local-time-ms → [values in CLIMO_VARS order]).
 * Times are the location's local clock, treated as UTC numbers so calendar
 * arithmetic needs no time-zone library.
 */
export function derive(json) {
  const h = json.hourly;
  if (!h || !Array.isArray(h.time)) throw new Error('archive response had no hourly data');
  const n = h.time.length;
  const t = h.time.map((s) => Date.parse(s + ':00Z'));
  const map = new Map();
  for (let i = 0; i < n; i++) {
    const T = h.temperature_2m[i], RH = h.relative_humidity_2m[i], W = h.wind_speed_10m[i];
    const fl = T == null ? null : feelsLikeF(T, RH, W);
    // 12-h totals for the window [t−6h, t+6h): hour-ending stamps t−5 … t+6
    let p12 = null, s12 = null;
    if (i - 5 >= 0 && i + 6 < n) {
      let ps = 0, ss = 0, ok = true;
      for (let k = i - 5; k <= i + 6; k++) {
        const pv = h.precipitation[k], sv = h.snowfall[k];
        if (pv == null || sv == null) { ok = false; break; }
        ps += pv; ss += sv;
      }
      if (ok) { p12 = ps; s12 = ss; }
    }
    const dp = i >= 3 && h.pressure_msl[i] != null && h.pressure_msl[i - 3] != null ? h.pressure_msl[i] - h.pressure_msl[i - 3] : null;
    map.set(t[i], [fl, h.dew_point_2m[i], W, h.wind_gusts_10m[i], p12, s12, h.cloud_cover[i], dp]);
  }
  return map;
}
