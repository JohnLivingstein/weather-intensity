// Road conditions near you, for the score now.
//
// Two sources:
//  - Road weather stations (RWIS) run by the state DOT, through the Iowa Environmental
//    Mesonet: each reports the pavement surface ("Ice", "Slush", "Wet", "Dry"…) and
//    pavement temperature from sensors in the road. Read straight from the browser.
//  - Michigan only: MDOT Mi Drive incidents (crashes, disabled vehicles, flooding…) and
//    snowplow positions. MDOT's feed can't be read from a browser, so a GitHub Actions
//    job copies it every 10 minutes (November to April) to roads.json on this repository's `data` branch.
//
// What counts toward the score is what the pavement itself says (ice, snow or slush on
// the road), plus crashes only when the roads are wintry. A crash on a dry or merely
// wet road is ordinary traffic and adds nothing; it's listed as traffic.

export const ROADS = {
  pointsPerUnit: 15,      // slick road (ice/snow) at your location = 15 points (30 in v39–v40)
  stationReachMi: 40,     // road stations count with closeness 1 → 0 at 40 mi
  stationMaxAgeMs: 3 * 3600e3,
  crashUnit: 0.1,         // a crash at your location counts a tenth of ice there (1.5 points)
  crashReachMi: 25,
  plowReachMi: 25,
  dataMaxAgeMs: 45 * 60e3, // Mi Drive copy older than this isn't used
  feedUrl: 'https://raw.githubusercontent.com/JohnLivingstein/weather-intensity/data/roads.json',
};

const IEM = 'https://mesonet.agron.iastate.edu';

const toRad = (d) => (d * Math.PI) / 180;
function distanceAndDirection(lat0, lon0, lat, lon) {
  const dLat = toRad(lat - lat0), dLon = toRad(lon - lon0);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat0)) * Math.cos(toRad(lat)) * Math.sin(dLon / 2) ** 2;
  const mi = 2 * 3958.8 * Math.asin(Math.sqrt(a));
  const y = Math.sin(dLon) * Math.cos(toRad(lat));
  const x = Math.cos(toRad(lat0)) * Math.sin(toRad(lat)) - Math.sin(toRad(lat0)) * Math.cos(toRad(lat)) * Math.cos(dLon);
  const dir = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360) / 45) % 8];
  return { mi: Math.round(mi * 10) / 10, dir };
}

/**
 * How slick one pavement sensor's reading is: 1 for ice or snow on the road (0.5 if the
 * pavement is above 34 °F, so it's melting), 0.5 for slush, frost, an ice/snow "watch", or a wet road at or below freezing (not treated);
 * 0 for dry, moist, wet or chemically treated pavement above freezing.
 */
export function surfaceSlickness(text, pavementF = null) {
  const t = String(text ?? '').toLowerCase().trim();
  if (!t || /error|unknown|no report|n\/a/.test(t)) return null;
  const treated = /treat|chemical/.test(t);
  if (/watch/.test(t)) return 0.5;
  if (/slush|frost/.test(t)) return 0.5;
  // Ice or snow on pavement warmer than 34 °F is melting (or a sensor lagging): half.
  if (/ice|snow|freez/.test(t) && !treated) return pavementF != null && pavementF > 34 ? 0.5 : 1;
  if (/ice|snow|freez/.test(t)) return 0.5; // "chemically wet / ice" style readings
  if (/wet|moist|damp|dew/.test(t) && !treated && pavementF != null && pavementF <= 32) return 0.5;
  return 0;
}

/** RWIS currents for a state's network, as stations near (lat, lon). */
export async function loadRoadStations({ lat, lon, state, getJSON, now = Date.now() }) {
  if (!state) return null;
  const j = await getJSON(`${IEM}/api/1/currents.json?network=${encodeURIComponent(state)}_RWIS`);
  const out = [];
  for (const x of j.data || []) {
    if (!Number.isFinite(x.lat) || !Number.isFinite(x.lon)) continue;
    const t = Date.parse(x.utc_valid);
    if (!Number.isFinite(t) || now - t > ROADS.stationMaxAgeMs) continue;
    const { mi, dir } = distanceAndDirection(lat, lon, x.lat, x.lon);
    if (mi > 60) continue;
    const temps = [x.tsf0, x.tsf1, x.tsf2, x.tsf3].filter(Number.isFinite);
    const pavementF = temps.length ? Math.round(Math.min(...temps) * 10) / 10 : null;
    const sensors = [x.scond0, x.scond1, x.scond2, x.scond3].filter((s) => s != null && String(s).trim());
    if (!sensors.length) continue; // air-only station
    let worst = null;
    for (const s of sensors) {
      const v = surfaceSlickness(s, pavementF);
      if (v != null && (!worst || v > worst.slick)) worst = { slick: v, surface: String(s).trim() };
    }
    if (!worst) continue;
    out.push({
      id: x.station, name: String(x.name || x.station).trim(), distanceMi: mi, dir, t,
      surface: worst.surface, slick: worst.slick, pavementF,
      airF: Number.isFinite(x.tmpf) ? Math.round(x.tmpf) : null,
    });
  }
  return out.sort((a, b) => a.distanceMi - b.distanceMi);
}

