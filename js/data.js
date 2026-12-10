// Weather Intensity — data layer.
// Fetches every free source in parallel and normalises it into plain, US-unit
// series. No scoring happens here (see report.js). Works in browsers and in
// Node 18+ (the live check passes its own fetch headers).

import { loadClimatology } from './climate.js';

export const FALLBACK_LOCATION = { lat: 43.6282, lon: -83.5572 };

const NWS = 'https://api.weather.gov';
const GEO_JSON = 'application/geo+json';
const HOUR = 3600e3;

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

export function makeGetJSON({ fetchImpl = globalThis.fetch, headers = {}, timeoutMs = 20000 } = {}) {
  return async function getJSON(url, accept) {
    const host = new URL(url).host;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        headers: { ...(accept ? { Accept: accept } : {}), ...headers },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`${host} answered HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`${host} timed out`);
      if (e instanceof TypeError) throw new Error(`${host} unreachable (offline?)`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
}

/* ------------------------------------------------------------------ */
/* Units                                                               */
/* ------------------------------------------------------------------ */

/** Convert an NWS quantity (value + WMO unit code) into the app's US units. */
export function convertUnit(value, unit, target) {
  if (value == null) return null;
  const u = String(unit || '').replace(/^(wmoUnit|nwsUnit|unit):/, '');
  switch (target) {
    case 'F':
      if (u === 'degC') return value * 1.8 + 32;
      if (u === 'K') return (value - 273.15) * 1.8 + 32;
      return value;
    case 'mph':
      if (u === 'km_h-1') return value / 1.609344;
      if (u === 'm_s-1') return value * 2.2369363;
      if (u === 'kt' || u === 'knot') return value * 1.1507794;
      return value;
    case 'in':
      if (u === 'mm') return value / 25.4;
      if (u === 'cm') return value / 2.54;
      if (u === 'm') return value * 39.370079;
      return value;
    case 'mi':
      if (u === 'm') return value / 1609.344;
      if (u === 'km') return value / 1.609344;
      if (u === 'ft') return value / 5280;
      return value;
    case 'mb':
      if (u === 'Pa') return value / 100;
      return value; // hPa == mb
    default:
      return value;
  }
}
const q = (obj, target) => (obj && obj.value != null ? convertUnit(obj.value, obj.unitCode, target) : null);

/* ------------------------------------------------------------------ */
/* NWS gridpoint ("raw forecast") parsing                              */
/* ------------------------------------------------------------------ */

export function parseIsoDuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s || '');
  if (!m) return HOUR;
  const [, d = 0, h = 0, min = 0, sec = 0] = m.map((x) => (x === undefined ? 0 : Number(x)));
  return ((d * 24 + h) * 60 + min) * 60e3 + sec * 1e3;
}

function parseValidTime(vt) {
  const [startStr, dur] = vt.split('/');
  const start = Date.parse(startStr);
  return { start, end: start + parseIsoDuration(dur) };
}

const GRID_FIELDS = {
  temperature: 'F', dewpoint: 'F', relativeHumidity: null, apparentTemperature: 'F',
  skyCover: null, windSpeed: 'mph', windGust: 'mph', probabilityOfPrecipitation: null,
  probabilityOfThunder: null, quantitativePrecipitation: 'in', iceAccumulation: 'in',
  snowfallAmount: 'in', visibility: 'mi',
};

export function parseGrid(json) {
  const p = json.properties || {};
  const layers = {};
  for (const [name, target] of Object.entries(GRID_FIELDS)) {
    const f = p[name];
    if (!f || !Array.isArray(f.values) || f.values.length === 0) continue;
    layers[name] = f.values.map((v) => {
      const { start, end } = parseValidTime(v.validTime);
      return { start, end, value: v.value == null ? null : target ? convertUnit(v.value, f.uom, target) : v.value };
    });
  }
  const weather = (p.weather?.values || []).map((v) => ({ ...parseValidTime(v.validTime), value: v.value || [] }));
  return { updateTime: Date.parse(p.updateTime || '') || null, layers, weather };
}

function periodAt(layer, t) {
  if (!layer) return null;
  for (const per of layer) if (t >= per.start && t < per.end) return per;
  return null;
}

/** Instantaneous grid value at time t (null if absent). */
export function gridValueAt(grid, name, t) {
  const per = periodAt(grid?.layers?.[name], t);
  return per ? per.value : null;
}

/** Amount per hour for accumulation layers (QPF, snow, ice) at time t. */
export function gridRateAt(grid, name, t) {
  const per = periodAt(grid?.layers?.[name], t);
  if (!per || per.value == null) return null;
  return per.value / ((per.end - per.start) / HOUR);
}

/** Prorated accumulation between t0 and t1; { amount, coverage } or null. */
export function gridAmountBetween(grid, name, t0, t1) {
  const layer = grid?.layers?.[name];
  if (!layer) return null;
  let amount = 0, covered = 0;
  for (const per of layer) {
    const a = Math.max(t0, per.start), b = Math.min(t1, per.end);
    if (b > a && per.value != null) {
      amount += (per.value * (b - a)) / (per.end - per.start);
      covered += b - a;
    }
  }
  if (covered === 0) return null;
  return { amount, coverage: covered / (t1 - t0) };
}

/* ------------------------------------------------------------------ */
/* Precipitation type words (NWS grid "weather", NWS observations, WMO) */
/* ------------------------------------------------------------------ */

export function precipTypeFromWord(word, modifier) {
  const w = String(word || '').toLowerCase();
  const mod = String(modifier || '').toLowerCase();
  if (!w) return null;
  if (w.includes('blowing') || w.includes('drifting') || mod === 'blowing' || mod === 'drifting') return null;
  if (w.includes('freezing_rain') || w.includes('freezing_drizzle') || w.includes('freezing_spray')) return 'freezingRain';
  if ((w === 'rain' || w === 'drizzle') && mod === 'freezing') return 'freezingRain';
  if (w.includes('sleet') || w.includes('ice_pellets')) return 'sleet';
  if (w.includes('snow') || w === 'flurries' || w.includes('ice_crystals')) return 'snow';
  if (w.includes('rain') || w.includes('drizzle') || w.includes('thunderstorm') || w.includes('hail') || w === 'unknown') return 'rain';
  return null;
}

/** Types and thunder flag from the NWS grid weather entry covering time t. */
export function gridWeatherAt(grid, t) {
  const per = periodAt(grid?.weather, t);
  const out = { types: [], thunder: false, coverage: null };
  if (!per) return out;
  for (const w of per.value) {
    if (!w || !w.weather) continue;
    if (String(w.weather).includes('thunderstorm')) out.thunder = true;
    const type = precipTypeFromWord(w.weather);
    if (type && !out.types.includes(type)) out.types.push(type);
  }
  return out;
}

/** WMO weather code (Open-Meteo) → precipitation type. */
export function precipTypeFromWmo(code) {
  if (code == null) return null;
  if (code === 56 || code === 57 || code === 66 || code === 67) return 'freezingRain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if ((code >= 51 && code <= 55) || (code >= 61 && code <= 65) || (code >= 80 && code <= 82) || code >= 95) return 'rain';
  return null;
}

/* ------------------------------------------------------------------ */
/* Station observations                                                */
/* ------------------------------------------------------------------ */

// Liquid rate (in/hr) implied when a station reports precipitation by intensity
// only. Rain: NWS intensity definitions (light ≤0.10, moderate 0.11–0.30,
// heavy >0.30 in/hr), using typical values. Snow/sleet: typical liquid rates.
const INTENSITY_RATE = {
  rain: { light: 0.03, moderate: 0.2, heavy: 0.4 },
  drizzle: { light: 0.005, moderate: 0.01, heavy: 0.02 },
  snow: { light: 0.02, moderate: 0.05, heavy: 0.1 },
};

function parseObservation(f) {
  const p = f.properties || {};
  const types = [];
  let thunder = false;
  let impliedRate = 0;
  for (const w of p.presentWeather || []) {
    const word = String(w.weather || '');
    if (word.includes('thunderstorm') || String(w.modifier || '').includes('thunderstorm')) thunder = true;
    const type = precipTypeFromWord(word, w.modifier);
    if (!type) continue;
    if (!types.includes(type)) types.push(type);
    const intensity = w.intensity === 'light' || w.intensity === 'heavy' ? w.intensity : 'moderate';
    const table = word.includes('drizzle') ? INTENSITY_RATE.drizzle : type === 'snow' || type === 'sleet' ? INTENSITY_RATE.snow : INTENSITY_RATE.rain;
    impliedRate = Math.max(impliedRate, table[intensity]);
  }
  // Sky cover from cloud layers (oktas → %), highest coverage wins.
  const OKTA = { SKC: 0, CLR: 0, FEW: 19, SCT: 44, BKN: 75, OVC: 100, VV: 100 };
  let sky = null;
  for (const c of p.cloudLayers || []) {
    const v = OKTA[c.amount];
    if (v != null) sky = Math.max(sky ?? 0, v);
  }
  return {
    time: Date.parse(p.timestamp),
    tempF: q(p.temperature, 'F'),
    dewPointF: q(p.dewpoint, 'F'),
    rh: p.relativeHumidity?.value ?? null,
    windMph: q(p.windSpeed, 'mph'),
    gustMph: q(p.windGust, 'mph'),
    visibilityMi: q(p.visibility, 'mi'),
    seaLevelPressureMb: q(p.seaLevelPressure, 'mb'),
    stationPressureMb: q(p.barometricPressure, 'mb'),
    precipLastHourIn: q(p.precipitationLastHour, 'in'),
    precipTypes: types,
    impliedRateIn: impliedRate,
    thunder,
    skyPct: sky,
    text: p.textDescription || '',
  };
}

/** Pressure change over ~3 h from a station's recent observations (mb, signed). */
export function pressureChange3h(obsList) {
  for (const field of ['seaLevelPressureMb', 'stationPressureMb']) {
    const latest = obsList.find((o) => o[field] != null);
    if (!latest) continue;
    const target = latest.time - 3 * HOUR;
    let best = null;
    for (const o of obsList) {
      if (o[field] == null) continue;
      const off = Math.abs(o.time - target);
      if (off <= 40 * 60e3 && (!best || off < Math.abs(best.time - target))) best = o;
    }
    if (best) {
      const hours = (latest.time - best.time) / HOUR;
      return { change: ((latest[field] - best[field]) * 3) / hours, hours };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Open-Meteo helpers                                                  */
/* ------------------------------------------------------------------ */

export function omSeries(json) {
  const h = json?.hourly;
  if (!h || !Array.isArray(h.time)) return null;
  const units = json.hourly_units || {};
  const times = h.time.map((s) => s * 1000);
  const index = new Map(times.map((t, i) => [t, i])); // hour stamp → position, for fast lookups
  const out = { times, index };
  for (const [k, arr] of Object.entries(h)) {
    if (k === 'time') continue;
    if (k === 'visibility') {
      const u = units.visibility === 'ft' ? 'ft' : 'm';
      out[k] = arr.map((v) => convertUnit(v, u, 'mi'));
    } else {
      out[k] = arr;
    }
  }
  return out;
}

/** Instantaneous Open-Meteo value at time t (nearest hourly stamp within 90 min). */
export function omValueAt(series, name, t) {
  if (!series || !series[name]) return null;
  if (series.index) {
    const i = series.index.get(Math.round(t / HOUR) * HOUR);
    if (i !== undefined) return series[name][i];
  }
  let best = -1, bestOff = Infinity;
  for (let i = 0; i < series.times.length; i++) {
    const off = Math.abs(series.times[i] - t);
    if (off < bestOff) { bestOff = off; best = i; }
  }
  return best >= 0 && bestOff <= 1.5 * HOUR ? series[name][best] : null;
}

/** Open-Meteo hourly sums are for the hour ending at the stamp: value for the hour that contains t. */
export function omHourEndingValue(series, name, t) {
  if (!series || !series[name]) return null;
  for (let i = 0; i < series.times.length; i++) {
    if (series.times[i] > t) return series[name][i];
  }
  return null;
}

export function omSumBetween(series, name, t0, t1) {
  if (!series || !series[name]) return null;
  let sum = 0, n = 0;
  if (series.index && t0 % HOUR === 0 && t1 % HOUR === 0) {
    // hour-aligned window: look up the stamps directly (hour-ending t0+1h … t1)
    for (let t = t0 + HOUR; t <= t1; t += HOUR) {
      const i = series.index.get(t);
      if (i !== undefined && series[name][i] != null) { sum += series[name][i]; n++; }
    }
    return n ? { amount: sum, coverage: n / ((t1 - t0) / HOUR) } : null;
  }
  for (let i = 0; i < series.times.length; i++) {
    const end = series.times[i], start = end - HOUR;
    if (start >= t0 && end <= t1 && series[name][i] != null) { sum += series[name][i]; n++; }
  }
  return n ? { amount: sum, coverage: n / ((t1 - t0) / HOUR) } : null;
}

/* ------------------------------------------------------------------ */
/* Time zone helpers                                                   */
/* ------------------------------------------------------------------ */

export function localParts(t, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +parts.year, m: +parts.month, d: +parts.day, h: +parts.hour % 24 };
}

/* ------------------------------------------------------------------ */
/* Load everything                                                     */
/* ------------------------------------------------------------------ */

const fix = (x) => Number(x).toFixed(4);

export function openMeteoForecastUrl(lat, lon, pastDays = 31) {
  return 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: fix(lat), longitude: fix(lon),
    hourly: 'temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m,wind_gusts_10m,precipitation,snowfall,visibility,cloud_cover,pressure_msl,weather_code',
    past_days: String(pastDays), forecast_days: '8', // history to rebuild + 7-day outlook (and their 6-h windows)
    temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch',
    timeformat: 'unixtime', timezone: 'auto',
  });
}

export function openMeteoAirQualityUrl(lat, lon, pastDays = 31) {
  return 'https://air-quality-api.open-meteo.com/v1/air-quality?' + new URLSearchParams({
    latitude: fix(lat), longitude: fix(lon),
    current: 'us_aqi,uv_index', hourly: 'us_aqi,uv_index',
    past_days: String(pastDays), forecast_days: '7', timeformat: 'unixtime', timezone: 'auto', // AQI/UV forecasts run out after ~4 days
  });
}

/**
 * The ensemble models used for the ± ranges. Each is many slightly different
 * runs of one forecast model; together they show how sure the forecast is.
 * ICON and GEM don't provide gusts (their runs estimate them, see report.js).
 */
export const ENSEMBLE_MODELS = [
  { key: 'gfs025', label: 'GFS', from: 'US' },
  { key: 'ecmwf_ifs025', label: 'ECMWF', from: 'Europe' },
  { key: 'icon_seamless', label: 'ICON', from: 'Germany' },
  { key: 'gem_global', label: 'GEM', from: 'Canada' },
  { key: 'ukmo_global_ensemble_20km', label: 'UKMO', from: 'UK' },
];

export function openMeteoEnsembleUrl(lat, lon, model = 'gfs025') {
  return 'https://ensemble-api.open-meteo.com/v1/ensemble?' + new URLSearchParams({
    latitude: fix(lat), longitude: fix(lon), models: model,
    hourly: 'temperature_2m,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,precipitation,snowfall,cloud_cover,pressure_msl',
    forecast_days: '8', temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch',
    timeformat: 'unixtime', timezone: 'auto',
  });
}

const ENS_VARS = { temperature_2m: 't', relative_humidity_2m: 'rh', wind_speed_10m: 'w', wind_gusts_10m: 'g', precipitation: 'p', snowfall: 's', cloud_cover: 'c', pressure_msl: 'pr' };
const ENS_CACHE_MS = 6 * 3600e3; // ensembles are rerun every 6–12 hours

/** Ensemble JSON → { times, members: [{ t:[], rh:[], w:[], g:[], p:[], s:[], c:[], pr:[] }] } (rounded, compact). */
export function parseEnsemble(json) {
  const h = json?.hourly;
  if (!h || !Array.isArray(h.time)) throw new Error('ensemble response had no hourly data');
  const members = [];
  for (const [name, short] of Object.entries(ENS_VARS)) {
    for (const [k, arr] of Object.entries(h)) {
      if (k !== name && !k.startsWith(`${name}_member`)) continue;
      const m = k === name ? 0 : Number(k.split('_member')[1]);
      (members[m] ||= {})[short] = arr.map((v) => (v == null ? null : Math.round(v * 100) / 100));
    }
  }
  return { times: h.time.map((s) => s * 1000), members: members.filter(Boolean) };
}

/**
 * Stored ensemble (one entry per model) → a flat list of members, each with
 * its model, an hour → position map, and a weight of 1 / (members in its
 * model) so every model counts equally.
 */
function prepareEnsemble(raw) {
  const models = [];
  const members = [];
  for (const m of raw.models || []) {
    const idx = new Map(m.times.map((t, i) => [t, i]));
    const n = m.members.length;
    models.push({ key: m.key, label: m.label, from: m.from, n });
    for (const mem of m.members) members.push({ ...mem, model: m.key, idx, weight: 1 / n });
  }
  return { fetchedAt: raw.fetchedAt, failed: raw.failed || [], models, members };
}

/**
 * Fetch all sources. Never throws for a single failed source: failures land in
 * snapshot.errors and the scoring uses whatever loaded.
 * @param {{lat:number, lon:number, getJSON?:Function, storage?:Storage, now?:number, onProgress?:Function}} o
 */
/**
 * @param {number} [o.pastDays] how many past days to fetch for history (Open-Meteo allows up to 92).
 * @param {{get(key):Promise, set(key, value):Promise}} [o.bigCache] async store for large data (the ensembles).
 *   The app asks for 92 when its saved history has gaps and 3 otherwise.
 */
export async function loadSnapshot({ lat, lon, getJSON = makeGetJSON(), storage = null, bigCache = null, now = Date.now(), onProgress = () => {}, pastDays = 31 }) {
  pastDays = Math.max(2, Math.min(92, Math.round(pastDays)));
  const errors = {};
  const snap = { lat, lon, fetchedAt: now, errors, place: null, grid: null, obs: null, obsList: [], station: null, alerts: null, om: null, aq: null, climo: null, ens: null };
  const pt = `${fix(lat)},${fix(lon)}`;

  const nwsPart = (async () => {
    let points;
    try {
      points = await getJSON(`${NWS}/points/${pt}`, GEO_JSON);
    } catch (e) {
      errors.nws = e.message;
      return;
    }
    const pp = points.properties || {};
    const rl = pp.relativeLocation?.properties;
    snap.place = { city: rl?.city || null, state: rl?.state || null, timeZone: pp.timeZone || null, office: pp.gridId, gridX: pp.gridX, gridY: pp.gridY };
    onProgress('nws-points');

    const gridP = getJSON(pp.forecastGridData, GEO_JSON)
      .then((g) => { snap.grid = parseGrid(g); onProgress('nws-grid'); })
      .catch((e) => { errors.grid = e.message; });

    const obsP = getJSON(`${pp.observationStations}?limit=6`, GEO_JSON)
      .then(async (st) => {
        const stations = (st.features || []).map((f) => ({ id: f.properties.stationIdentifier, name: f.properties.name }));
        const start = new Date(now - 4 * HOUR).toISOString().replace(/\.\d{3}Z$/, 'Z');
        for (const s of stations.slice(0, 3)) {
          try {
            const res = await getJSON(`${NWS}/stations/${s.id}/observations?start=${start}&limit=40`, GEO_JSON);
            const list = (res.features || []).map(parseObservation).filter((o) => Number.isFinite(o.time)).sort((a, b) => b.time - a.time);
            const fresh = list.find((o) => o.tempF != null && now - o.time <= 90 * 60e3);
            if (fresh) {
              snap.station = s;
              snap.obsList = list;
              snap.obs = fresh;
              onProgress('nws-obs');
              return;
            }
          } catch (e) {
            errors.obs = e.message;
          }
        }
        if (!snap.obs) errors.obs = errors.obs || 'no station reported in the last 90 minutes';
      })
      .catch((e) => { errors.obs = e.message; });

    await Promise.all([gridP, obsP]);
  })();

  const alertsPart = getJSON(`${NWS}/alerts/active?point=${pt}&status=actual`, GEO_JSON)
    .then((a) => {
      snap.alerts = (a.features || []).map((f) => {
        const p = f.properties || {};
        const prm = p.parameters || {};
        return {
          id: p.id, event: p.event, severity: p.severity, urgency: p.urgency, headline: p.headline,
          onset: p.onset, ends: p.ends, effective: p.effective, expires: p.expires, sender: p.senderName,
          damageThreat: (prm.tornadoDamageThreat || prm.flashFloodDamageThreat || prm.thunderstormDamageThreat || [])[0] || null,
        };
      });
      onProgress('nws-alerts');
    })
    .catch((e) => { errors.alerts = e.message; });

  const omPart = getJSON(openMeteoForecastUrl(lat, lon, pastDays))
    .then((j) => { snap.om = omSeries(j); snap.omTimeZone = j.timezone; onProgress('om-forecast'); })
    .catch((e) => { errors.om = e.message; });

  // Ensembles from several models (for the ± ranges). About 1.3 MB together,
  // so they're kept in the large cache (IndexedDB in the app) for 6 hours.
  const ensKey = `wi-ens-v2:${lat.toFixed(1)},${lon.toFixed(1)}`;
  const ensPart = (async () => {
    let cached = null;
    try { cached = bigCache ? await bigCache.get(ensKey) : null; } catch { /* ignore */ }
    if (cached && now - cached.fetchedAt < ENS_CACHE_MS) { snap.ens = prepareEnsemble(cached); return; }
    const results = await Promise.allSettled(ENSEMBLE_MODELS.map((m) =>
      getJSON(openMeteoEnsembleUrl(lat, lon, m.key)).then((j) => ({ ...m, ...parseEnsemble(j) }))));
    const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value)
      .filter((m) => m.members.some((mem) => mem.t?.some((v) => v != null)));
    const failed = results.map((r, i) => (r.status === 'rejected' ? `${ENSEMBLE_MODELS[i].label}: ${r.reason?.message}` : null)).filter(Boolean);
    if (!ok.length) {
      errors.ens = failed[0] || 'no ensemble model answered';
      if (cached) snap.ens = prepareEnsemble(cached); // older ranges beat none
      return;
    }
    const raw = { fetchedAt: now, failed, models: ok.map((m) => ({ key: m.key, label: m.label, from: m.from, times: m.times, members: m.members })) };
    snap.ens = prepareEnsemble(raw);
    try { if (bigCache) await bigCache.set(ensKey, raw); } catch { /* cache full: keep in memory */ }
    onProgress('om-ensemble');
  })();

  const aqPart = getJSON(openMeteoAirQualityUrl(lat, lon, pastDays))
    .then((j) => {
      snap.aq = { series: omSeries(j), current: j.current ? { aqi: j.current.us_aqi ?? null, uv: j.current.uv_index ?? null, time: j.current.time * 1000 } : null };
      onProgress('om-aq');
    })
    .catch((e) => { errors.aq = e.message; });

  // Climatology needs the location's local date, so wait for a time zone.
  const climoPart = Promise.allSettled([nwsPart, omPart]).then(async () => {
    const tz = snap.place?.timeZone || snap.omTimeZone || undefined;
    snap.timeZone = tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const local = localParts(now, snap.timeZone);
    try {
      snap.climo = await loadClimatology({ lat, lon, local, getJSON, storage, onProgress });
      onProgress('climatology');
    } catch (e) {
      errors.climo = e.message;
    }
  });

  await Promise.all([nwsPart, alertsPart, omPart, aqPart, climoPart, ensPart]);
  return snap;
}

/* ------------------------------------------------------------------ */
/* Looking up any past day                                             */
/* ------------------------------------------------------------------ */

const shiftDay = (day, n) => {
  const t = Date.parse(`${day}T12:00:00Z`) + n * 86400e3;
  return new Date(t).toISOString().slice(0, 10);
};

/**
 * Hourly weather for one past date (and the days either side, for the 12-h
 * windows) from the Open-Meteo archive (ERA5 reanalysis, 1940 → about 5 days
 * ago), plus past air quality where it exists (about 2022 on). Returns a
 * snapshot-shaped object the scoring code can use like a forecast.
 */
export async function loadArchiveDay({ lat, lon, day, getJSON = makeGetJSON() }) {
  const range = { start_date: shiftDay(day, -1), end_date: shiftDay(day, 1) };
  const common = { latitude: fix(lat), longitude: fix(lon), timeformat: 'unixtime', timezone: 'auto', ...range };
  const archUrl = 'https://archive-api.open-meteo.com/v1/archive?' + new URLSearchParams({
    ...common,
    hourly: 'temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m,wind_gusts_10m,precipitation,snowfall,cloud_cover,pressure_msl,weather_code',
    temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch',
  });
  const aqUrl = 'https://air-quality-api.open-meteo.com/v1/air-quality?' + new URLSearchParams({ ...common, hourly: 'us_aqi,uv_index' });
  const [arch, aq] = await Promise.allSettled([getJSON(archUrl), getJSON(aqUrl)]);
  if (arch.status !== 'fulfilled') throw new Error(arch.reason?.message || 'the weather archive did not answer');
  const om = omSeries(arch.value);
  const aqSeries = aq.status === 'fulfilled' ? omSeries(aq.value) : null;
  const hasAq = !!aqSeries?.us_aqi?.some((v) => v != null);
  return {
    lat, lon, om, aq: hasAq ? { series: aqSeries, current: null } : null, grid: null, obs: null, obsList: [],
    alerts: [], ens: null, timeZone: arch.value.timezone, fetchedAt: Date.parse(`${day}T12:00:00Z`),
    errors: hasAq ? {} : { aq: 'no air-quality record for that date (records start around 2022)' },
  };
}
