/**
 * Measured air quality from EPA AirNow (free, no key).
 *
 * The air-quality model (Open-Meteo / CAMS) badly undersells wildfire smoke:
 * on July 16, 2026 the Bay City monitor measured a 24-hour PM2.5 AQI of 394
 * (Hazardous) while the model never passed 145. So the AQI comes from the
 * nearest monitors wherever they have reported, and the model only fills in
 * (forecast hours, gaps, places without a monitor).
 *
 *  - The last ~26 hours, hour by hour: AirNow's public ArcGIS layer of monitor
 *    readings (the NowCast AQI AirNow shows as "current").
 *  - Past days: AirNow's daily file (each monitor's official daily AQI: 24-hour
 *    PM2.5 and PM10, 8-hour ozone), from late 2018 on. The file is about 650 KB
 *    but sorted by site id, and US site ids start with the state's code, so only
 *    the nearby states' lines are read, with HTTP range requests (a few KB).
 */

export const AIRNOW_FILES = 'https://files.airnowtech.org/airnow';
export const AIRNOW_LAYER = 'https://services.arcgis.com/cJ9YHowT8TU7DUyn/arcgis/rest/services/Air_Now_Monitor_Data_Public/FeatureServer/0/query';
export const AQ_RADIUS_MI = 50;      // monitors farther away than this don't count
export const AQ_NOW_MAX_AGE_H = 3;   // a "now" reading older than this is stale

const HOUR = 3600e3;

/** US state (and DC, PR) → the two-digit code AirNow site ids start with. */
export const STATE_FIPS = {
  AL: '01', AK: '02', AZ: '04', AR: '05', CA: '06', CO: '08', CT: '09', DE: '10', DC: '11', FL: '12', GA: '13', HI: '15',
  ID: '16', IL: '17', IN: '18', IA: '19', KS: '20', KY: '21', LA: '22', ME: '23', MD: '24', MA: '25', MI: '26', MN: '27',
  MS: '28', MO: '29', MT: '30', NE: '31', NV: '32', NH: '33', NJ: '34', NM: '35', NY: '36', NC: '37', ND: '38', OH: '39',
  OK: '40', OR: '41', PA: '42', RI: '44', SC: '45', SD: '46', TN: '47', TX: '48', UT: '49', VT: '50', VA: '51', WA: '53',
  WV: '54', WI: '55', WY: '56', PR: '72',
};

/** Pollutants that make up the AQI, as AirNow names them. */
const POLLUTANTS = {
  'PM2.5-24HR': 'PM2.5', 'OZONE-8HR': 'ozone', 'PM10-24HR': 'PM10', // daily file
  PM25: 'PM2.5', OZONE: 'ozone', PM10: 'PM10',                       // hourly layer
};