const CRASH_RE = /crash|collision|spin|slide|ditch|jackknif|rollover/i;

/** The Mi Drive copy (Michigan), as incidents and plows near (lat, lon). */
export async function loadMiDrive({ lat, lon, getJSON, now = Date.now(), url = ROADS.feedUrl }) {
  const j = await getJSON(url);
  const fetchedAt = Number(j.fetchedAt);
  if (!Number.isFinite(fetchedAt)) throw new Error('road data has no time');
  if (now - fetchedAt > ROADS.dataMaxAgeMs) {
    throw new Error(`road data is ${Math.round((now - fetchedAt) / 60e3)} min old (the copy job may be paused)`);
  }
  const near = (list, reach) => (Array.isArray(list) ? list : [])
    .map((x) => ({ ...x, ...(({ mi, dir }) => ({ distanceMi: mi, dir }))(distanceAndDirection(lat, lon, x.lat, x.lon)) }))
    .filter((x) => x.distanceMi <= reach)
    .sort((a, b) => a.distanceMi - b.distanceMi);
  const incidents = near(j.incidents, ROADS.crashReachMi).map((x) => ({
    id: x.id, type: x.type, title: x.title, location: x.location, lanes: x.lanes, county: x.county,
    reportedAt: x.reportedAt ?? null, distanceMi: x.distanceMi, dir: x.dir, crash: CRASH_RE.test(`${x.type} ${x.title}`),
  }));
  const plows = near(j.plows, ROADS.plowReachMi).map((x) => ({
    id: x.id, name: x.name, status: x.status, updatedAt: x.updatedAt ?? null, distanceMi: x.distanceMi, dir: x.dir,
    plowing: /plow/i.test(x.status || ''),
  }));
  return { fetchedAt, incidents: j.incidents ? incidents : null, plows: j.plows ? plows : null };
}

/**
 * Are the roads wintry? Pavement sensors first; otherwise snow or ice falling or on the
 * ground at or below freezing, or plows out plowing nearby.
 */
export function roadsWintry(roads, c = {}) {
  const why = [];
  const slick = (roads?.stations || []).filter((s) => s.slick > 0 && s.distanceMi <= ROADS.stationReachMi);
  if (slick.length) why.push(`${slick[0].surface.toLowerCase()} on the road at ${slick[0].name}`);
  const cold = (c.tempF ?? 99) <= 34;
  const frozen = (c.precipTypes || []).some((p) => /snow|ice|sleet|freez/.test(p));
  if (cold && (frozen || (c.snow12hIn ?? 0) >= 0.1 || (c.ice12hIn ?? 0) > 0)) why.push(frozen ? 'snow or ice falling' : 'fresh snow or ice');
  const plowing = (roads?.plows || []).filter((p) => p.plowing);
  if (plowing.length) why.push(`${plowing.length} plow${plowing.length > 1 ? 's' : ''} plowing within ${ROADS.plowReachMi} mi`);
  return { wintry: why.length > 0, why };
}

const fmt1 = (v, n = 1) => (Math.round(v * 10 ** n) / 10 ** n).toFixed(n).replace(/\.0+$/, '');

/**
 * The "Slick roads nearby" row: 15 points × the worst station's slickness × closeness
 * (1 at you → 0 at 40 mi), plus, only when the roads are wintry, 1.5 points × closeness
 * for each crash within 25 mi. Null when no road data was looked up.
 */
