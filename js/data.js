// Weather Intensity — data layer.
// Fetches every free source in parallel and normalises it into plain, US-unit
// series. No scoring happens here (see report.js). Works in browsers and in
// Node 18+ (the live check passes its own fetch headers).

import { loadClimatology } from './climate.js';
import { stormReportKind, STORM_REPORTS, PRECIP_TYPES } from './scoring.js';
import { loadDailyAqi, makeFetchRange, hourlyLayerUrl, parseHourlyLayer, STATE_FIPS } from './airnow.js';
import { loadRoadStations, loadMiDrive } from './roads.js';

export const FALLBACK_LOCATION = { lat: 43.6282, lon: -83.5572 };

const NWS = 'https://api.weather.gov';
const GEO_JSON = 'application/geo+json';
const HOUR = 3600e3;

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

export function makeGetJSON({ fetchImpl = globalThis.fetch, headers = {}, timeoutMs = 20000 } = {}) {
  const getJSON = (url, accept) => fetchAs(url, accept, 'json');
  getJSON.text = (url) => fetchAs(url, null, 'text'); // for CSV downloads
  return getJSON;
  async function fetchAs(url, accept, kind) {
    const host = new URL(url).host;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        headers: { ...(accept ? { Accept: accept } : {}), ...headers },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`${host} answered HTTP ${res.status}`);
      return kind === 'text' ? await res.text() : await res.json();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`${host} timed out`);
      if (e instanceof TypeError) throw new Error(`${host} unreachable (offline?)`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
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
  if (w.includes('rain') || w.includes('drizzle') || w.includes('thunderstorm') || w.includes('hail')) return 'rain';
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

/**
 * Several kinds of precipitation reported in one hour (e.g. "-SN UP"): keep
 * the single most dangerous one, rate × its type multiplier, so one kind's
 * rate is never scored with another kind's multiplier. Reports of unknown
 * type ("UP") only count when nothing else was reported; their type is then
 * guessed from the temperature.
 */
export function dominantPrecip(candidates) {
  const typed = candidates.filter((c) => c.type);
  let best = null;
  for (const c of typed.length ? typed : candidates) {
    const v = c.rate * (c.type ? PRECIP_TYPES[c.type].multiplier : 1);
    if (!best || v > best.v) best = { ...c, v };
  }
  return { types: best?.type ? [best.type] : [], impliedRateIn: best ? best.rate : 0 };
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

const INTENSITY_ORDER = { light: 1, moderate: 2, heavy: 3 };

/**
 * The strongest intensity of precipitation falling in METAR present-weather
 * codes ('light' | 'moderate' | 'heavy'), or null when nothing is falling
 * (vicinity, blowing and drifting don't count).
 */
export function precipIntensity(codes) {
  let best = null;
  for (let tok of String(codes || '').trim().split(/\s+/)) {
    if (!tok) continue;
    const intensity = tok[0] === '+' ? 'heavy' : tok[0] === '-' ? 'light' : 'moderate';
    tok = tok.replace(/^[+-]/, '');
    if (tok.startsWith('VC') || /^(BL|DR)/.test(tok) || !/(RA|DZ|SN|SG|IC|PL|GS|GR|UP)/.test(tok)) continue;
    if (!best || INTENSITY_ORDER[intensity] > INTENSITY_ORDER[best]) best = intensity;
  }
  return best;
}

/** "2.00", "Up to 1.75", "0.88" → inches; null when absent or unreadable. */
export function parseHailSize(v) {
  const m = String(v ?? '').match(/(\d*\.?\d+)/);
  const x = m ? Number(m[1]) : NaN;
  return Number.isFinite(x) && x > 0 ? x : null;
}

/** Hail size from a METAR's remarks ("RMK … GR 1 3/4"), in inches; null when not given. */
export function hailSizeFromMetar(raw) {
  const rmk = String(raw || '').split(/\sRMK\s/)[1];
  if (!rmk) return null;
  const m = rmk.match(/(?:^|\s)GR\s+(?:(\d+)\s+(\d)\/(\d)|(\d)\/(\d)|(\d+))(?=\s|$)/);
  if (!m) return null;
  if (m[1]) return Number(m[1]) + Number(m[2]) / Number(m[3]);
  if (m[4]) return Number(m[4]) / Number(m[5]);
  return Number(m[6]);
}

export function parseObservation(f) {
  const p = f.properties || {};
  let thunder = false;
  const cands = [];
  let hail = null; // 'hail' | 'small' when the station reports it
  let intensityMax = null; // strongest precipitation intensity reported (caps how much water counts as snow)
  for (const w of p.presentWeather || []) {
    const word = String(w.weather || '');
    const rawWx = String(w.rawString || '');
    if (word === 'hail' || /GR/.test(rawWx)) hail = 'hail';
    else if ((word === 'small_hail' || /GS/.test(rawWx)) && !hail) hail = 'small';
    if (word.includes('thunderstorm') || String(w.modifier || '').includes('thunderstorm')) thunder = true;
    // "unknown" precipitation (automated stations that can't tell the type) is light and typeless
    if (word === 'unknown') { cands.push({ type: null, rate: INTENSITY_RATE.snow.light }); continue; }
    const intensity = w.intensity === 'light' || w.intensity === 'heavy' ? w.intensity : 'moderate';
    // Small hail / snow pellets: snow pellets near freezing, small hail in a warm storm. Typeless,
    // so the temperature decides, and it only sets the type when nothing else is reported.
    if (word === 'small_hail') {
      if (!intensityMax || INTENSITY_ORDER[intensity] > INTENSITY_ORDER[intensityMax]) intensityMax = intensity;
      cands.push({ type: null, rate: INTENSITY_RATE.snow[intensity] });
      continue;
    }
    const type = precipTypeFromWord(word, w.modifier);
    if (!type) continue;
    if (!intensityMax || INTENSITY_ORDER[intensity] > INTENSITY_ORDER[intensityMax]) intensityMax = intensity;
    const table = word.includes('drizzle') ? INTENSITY_RATE.drizzle : type === 'snow' || type === 'sleet' ? INTENSITY_RATE.snow : INTENSITY_RATE.rain;
    cands.push({ type, rate: table[intensity] });
  }
  const { types, impliedRateIn: impliedRate } = dominantPrecip(cands);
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
    precipIntensity: intensityMax,
    thunder,
    hail,
    hailSizeIn: hailSizeFromMetar(p.rawMessage),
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
 * km: the grid spacing of the data Open-Meteo serves for North America (its
 * ensemble documentation). Finer grids resolve storms, lake effect and
 * terrain better, so they count more (see modelWeight).
 */
export const ENSEMBLE_MODELS = [
  { key: 'gfs025', label: 'GFS', from: 'US', km: 25 },
  { key: 'ecmwf_ifs025', label: 'ECMWF', from: 'Europe', km: 25 },
  { key: 'icon_seamless', label: 'ICON', from: 'Germany', km: 13 },
  { key: 'gem_global', label: 'GEM', from: 'Canada', km: 25 },
  { key: 'ukmo_global_ensemble_20km', label: 'UKMO', from: 'UK', km: 20 },
];

/** Grid spacing a model counts 1 at. */
export const REFERENCE_KM = 25;

/**
 * How much one model counts in the ± ranges: 25 km ÷ its grid spacing, so a
 * grid twice as fine counts twice as much (ICON at 13 km counts 1.92, UKMO at
 * 20 km 1.25, the 25 km models 1). Linear, like the scores.
 */
export function modelWeight(km) {
  return Number.isFinite(km) && km > 0 ? REFERENCE_KM / km : 1;
}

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
 * its model, an hour → position map, and a weight of (its model's weight) ÷
 * (members in its model): a model's runs share its weight, so ECMWF's 51 runs
 * don't outvote UKMO's 18, and finer-grid models count more.
 */
export function prepareEnsemble(raw) {
  const models = [];
  const members = [];
  for (const m of raw.models || []) {
    const idx = new Map(m.times.map((t, i) => [t, i]));
    const n = m.members.length;
    const km = m.km ?? ENSEMBLE_MODELS.find((d) => d.key === m.key)?.km ?? REFERENCE_KM; // older caches have no km
    const weight = modelWeight(km);
    models.push({ key: m.key, label: m.label, from: m.from, n, km, weight });
    for (const mem of m.members) members.push({ ...mem, model: m.key, idx, weight: weight / n });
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
/* ------------------------------------------------------------------ */
/* Measured air quality (EPA AirNow)                                   */
/* ------------------------------------------------------------------ */
const airnowKey = (lat, lon) => `wi-airnow-v1:${lat.toFixed(2)},${lon.toFixed(2)}`;

/** The states (two-digit AirNow codes) whose monitors can be near: the location's own and those of monitors near it now. */
export function airnowPrefixes(state, nearby = []) {
  return [...new Set([STATE_FIPS[state], ...nearby].filter(Boolean))];
}

/**
 * Each day's measured AQI (AirNow daily file, nearest monitors), cached per
 * place: a day more than 3 days old never changes; newer ones are read again
 * after 6 hours. → Map(day → result | null when no monitor reported nearby).
 */
export async function loadMeasuredDays({ lat, lon, days, prefixes, storage = null, now = Date.now(), fetchRange = makeFetchRange(), concurrency = 6 }) {
  const out = new Map();
  if (!prefixes.length || !days.length) return out;
  const key = airnowKey(lat, lon);
  let cache = {};
  try { cache = JSON.parse(storage?.getItem(key) || '{}'); } catch { cache = {}; }
  const todo = [];
  for (const d of days) {
    const e = cache[d];
    if (e && (e.final || now - e.at < 6 * HOUR)) out.set(d, e.r ?? null); else todo.push(d);
  }
  const errors = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
    while (next < todo.length) {
      const d = todo[next++];
      try {
        const r = await loadDailyAqi({ lat, lon, day: d, prefixes, fetchRange });
        const final = now - Date.parse(`${d}T12:00:00Z`) > 3 * 86400e3;
        cache[d] = { r: r ?? null, at: now, ...(final ? { final: true } : {}) };
        out.set(d, r ?? null);
      } catch (e) { errors.push(e.message); }
    }
  }));
  try { storage?.setItem(key, JSON.stringify(cache)); } catch { /* storage full: keep in memory */ }
  if (errors.length && !out.size) throw new Error(errors[0]);
  return out;
}

export async function loadSnapshot({ lat, lon, getJSON = makeGetJSON(), storage = null, bigCache = null, now = Date.now(), onProgress = () => {}, pastDays = 31, fetchRange = makeFetchRange() }) {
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
        snap.stationList = stations;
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
          tornadoDamageThreat: (prm.tornadoDamageThreat || [])[0] || null,
          tornadoDetection: (prm.tornadoDetection || [])[0] || null,
          maxHailSizeIn: parseHailSize((prm.maxHailSize || [])[0]),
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

  // Past station measurements and alerts for the days history rebuilds.
  const pastPart = nwsPart.then(async () => {
    const stationId = snap.station?.id || snap.stationList?.[0]?.id;
    const startMs = Math.floor(now / HOUR) * HOUR - (pastDays + 1) * 24 * HOUR;
    const day = (t) => new Date(t).toISOString().slice(0, 10);
    const [obs, alerts, reports] = await Promise.allSettled([
      stationId ? loadPastObs({ stationId, startMs, endMs: now, getJSON }) : Promise.resolve(null),
      loadPastAlerts({ lat, lon, startDay: day(startMs), endDay: day(now + 24 * HOUR), getJSON }),
      loadStormReports({ lat, lon, state: snap.place?.state, startMs: startMs - 12 * HOUR, endMs: now + HOUR, getJSON }),
    ]);
    snap.stormReports = reports.status === 'fulfilled' ? reports.value : null;
    if (reports.status === 'rejected') errors.stormReports = reports.reason?.message;
    snap.pastObs = obs.status === 'fulfilled' ? obs.value : null;
    snap.pastObsStation = stationId;
    snap.pastAlerts = alerts.status === 'fulfilled' ? alerts.value : null;
    if (obs.status === 'rejected') errors.pastObs = obs.reason?.message;
    if (alerts.status === 'rejected') errors.pastAlerts = alerts.reason?.message;
  });

  // Measured air quality: the nearest monitors' hourly readings (last ~26 h)
  // and, for the days history rebuilds, each day's official daily AQI.
  const layerPart = getJSON(hourlyLayerUrl(lat, lon))
    .then((j) => {
      if (j?.error) throw new Error(j.error.message || 'AirNow layer error');
      const { hours, prefixes } = parseHourlyLayer(j, lat, lon);
      snap.aqHourly = hours;
      snap.aqPrefixes = prefixes;
      onProgress('airnow-hourly');
    })
    .catch((e) => { errors.airnow = e.message; });
  const dailyAqPart = Promise.allSettled([nwsPart, omPart, layerPart]).then(async () => {
    const tz = snap.place?.timeZone || snap.omTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const prefixes = airnowPrefixes(snap.place?.state, snap.aqPrefixes);
    snap.aqPrefixes = prefixes;
    const days = [];
    for (let k = pastDays + 1; k >= 1; k--) days.push(localDay(now - k * 24 * HOUR, tz));
    try {
      snap.aqDaily = await loadMeasuredDays({ lat, lon, days: [...new Set(days)], prefixes, storage, now, fetchRange });
      onProgress('airnow-daily');
    } catch (e) {
      errors.airnow = errors.airnow ? `${errors.airnow}; ${e.message}` : e.message;
    }
  });

  // Road conditions near you (score now only): the state's road weather stations, and in
  // Michigan MDOT's incidents and snowplows (copied to this repository's data branch).
  const roadsPart = nwsPart.then(async () => {
    const state = snap.place?.state;
    if (!state) return;
    const [stations, midrive] = await Promise.allSettled([
      loadRoadStations({ lat, lon, state, getJSON, now }),
      state === 'MI' ? loadMiDrive({ lat, lon, getJSON, now }) : Promise.resolve(null),
    ]);
    if (stations.status === 'rejected') errors.rwis = stations.reason?.message;
    if (midrive.status === 'rejected') errors.midrive = midrive.reason?.message;
    const md = midrive.status === 'fulfilled' ? midrive.value : null;
    const st = stations.status === 'fulfilled' ? stations.value : null;
    snap.roadsTried = { rwis: true, midrive: state === 'MI' };
    if (st == null && md == null) return;
    snap.roads = { stations: st, incidents: md?.incidents ?? null, plows: md?.plows ?? null, midriveAt: md?.fetchedAt ?? null };
    onProgress('roads');
  });

  await Promise.all([nwsPart, alertsPart, omPart, aqPart, climoPart, ensPart, pastPart, layerPart, dailyAqPart, roadsPart]);
  return snap;
}

/** A time's local date (YYYY-MM-DD) in a time zone. */
function localDay(t, tz) {
  const p = localParts(t, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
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
export async function loadArchiveDay({ lat, lon, day, stationId = null, state = null, aqPrefixes = [], getJSON = makeGetJSON(), fetchRange = makeFetchRange() }) {
  const range = { start_date: shiftDay(day, -1), end_date: shiftDay(day, 1) };
  const common = { latitude: fix(lat), longitude: fix(lon), timeformat: 'unixtime', timezone: 'auto', ...range };
  const archUrl = 'https://archive-api.open-meteo.com/v1/archive?' + new URLSearchParams({
    ...common,
    hourly: 'temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m,wind_gusts_10m,precipitation,snowfall,cloud_cover,pressure_msl,weather_code',
    temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch',
  });
  const aqUrl = 'https://air-quality-api.open-meteo.com/v1/air-quality?' + new URLSearchParams({ ...common, hourly: 'us_aqi,uv_index' });
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const prefixes = airnowPrefixes(state, aqPrefixes);
  const [arch, aq, obs, alerts, reports, measured] = await Promise.allSettled([
    getJSON(archUrl), getJSON(aqUrl),
    stationId ? loadPastObs({ stationId, startMs: dayStart - 12 * HOUR, endMs: dayStart + 36 * HOUR, getJSON }) : Promise.resolve(null),
    loadPastAlerts({ lat, lon, startDay: range.start_date, endDay: range.end_date, getJSON }),
    loadStormReports({ lat, lon, state, startMs: dayStart - 18 * HOUR, endMs: dayStart + 42 * HOUR, getJSON }),
    prefixes.length ? loadDailyAqi({ lat, lon, day, prefixes, fetchRange }) : Promise.resolve(undefined),
  ]);
  if (arch.status !== 'fulfilled') throw new Error(arch.reason?.message || 'the weather archive did not answer');
  const om = omSeries(arch.value);
  const aqSeries = aq.status === 'fulfilled' ? omSeries(aq.value) : null;
  const hasAq = !!aqSeries?.us_aqi?.some((v) => v != null);
  return {
    lat, lon, om, aq: hasAq ? { series: aqSeries, current: null } : null, grid: null, obs: null, obsList: [],
    alerts: [], ens: null, timeZone: arch.value.timezone, fetchedAt: Date.parse(`${day}T12:00:00Z`),
    pastObs: obs.status === 'fulfilled' ? obs.value : null, pastObsStation: stationId,
    pastAlerts: alerts.status === 'fulfilled' ? alerts.value : null,
    stormReports: reports.status === 'fulfilled' ? reports.value : null,
    aqDaily: measured.status === 'fulfilled' && measured.value !== undefined ? new Map([[day, measured.value]]) : null,
    aqPrefixes: prefixes,
    errors: {
      ...(measured.status === 'rejected' ? { airnow: measured.reason?.message } : {}),
      ...(measured.status === 'fulfilled' && measured.value === undefined ? { airnow: 'no AirNow daily file for that date (they start in late 2018)' } : {}),
      ...(reports.status === 'rejected' ? { stormReports: reports.reason?.message } : {}),
      ...(hasAq ? {} : { aq: 'no air-quality record for that date (records start around 2022)' }),
      ...(obs.status === 'rejected' ? { pastObs: obs.reason?.message } : {}),
      ...(alerts.status === 'rejected' ? { pastAlerts: alerts.reason?.message } : {}),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Past station measurements and past NWS alerts (Iowa Environmental Mesonet) */
/* ------------------------------------------------------------------ */
// The model archives smooth out small storms (a thunderstorm can vanish in a
// 30 km grid cell), so past hours also use what the nearest station actually
// measured, and past NWS watches/warnings/advisories set the same floors the
// live score uses. Both come from the free IEM archives (Iowa State University).
const IEM = 'https://mesonet.agron.iastate.edu';

/** NWS station id (e.g. KCFS) → IEM's id (CFS) for contiguous-US airports. */
export function iemStationId(id) {
  return id && /^K[A-Z0-9]{3}$/.test(id) ? id.slice(1) : id;
}

const METAR_RATE = { // liquid in/hr implied by a reported intensity (as for live observations)
  rain: { light: 0.03, moderate: 0.2, heavy: 0.4 },
  drizzle: { light: 0.005, moderate: 0.01, heavy: 0.02 },
  snow: { light: 0.02, moderate: 0.05, heavy: 0.1 },
};

/** METAR present-weather codes (e.g. "+TSRA BR", "-FZDZ", "VCTS") → types, thunder, implied rate. */
export function parseMetarWeather(codes) {
  const out = { types: [], thunder: false, impliedRateIn: 0 };
  const cands = [];
  for (let tok of String(codes || '').trim().split(/\s+/)) {
    if (!tok) continue;
    const intensity = tok[0] === '+' ? 'heavy' : tok[0] === '-' ? 'light' : 'moderate';
    tok = tok.replace(/^[+-]/, '');
    const vicinity = tok.startsWith('VC');
    tok = tok.replace(/^VC/, '');
    if (tok.includes('TS')) out.thunder = true;
    if (vicinity || /^(BL|DR)/.test(tok)) continue; // nearby or blowing: not falling here
    const freezing = tok.includes('FZ');
    const add = (type, table) => cands.push({ type, rate: table[intensity] });
    if (/(RA|DZ)/.test(tok)) add(freezing ? 'freezingRain' : 'rain', tok.includes('DZ') && !tok.includes('RA') ? METAR_RATE.drizzle : METAR_RATE.rain);
    if (/PL/.test(tok)) add('sleet', METAR_RATE.snow);
    if (/(SN|SG|IC)/.test(tok)) add('snow', METAR_RATE.snow);
    if (/GR/.test(tok)) { add('rain', METAR_RATE.rain); out.hail = 'hail'; }
    // GS = small hail or snow pellets: snow pellets near freezing, small hail in a warm thunderstorm
    // (e.g. "+TSRAGS" at 63 °F). Typeless, so the temperature decides, and it only sets the type
    // when nothing else is falling (rain in the same report wins).
    if (/GS/.test(tok)) { cands.push({ type: null, rate: METAR_RATE.snow[intensity] }); if (!out.hail) out.hail = 'small'; }
    // UP = precipitation of unknown type (automated stations): light, type guessed later from temperature
    if (/UP/.test(tok)) cands.push({ type: null, rate: METAR_RATE.snow.light });
  }
  return { ...out, ...dominantPrecip(cands) };
}

const SKY_PCT = { SKC: 0, CLR: 0, NSC: 0, FEW: 19, SCT: 44, BKN: 75, OVC: 100, VV: 100 };

/** IEM ASOS CSV → Map(hour start ms → that hour's measurements). */
export function parsePastObs(csv) {
  const lines = String(csv).trim().split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  if (lines.length < 2) return new Map();
  const head = lines[0].split(',');
  const col = (name) => head.indexOf(name);
  const C = Object.fromEntries(['valid', 'tmpf', 'dwpf', 'relh', 'sknt', 'gust', 'vsby', 'wxcodes', 'alti', 'mslp', 'p01i', 'skyc1', 'skyc2', 'skyc3'].map((k) => [k, col(k)]));
  const num = (v) => (v == null || v === '' || v === 'null' || v === 'M' ? null : Number(v));
  const hours = new Map();
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const t = Date.parse(`${f[C.valid].replace(' ', 'T')}:00Z`);
    if (!Number.isFinite(t)) continue;
    const hourStart = Math.floor(t / HOUR) * HOUR;
    if (!hours.has(hourStart)) hours.set(hourStart, { reports: [] });
    hours.get(hourStart).reports.push({
      t, tempF: num(f[C.tmpf]), dewPointF: num(f[C.dwpf]), rh: num(f[C.relh]),
      windMph: num(f[C.sknt]) == null ? null : num(f[C.sknt]) * 1.1507794,
      gustMph: num(f[C.gust]) == null ? null : num(f[C.gust]) * 1.1507794,
      visibilityMi: num(f[C.vsby]), wx: f[C.wxcodes] === 'null' ? '' : f[C.wxcodes] || '',
      pressureMb: num(f[C.mslp]) ?? (num(f[C.alti]) == null ? null : num(f[C.alti]) * 33.8639),
      precipIn: num(f[C.p01i]),
      sky: Math.max(-1, ...[f[C.skyc1], f[C.skyc2], f[C.skyc3]].map((c) => SKY_PCT[c] ?? -1)),
    });
  }
  const out = new Map();
  for (const [hourStart, { reports }] of hours) {
    reports.sort((a, b) => a.t - b.t);
    const last = (k) => { for (let i = reports.length - 1; i >= 0; i--) if (reports[i][k] != null) return reports[i][k]; return null; };
    const vals = (k) => reports.map((r) => r[k]).filter((v) => v != null);
    const wx = parseMetarWeather(reports.map((r) => r.wx).join(' '));
    const gusts = vals('gustMph'), vis = vals('visibilityMi'), pcp = vals('precipIn'), sky = vals('sky').filter((v) => v >= 0);
    // The report that carries the hour's gauge total (its largest), and what it said was falling then.
    const gaugeRep = reports.filter((r) => r.precipIn > 0).reduce((a, b) => (!a || b.precipIn >= a.precipIn ? b : a), null);
    const gaugeIntensity = gaugeRep ? precipIntensity(gaugeRep.wx) : null;
    out.set(hourStart, {
      tempF: last('tempF'), dewPointF: last('dewPointF'), rh: last('rh'), windMph: last('windMph'),
      gustMph: gusts.length ? Math.max(...gusts) : null, visibilityMi: vis.length ? Math.min(...vis) : null,
      precipIn: pcp.length ? Math.max(...pcp) : null, pressureMb: last('pressureMb'),
      skyPct: sky.length ? Math.max(...sky) : null, ...wx,
      intensity: precipIntensity(reports.map((r) => r.wx).join(' ')),
      ...(gaugeIntensity ? { gaugeTypes: parseMetarWeather(gaugeRep.wx).types, gaugeIntensity } : {}),
    });
  }
  return out;
}

/** The station's measurements from startMs to endMs (one CSV request). */
export async function loadPastObs({ stationId, startMs, endMs, getJSON }) {
  const a = new Date(startMs), b = new Date(endMs);
  const p = new URLSearchParams({
    station: iemStationId(stationId), tz: 'Etc/UTC', format: 'onlycomma', latlon: 'no', missing: 'null', trace: '0.0001', direct: 'no',
    year1: a.getUTCFullYear(), month1: a.getUTCMonth() + 1, day1: a.getUTCDate(), hour1: a.getUTCHours(),
    year2: b.getUTCFullYear(), month2: b.getUTCMonth() + 1, day2: b.getUTCDate(), hour2: b.getUTCHours(),
  });
  for (const d of ['tmpf', 'dwpf', 'relh', 'sknt', 'gust', 'vsby', 'wxcodes', 'alti', 'mslp', 'p01i', 'skyc1', 'skyc2', 'skyc3']) p.append('data', d);
  p.append('report_type', '3'); // routine reports
  p.append('report_type', '4'); // specials (sudden changes, e.g. a storm arriving)
  const url = `${IEM}/cgi-bin/request/asos.py?${p}`;
  // The archive asks clients to slow down when busy (HTTP 429/503): wait and retry twice.
  for (let attempt = 0; ; attempt++) {
    try {
      return parsePastObs(await getJSON.text(url));
    } catch (e) {
      if (attempt >= 2 || !/HTTP (429|503)/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

/** Past NWS watches, warnings and advisories that covered this point (VTEC events). */
export async function loadPastAlerts({ lat, lon, startDay, endDay, getJSON }) {
  const q = new URLSearchParams({ lat: fix(lat), lon: fix(lon), sdate: startDay, edate: endDay });
  const [events, sbws] = await Promise.allSettled([
    getJSON(`${IEM}/json/vtec_events_bypoint.py?${q}`),
    // Storm-based warnings carry the tags the score uses: hail size, tornado observed, damage threat.
    getJSON(`${IEM}/json/sbw_by_point.py?${q}`),
  ]);
  if (events.status !== 'fulfilled') throw events.reason;
  const tags = sbws.status === 'fulfilled' ? warningTags(sbws.value.sbws) : new Map();
  // Since October 2007 these warnings cover a drawn polygon, not whole counties, but the
  // by-point event list matches by county. Keep one only if its polygon covers this point
  // (it is then in the storm-based list). If that list didn't load, keep them all.
  const inPolygon = (e) => sbws.status !== 'fulfilled' || !STORM_BASED.has(e.phenomena) || e.significance !== 'W'
    || String(e.issue) < STORM_BASED_SINCE || tags.has(vtecKey(e));
  return (events.value.events || []).filter((e) => e.name && e.issue && e.expire && inPolygon(e))
    .map((e) => ({ event: e.name, onset: e.issue, ends: e.expire, source: 'IEM', ...(tags.get(vtecKey(e)) || {}) }));
}

/** Warnings issued as polygons (storm-based) since NWS switched on October 1, 2007. */
const STORM_BASED = new Set(['TO', 'SV', 'FF', 'MA', 'EW', 'SQ', 'DS']);
const STORM_BASED_SINCE = '2007-10-01';

const vtecKey = (e) => `${e.wfo}|${e.phenomena}|${e.significance}|${e.eventid}|${String(e.issue).slice(0, 4)}`;

/** IEM storm-based warnings → Map(VTEC key → the same tag fields live alerts have). */
export function warningTags(sbws) {
  const out = new Map();
  for (const w of sbws || []) {
    const tag = {
      maxHailSizeIn: parseHailSize(w.issue_hailtag),
      tornadoDetection: w.issue_tornadotag || null,
      tornadoDamageThreat: w.issue_tornadodamagetag || null,
      damageThreat: w.issue_tornadodamagetag || w.issue_thunderstormdamagetag || w.issue_damagetag || null,
    };
    out.set(vtecKey(w), Object.fromEntries(Object.entries(tag).filter(([, v]) => v != null)));
  }
  return out;
}

/* ---- NWS Local Storm Reports (what actually happened) ---- */

const toRad = (d) => (d * Math.PI) / 180;
/** Great-circle distance in miles and the compass direction from (lat0, lon0) to (lat, lon). */
export function distanceAndDirection(lat0, lon0, lat, lon) {
  const dLat = toRad(lat - lat0), dLon = toRad(lon - lon0);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat0)) * Math.cos(toRad(lat)) * Math.sin(dLon / 2) ** 2;
  const mi = 2 * 3958.8 * Math.asin(Math.sqrt(a));
  const y = Math.sin(dLon) * Math.cos(toRad(lat));
  const x = Math.cos(toRad(lat0)) * Math.sin(toRad(lat)) - Math.sin(toRad(lat0)) * Math.cos(toRad(lat)) * Math.cos(dLon);
  const brg = (Math.atan2(y, x) * 180) / Math.PI;
  const dir = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((brg + 360) % 360) / 45) % 8];
  return { mi, dir };
}

/** Accumulation reports (totals) as opposed to events at a moment. */
export const TOTAL_KINDS = new Set(['rain', 'snow', 'ice']);

/**
 * NWS storm reports within the scoring radius of (lat, lon) between startMs
 * and endMs, from IEM's archive (by state, so it's one small request).
 * Each: { t, kind, typetext, magnitude, ef, distanceMi, dir, place, remark, total }.
 */
export async function loadStormReports({ lat, lon, state, startMs, endMs, getJSON }) {
  const iso = (t) => new Date(t).toISOString().slice(0, 16) + 'Z';
  const q = new URLSearchParams({ sts: iso(startMs), ets: iso(endMs) });
  if (state) q.set('states', state);
  const j = await getJSON(`${IEM}/geojson/lsr.geojson?${q}`);
  const out = [];
  for (const f of j.features || []) {
    const p = f.properties || {};
    const kind = stormReportKind(p.typetext);
    if (!kind) continue;
    const [rlon, rlat] = f.geometry?.coordinates || [p.lon, p.lat];
    const { mi, dir } = distanceAndDirection(lat, lon, rlat, rlon);
    if (mi > STORM_REPORTS.radiusMi) continue;
    const ef = /\bEF[- ]?([0-5])\b/i.exec(p.remark || '')?.[1];
    out.push({
      t: Date.parse(p.valid.endsWith('Z') ? p.valid : `${p.valid}Z`), kind, typetext: p.typetext,
      magnitude: p.magnitude == null || p.magnitude === '' ? null : Number(p.magnitude),
      ef: ef != null ? Number(ef) : null, distanceMi: Math.round(mi * 10) / 10, dir,
      place: [p.city, p.county ? `${p.county} County` : null].filter(Boolean).join(', '),
      remark: (p.remark || '').slice(0, 200), total: TOTAL_KINDS.has(kind),
    });
  }
  return out.sort((a, b) => a.t - b.t);
}