export function distanceMi(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2
    + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** AirNow site id without a country prefix (840… for the US, 124… for Canada). */
export function shortSiteId(id) {
  const s = String(id || '').trim();
  return s.length === 12 && /^\d{3}/.test(s) ? s.slice(3) : s;
}

/**
 * The AQI from the nearest monitor of each pollutant within the radius:
 * readings [{ pollutant, aqi, site, lat, lon, value?, units? }] →
 * { aqi, pollutant, site, distanceMi, parts: [...] } (the largest pollutant AQI,
 * as the EPA defines the AQI), or null when no monitor is close enough.
 */
export function nearestAqi(readings, lat, lon, radiusMi = AQ_RADIUS_MI) {
  const best = new Map();
  for (const r of readings) {
    if (!(r.aqi >= 0) || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
    const d = distanceMi(lat, lon, r.lat, r.lon);
    if (d > radiusMi) continue;
    const cur = best.get(r.pollutant);
    if (!cur || d < cur.distanceMi) best.set(r.pollutant, { ...r, distanceMi: d });
  }
  if (!best.size) return null;
  const parts = [...best.values()].sort((a, b) => b.aqi - a.aqi);
  const top = parts[0];
  return {
    aqi: top.aqi, pollutant: top.pollutant, site: top.site, distanceMi: Math.round(top.distanceMi * 10) / 10,
    parts: parts.map((p) => ({ pollutant: p.pollutant, aqi: p.aqi, site: p.site, distanceMi: Math.round(p.distanceMi * 10) / 10 })),
  };
}

/* ------------------------------------------------------------------ */
/* Past days: the daily file, read by range                            */
/* ------------------------------------------------------------------ */

/** One line of daily_data_v2.dat → a reading, or null for lines that aren't AQI pollutants. */
export function parseDailyLine(line) {
  const f = line.split('|');
  if (f.length < 12) return null;
  const pollutant = POLLUTANTS[f[3].trim().toUpperCase()];
  if (!pollutant) return null;
  const aqi = Number(f[8]);
  return {
    id: f[1].trim(), site: f[2].trim(), pollutant, value: Number(f[5]), units: f[4].trim(), aqi,
    lat: Number(f[10]), lon: Number(f[11]),
  };
}

export const dailyFileUrl = (day) => `${AIRNOW_FILES}/${day.slice(0, 4)}/${day.replace(/-/g, '')}/daily_data_v2.dat`;

/**
 * fetchRange(url, start, end) → { text, total, partial } using an HTTP Range
 * request. A server that ignores Range sends the whole file (partial false).
 */
export function makeFetchRange(fetchImpl = globalThis.fetch) {
  return async (url, start, end) => {
    const res = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (res.status === 404 || res.status === 403) return null; // no file for that day
    if (!res.ok) throw new Error(`AirNow ${res.status}`);
    const text = new TextDecoder('windows-1252').decode(await res.arrayBuffer()); // one byte per character keeps offsets exact
    const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
    return { text, total: m ? Number(m[1]) : text.length, partial: res.status === 206 };
  };
}

const idOfLine = (line) => (line.split('|')[1] || '').trim();

/** The first whole line's site id in a piece of the file that starts at `start` (null if none). */
function firstId(text, start) {
  let i = 0;
  if (start > 0) { i = text.indexOf('\n'); if (i < 0) return null; i += 1; }
  const j = text.indexOf('\n', i);
  if (j < 0) return null;
  return idOfLine(text.slice(i, j));
}

/**
 * The lines of a daily file whose site id starts with `prefix`. The file is
 * sorted by site id, so a binary search with small range requests finds the
 * block, then it is read in chunks. Returns [] when the file has none, null
 * when there is no file for that day.
 */
export async function readSortedBlock(url, prefix, fetchRange, { probe = 2048, chunk = 32768 } = {}) {
  const head = await fetchRange(url, 0, probe - 1);
  if (!head) return null;
  if (!head.partial) return head.text.split('\n').filter((l) => idOfLine(l).startsWith(prefix));
  const total = head.total;
  let lo = 0, hi = total;
  while (hi - lo > chunk) {
    const mid = Math.floor((lo + hi) / 2);
    const piece = await fetchRange(url, mid, Math.min(total - 1, mid + probe - 1));
    const id = piece && firstId(piece.text, mid);
    if (id != null && id < prefix) lo = mid; else hi = mid;
  }
  const out = [];
  let pos = lo, carry = '', first = lo > 0;
  while (pos < total) {
    const piece = await fetchRange(url, pos, Math.min(total - 1, pos + chunk - 1));
    if (!piece) break;
    pos += chunk;
    const lines = (carry + piece.text).split('\n');
    carry = pos < total ? lines.pop() : '';
    if (first) { lines.shift(); first = false; } // partial line at the start
    for (const l of lines) {
      const id = idOfLine(l);
      if (!id) continue;
      if (id.startsWith(prefix)) out.push(l);
      else if (id > prefix) return out; // past the block
    }
  }
  if (carry && idOfLine(carry).startsWith(prefix)) out.push(carry);
  return out;
}

/**
 * The measured daily AQI for one day near a point: nearest monitor of each
 * pollutant within the radius, from the states listed (two-digit codes).
 * → { aqi, pollutant, site, distanceMi, parts } | null (no monitor near) ;
 * throws only on network failure. `undefined` result means no file that day.
 */
export async function loadDailyAqi({ lat, lon, day, prefixes, fetchRange = makeFetchRange() }) {
  const url = dailyFileUrl(day);
  const readings = [];
  let anyFile = false;
  for (const p of prefixes) {
    const lines = await readSortedBlock(url, p, fetchRange);
    if (lines == null) continue;
    anyFile = true;
    for (const l of lines) { const r = parseDailyLine(l); if (r) readings.push(r); }
  }
  if (!anyFile) return undefined;
  return nearestAqi(readings, lat, lon);
}

/* ------------------------------------------------------------------ */
/* The last ~26 hours: AirNow's monitor layer                          */
/* ------------------------------------------------------------------ */

export function hourlyLayerUrl(lat, lon, radiusMi = AQ_RADIUS_MI) {
  return `${AIRNOW_LAYER}?${new URLSearchParams({
    where: '1=1', geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects', distance: String(radiusMi), units: 'esriSRUnit_StatuteMile',
    outFields: 'AQSID,SiteName,Latitude,Longitude,ValidTime,PM25_AQI,OZONE_AQI,PM10_AQI',
    returnGeometry: 'false', resultRecordCount: '4000', f: 'json',
  })}`;
}

/**
 * The layer's answer → { hours: Map(hour start ms → nearestAqi result),
 * prefixes: the states of the monitors near the point }. ValidTime is the start
 * of the hour each reading averages, the same convention as the app's hours.
 */
export function parseHourlyLayer(json, lat, lon, radiusMi = AQ_RADIUS_MI) {
  const byHour = new Map();
  const prefixes = new Set();
  for (const f of json?.features || []) {
    const a = f.attributes || {};
    const t = Number(a.ValidTime);
    if (!Number.isFinite(t)) continue;
    const id = shortSiteId(a.AQSID);
    if (/^\d{9}$/.test(id) && !id.startsWith('00')) prefixes.add(id.slice(0, 2));
    const hour = Math.floor(t / HOUR) * HOUR;
    if (!byHour.has(hour)) byHour.set(hour, []);
    for (const k of ['PM25', 'OZONE', 'PM10']) {
      const aqi = Number(a[`${k}_AQI`]);
      if (a[`${k}_AQI`] != null && aqi >= 0) {
        byHour.get(hour).push({ pollutant: POLLUTANTS[k], aqi, site: a.SiteName, lat: Number(a.Latitude), lon: Number(a.Longitude) });
      }
    }
  }
  const hours = new Map();
  for (const [h, list] of byHour) { const r = nearestAqi(list, lat, lon, radiusMi); if (r) hours.set(h, r); }
  return { hours, prefixes: [...prefixes] };
}

/**
 * Where a measured AQI came from, e.g. "AirNow monitor at Bay City, 17 mi
 * (measured): PM2.5, the day's 24-hour AQI". mode: 'hour' (NowCast for that
 * hour) or 'day' (the official daily AQI).
 */
export function aqiSource(r, mode = 'hour') {
  const what = mode === 'day'
    ? `the day's ${r.pollutant === 'ozone' ? '8-hour' : '24-hour'} ${r.pollutant} AQI`
    : `${r.pollutant} NowCast AQI for the hour`;
  return `AirNow monitor at ${r.site}, ${Math.round(r.distanceMi)} mi (measured): ${what}`;
}