export function roadsRow(roads, c = {}) {
  if (!roads || (roads.stations == null && roads.incidents == null)) return null;
  const { pointsPerUnit, stationReachMi, crashUnit, crashReachMi } = ROADS;
  let worst = null;
  for (const s of roads.stations || []) {
    if (s.distanceMi > stationReachMi || !(s.slick > 0)) continue;
    const closeness = Math.max(0, 1 - s.distanceMi / stationReachMi);
    const units = s.slick * closeness;
    if (!worst || units > worst.units) worst = { ...s, closeness, units };
  }
  const w = roadsWintry(roads, c);
  const crashes = (roads.incidents || []).filter((x) => x.crash && x.distanceMi <= crashReachMi)
    .map((x) => ({ ...x, closeness: Math.max(0, 1 - x.distanceMi / crashReachMi) }));
  const crashUnits = w.wintry ? crashes.reduce((t, x) => t + crashUnit * x.closeness, 0) : 0;
  const s = (worst?.units ?? 0) + crashUnits;
  const parts = [];
  if (worst) parts.push(`${worst.surface} ${fmt1(worst.distanceMi, 0)} mi ${worst.dir} (${worst.name})`);
  if (crashes.length) parts.push(`${crashes.length} crash${crashes.length > 1 ? 'es' : ''} within ${crashReachMi} mi${w.wintry ? '' : ', traffic only'}`);
  return {
    key: 'roads', label: 'Slick roads nearby', weight: pointsPerUnit, unit: '', extra: true, missing: false,
    s, points: pointsPerUnit * s,
    display: parts.length ? parts.join(' · ') : (roads.stations?.length ? `No ice or snow on the road within ${stationReachMi} mi` : 'No road reports nearby'),
    scaleNote: `${pointsPerUnit} points × slickness (ice/snow 1, slush or freezing wet 0.5) × closeness (1 at you → 0 at ${stationReachMi} mi); each crash within ${crashReachMi} mi adds ${pointsPerUnit * crashUnit} × closeness, only on wintry roads`,
    roadDetail: {
      worst: worst ? { name: worst.name, surface: worst.surface, slick: worst.slick, distanceMi: worst.distanceMi, dir: worst.dir, closeness: worst.closeness, pavementF: worst.pavementF } : null,
      crashes: crashes.slice(0, 6).map((x) => ({ title: x.title, location: x.location, distanceMi: x.distanceMi, dir: x.dir, closeness: x.closeness })),
      crashCount: crashes.length, crashUnits, wintry: w.wintry, why: w.why,
      stationsLooked: roads.stations?.length ?? null,
    },
  };
}

/**
 * One line on what the roads are like, telling weather from traffic:
 * { key: 'slick'|'wintry-crashes'|'treated'|'traffic'|'clear'|'unknown', text }.
 */
export function roadsVerdict(roads, c = {}) {
  if (!roads || (roads.stations == null && roads.incidents == null)) return { key: 'unknown', text: 'Road data unavailable.' };
  const near = (roads.stations || []).filter((s) => s.distanceMi <= ROADS.stationReachMi);
  const slick = near.filter((s) => s.slick >= 1);
  const maybe = near.filter((s) => s.slick > 0 && s.slick < 1);
  const crashes = (roads.incidents || []).filter((x) => x.crash);
  const w = roadsWintry(roads, c);
  const crashText = crashes.length ? ` ${crashes.length} crash${crashes.length > 1 ? 'es' : ''} within ${ROADS.crashReachMi} mi${w.wintry ? ', likely weather-related' : ''}.` : '';
  if (slick.length) return { key: 'slick', text: `Slick roads: ${slick[0].surface.toLowerCase()} reported by the road sensor at ${slick[0].name} (${fmt1(slick[0].distanceMi, 0)} mi ${slick[0].dir}).${crashText}` };
  if (maybe.length) return { key: 'slick', text: `Possibly slick: ${maybe[0].surface.toLowerCase()}${maybe[0].pavementF != null ? `, pavement ${Math.round(maybe[0].pavementF)} °F` : ''} at ${maybe[0].name} (${fmt1(maybe[0].distanceMi, 0)} mi ${maybe[0].dir}).${crashText}` };
  if (w.wintry && crashes.length) return { key: 'wintry-crashes', text: `Wintry (${w.why.join(', ')}) with ${crashes.length} crash${crashes.length > 1 ? 'es' : ''} within ${ROADS.crashReachMi} mi: likely weather-related.` };
  if (crashes.length) return { key: 'traffic', text: `${crashes.length} crash${crashes.length > 1 ? 'es' : ''} within ${ROADS.crashReachMi} mi, but the roads aren't icy or snowy: ordinary traffic, not counted.` };
  if (near.some((s) => /treat|chemical/i.test(s.surface))) return { key: 'treated', text: 'Roads treated with salt or brine; no ice or snow on the road sensors.' };
  if (near.some((s) => /wet|moist/i.test(s.surface))) return { key: 'wet', text: 'Roads wet but above freezing; no ice or snow on the road sensors.' };
  if (near.length) return { key: 'clear', text: 'Roads dry or clear on the nearby road sensors.' };
  return { key: 'unknown', text: `No road sensor within ${ROADS.stationReachMi} mi.` };
}

/** What the screen keeps of the roads (stored reports stay small). */
export function roadsSummary(roads, c = {}) {
  if (!roads) return null;
  return {
    verdict: roadsVerdict(roads, c),
    stations: roads.stations ? roads.stations.slice(0, 5).map(({ id, name, distanceMi, dir, t, surface, slick, pavementF, airF }) => ({ id, name, distanceMi, dir, t, surface, slick, pavementF, airF })) : null,
    incidents: roads.incidents ? roads.incidents.slice(0, 8) : null,
    plows: roads.plows ? { count: roads.plows.length, plowing: roads.plows.filter((p) => p.plowing).length, nearest: roads.plows.slice(0, 3) } : null,
    midriveAt: roads.midriveAt ?? null,
  };
}
