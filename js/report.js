// Weather Intensity — turns a data snapshot into the scores the app shows.
// Decides, factor by factor, which source to trust right now (station first,
// then the NWS forecast grid, then the Open-Meteo model), runs the scoring
// engine for now and for each of the next 24 hours, and explains gaps.

import {
  computeImpact, computeAnomaly, feelsLikeF, rhFromDewPoint, alertActiveAt, NO_CLIMATOLOGY, IMPACT_FACTORS, HAIL,
  FROZEN_CAP_IN_HR, precipParts, STORM_REPORTS, fmt, blizzardHour, BLIZZARD_HOURS, mixSnowShare,
} from './scoring.js';
import { likelyRange, weightedPercentile, dewPointFromRh } from './uncertainty.js';
import { aqiSource, AQ_NOW_MAX_AGE_H } from './airnow.js';
import { roadsSummary } from './roads.js';
import {
  gridValueAt, gridRateAt, gridAmountBetween, gridWeatherAt, omValueAt, omHourEndingValue,
  omSumBetween, pressureChange3h, precipTypeFromWmo, localParts, REFERENCE_KM,
} from './data.js';

const HOUR = 3600e3;
export const OUTLOOK_HOURS = 168; // 7 days
export const MODEL_VISIBILITY_HOURS = 48;
const FRESH_OBS_MS = 90 * 60e3;
const GRID = 'NWS forecast grid';
const OM = 'Open-Meteo model';
const AQ = 'Open-Meteo air quality';

export const SOURCE_NAMES = {
  nws: 'NWS location lookup', grid: 'NWS forecast grid', obs: 'NWS station observation',
  alerts: 'NWS alerts', om: 'Open-Meteo forecast', aq: 'Open-Meteo air quality', climo: 'Open-Meteo 30-year archive',
  ens: 'Open-Meteo ensembles (GFS, ECMWF, ICON, GEM, UKMO)',
  pastObs: 'Past station measurements (IEM)', pastAlerts: 'Past NWS alerts (IEM)',
  stormReports: 'NWS storm reports (IEM)',
  rwis: 'Road weather stations (state DOT, via IEM)',
  midrive: 'MDOT Mi Drive crashes and plows',
  airnow: 'AirNow air quality monitors (EPA)',
};
// Road sources are only listed where they were looked up (Mi Drive is Michigan only).
const ROAD_SOURCES = { rwis: true, midrive: true };
export const HISTORY_DAYS = 30;

// Which sources can supply each Impact factor (used to explain gaps).
const FACTOR_SOURCES = {
  thermal: ['obs', 'grid', 'om'], precip: ['grid', 'om', 'obs'], gust: ['obs', 'grid', 'om'],
  wind: ['obs', 'grid', 'om'], visibility: ['obs', 'grid', 'om'], thunder: ['grid', 'om'], hail: ['alerts', 'obs'], ice: ['grid'],
  snow: ['grid', 'om'], airQuality: ['airnow', 'aq'], humidity: ['obs', 'grid', 'om'], uv: ['aq'],
  sky: ['grid', 'obs', 'om'], pressure: ['obs', 'om'],
};
// Which condition field feeds each Impact factor.
const FACTOR_FIELD = {
  thermal: 'feelsLikeF', precip: 'precipRateIn', gust: 'gustMph', wind: 'windMph', visibility: 'visibilityMi',
  thunder: 'thunderPct', hail: 'hailIn', ice: 'ice12hIn', snow: 'snow12hIn', airQuality: 'aqi', humidity: 'dewPointF',
  uv: 'uvIndex', sky: 'skyPct', pressure: 'pressureChange3hMb', stormReports: 'stormReports',
};

function first(...candidates) {
  for (const [v, src] of candidates) if (v != null && Number.isFinite(v)) return [v, src];
  return [null, null];
}

export function ageText(ms) {
  const min = Math.max(0, Math.round(ms / 60e3));
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min ago`;
}

function windowLabel(src, w) {
  return w && w.coverage < 0.9 ? `${src} (${Math.round(w.coverage * 12)} of 12 h available)` : src;
}

/** Prefer the NWS grid's window total when it covers most of the 12 h, else the model's. */
function windowAmount(gridW, omW, omWhat) {
  const pick = (w, name) => (w ? { amount: w.amount, src: windowLabel(name, w) } : null);
  const omName = omWhat ? `${OM} (${omWhat})` : OM;
  if (gridW && gridW.coverage >= 0.75) return pick(gridW, GRID);
  if (omW && omW.coverage >= 0.75) return pick(omW, omName);
  return pick(gridW, GRID) || pick(omW, omName);
}

/** Model precipitation that falls as freezing rain or drizzle (WMO codes 56, 57, 66, 67) between t0 and t1. */
function omFreezingSumBetween(om, t0, t1) {
  if (!om || !om.precipitation || !om.weather_code) return null;
  let sum = 0, n = 0;
  if (om.index && t0 % HOUR === 0 && t1 % HOUR === 0) {
    for (let t = t0 + HOUR; t <= t1; t += HOUR) {
      const i = om.index.get(t);
      if (i === undefined || om.precipitation[i] == null) continue;
      n++;
      if ([56, 57, 66, 67].includes(om.weather_code[i])) sum += om.precipitation[i];
    }
    return n ? { amount: sum, coverage: n / ((t1 - t0) / HOUR) } : null;
  }
  for (let i = 0; i < om.times.length; i++) {
    const end = om.times[i], start = end - HOUR;
    if (start < t0 || end > t1 || om.precipitation[i] == null) continue;
    n++;
    if ([56, 57, 66, 67].includes(om.weather_code[i])) sum += om.precipitation[i];
  }
  return n ? { amount: sum, coverage: n / ((t1 - t0) / HOUR) } : null;
}

/** Conditions at time t from forecast sources only (used for the 7-day outlook). */
export function forecastConditions(snap, t, span = HOUR) {
  const { grid, om, aq } = snap;
  const src = {};
  const set = (key, pair) => { src[key] = pair[1]; return pair[0]; };
  const omT = omValueAt(om, 'temperature_2m', t);
  const omRH = omValueAt(om, 'relative_humidity_2m', t);
  const omW = omValueAt(om, 'wind_speed_10m', t);

  const tempF = set('tempF', first([gridValueAt(grid, 'temperature', t), GRID], [omT, OM]));
  const dewPointF = set('dewPointF', first([gridValueAt(grid, 'dewpoint', t), GRID], [omValueAt(om, 'dew_point_2m', t), OM]));
  const windMph = set('windMph', first([gridValueAt(grid, 'windSpeed', t), GRID], [omW, OM]));
  let gustMph = set('gustMph', first([gridValueAt(grid, 'windGust', t), GRID], [omValueAt(om, 'wind_gusts_10m', t), OM]));
  if (gustMph != null && windMph != null && gustMph < windMph) gustMph = windMph;
  const feels = set('feelsLikeF', first(
    [gridValueAt(grid, 'apparentTemperature', t), GRID],
    [omT != null ? feelsLikeF(omT, omRH, omW) : null, OM],
  ));
  // Model visibility is only trusted for the first 2 days: further out it shows
  // near-zero visibility in light snow and invents fog (see METHODOLOGY.md §5).
  // It is read at the end of the hour, where the model stamps that hour's precipitation and
  // weather type, so a snow burst's snow and its whiteout land in the same hour.
  const modelVisOk = t - (snap.fetchedAt ?? t) <= MODEL_VISIBILITY_HOURS * HOUR;
  let visibilityMi = set('visibilityMi', first([gridValueAt(grid, 'visibility', t), GRID], [modelVisOk ? omHourEndingValue(om, 'visibility', t) : null, OM]));
  const skyPct = set('skyPct', first([gridValueAt(grid, 'skyCover', t), GRID], [omValueAt(om, 'cloud_cover', t), OM]));

  const gw = gridWeatherAt(grid, t);
  const precipRateIn = set('precipRateIn', first(
    [gridRateAt(grid, 'quantitativePrecipitation', t), GRID],
    [omHourEndingValue(om, 'precipitation', t), OM],
  ));
  // The model's low visibility can come from rain or snow the NWS forecast doesn't have:
  // the app would then score a whiteout in an hour it scores as dry. Where the NWS says
  // nothing falls and the model's own precipitation is behind its low visibility, that
  // visibility isn't used (the hour's visibility is then "not forecast").
  if (src.visibilityMi === OM && visibilityMi != null && visibilityMi < MODEL_VIS_CHECK_MI
    && src.precipRateIn === GRID && precipRateIn === 0 && omHourEndingValue(om, 'precipitation', t) > 0) {
    visibilityMi = null;
    src.visibilityMi = null;
    src.visibilityDropped = true;
  }
  let precipTypes = gw.types;
  src.precipTypes = gw.types.length ? GRID : null;
  if (!precipTypes.length) {
    // The model's weather code describes the hour ending at its stamp, like its precipitation,
    // so the type is read from the same hour as the amount (they were an hour apart before v40).
    const type = precipTypeFromWmo(omHourEndingValue(om, 'weather_code', t));
    precipTypes = type ? [type] : [];
    src.precipTypes = type ? OM : null;
  }

  let thunderPct = gridValueAt(grid, 'probabilityOfThunder', t);
  src.thunderPct = thunderPct != null ? GRID : null;
  if (thunderPct == null && grid) {
    thunderPct = gw.thunder ? gridValueAt(grid, 'probabilityOfPrecipitation', t) ?? 50 : 0;
    src.thunderPct = `${GRID} (forecast wording)`;
  }
  if (thunderPct == null && om) {
    const code = omHourEndingValue(om, 'weather_code', t);
    if (code != null) { thunderPct = code >= 95 ? 100 : 0; src.thunderPct = `${OM} (storm yes/no)`; }
  }

  // 12-hour accumulations. NWS only forecasts amounts ~3 days out, so past that
  // (or where it covers too little of the window) use the model.
  // The Impact counts snow and ice that has fallen: the 12 hours up to the end of
  // this hour. A window centred on now looked 6 hours ahead, so hours read
  // "Winter Storm Warning–level snow" before any snow fell. The Anomaly keeps
  // the centred window, because its 30-year normals are built that way.
  const a0 = t - 11 * HOUR, a1 = t + HOUR;   // last 12 h, this hour included
  const c0 = t - 6 * HOUR, c1 = t + 6 * HOUR; // centred (Anomaly)
  const ice = windowAmount(gridAmountBetween(grid, 'iceAccumulation', a0, a1), omFreezingSumBetween(om, a0, a1), 'freezing-rain amount');
  const snow = windowAmount(gridAmountBetween(grid, 'snowfallAmount', a0, a1), omSumBetween(om, 'snowfall', a0, a1));
  const snowC = windowAmount(gridAmountBetween(grid, 'snowfallAmount', c0, c1), omSumBetween(om, 'snowfall', c0, c1));
  const pcp = windowAmount(gridAmountBetween(grid, 'quantitativePrecipitation', c0, c1), omSumBetween(om, 'precipitation', c0, c1));
  const ice12hIn = ice?.amount ?? null;
  src.ice12hIn = ice?.src ?? null;
  const snow12hIn = snow?.amount ?? null;
  src.snow12hIn = snow?.src ?? null;
  const precip12hIn = pcp?.amount ?? null;
  src.precip12hIn = pcp?.src ?? null;
  const snow12hCentredIn = snowC?.amount ?? null;
  src.snow12hCentred = snowC?.src ?? null;

  // Fix 4: past the model's trusted range (and in archives without visibility),
  // estimate visibility from what is falling, by the NWS intensity definitions.
  if (visibilityMi == null) {
    const est = visibilityFromPrecip(precipRateIn, precipTypes, tempF);
    if (est != null) { visibilityMi = est; src.visibilityMi = ESTIMATED_VIS; }
  }

  // Hail: the largest size stated by an NWS alert in effect at this hour.
  const hz = hailFromAlerts(snap.alerts, t, 'NWS alerts', span);
  const hailIn = hz.size;
  src.hailIn = hz.src;

  const aqi = set('aqi', first([omValueAt(aq?.series, 'us_aqi', t), AQ]));
  const uvIndex = set('uvIndex', first([omValueAt(aq?.series, 'uv_index', t), AQ]));
  const pNow = omValueAt(om, 'pressure_msl', t), pThen = omValueAt(om, 'pressure_msl', t - 3 * HOUR);
  const pressureChange3hMb = set('pressureChange3hMb', first([pNow != null && pThen != null ? pNow - pThen : null, OM]));

  return {
    conditions: {
      tempF, dewPointF, windMph, gustMph, feelsLikeF: feels, visibilityMi, skyPct, precipRateIn,
      precipTypes, thunderPct, hailIn, ice12hIn, snow12hIn, aqi, uvIndex, pressureChange3hMb, alerts: snap.alerts || [],
    },
    extra: { precip12hIn, snow12hCentredIn },
    src,
  };
}

const MODEL_VIS_CHECK_MI = 5; // the Visibility factor's onset: above it nothing is scored anyway
const ESTIMATED_VIS = 'estimated from the precipitation rate (NWS intensity definitions)';

/**
 * Visibility estimated from precipitation when no forecast of it is used. Snow
 * and sleet by the NWS snowfall-intensity definitions (heavy: ¼ mi or less,
 * moderate: ½ mi, light: more than ½ mi) at the liquid rates the app uses for
 * those intensities (0.10, 0.05, 0.02 in/hr); rain by typical visibilities in
 * heavy (1–2 mi) and moderate rain. Null when nothing is falling: fog can't be
 * estimated this way, so it stays "not forecast".
 */
export function visibilityFromPrecip(rateIn, types, tempF) {
  if (!(rateIn > 0)) return null;
  // A rain/snow mix: the lower of what its snow share and the whole amount as rain give.
  const share = mixSnowShare(types, tempF);
  if (share != null) {
    const rain = visibilityFromPrecip(rateIn, ['rain'], tempF);
    return share > 0 ? Math.min(rain, visibilityFromPrecip(rateIn * share, ['snow'], tempF)) : rain;
  }
  const t = types || [];
  const frozen = t.includes('snow') || t.includes('sleet') || (!t.length && tempF != null && tempF <= 34);
  if (frozen) return rateIn >= 0.1 ? 0.25 : rateIn >= 0.05 ? 0.5 : rateIn >= 0.02 ? 1 : 2.5;
  return rateIn >= 0.3 ? 1.5 : rateIn >= 0.1 ? 3 : 6;
}

/** Largest hail size stated by an alert in effect at t: { size, src }. Size 0 when none; null when alerts are unknown. */
function hailFromAlerts(alerts, t, what = 'NWS alerts', span = HOUR) {
  if (!alerts) return { size: null, src: null };
  let best = { size: 0, src: `${what} (none expects hail)` };
  for (const a of alerts) {
    if (a.maxHailSizeIn > best.size && alertActiveAt(a, t, span)) best = { size: a.maxHailSizeIn, src: `${a.event} (expects hail up to ${a.maxHailSizeIn} in)`, event: a.event };
  }
  return best;
}

/**
 * Hail in a past hour. A warning's "up to" size is a forecast for the storm,
 * anywhere in its polygon, and many places under it see no hail at all.
 * Looking back we can check: the warning's size counts only when hail was
 * confirmed in that hour, by the station or by a hail report within the hail
 * reach of the storm reports (5 mi). When it was, a confirmed report bigger
 * than the warning's size wins: the storm beat the forecast. With no storm
 * report data the warning's size counts, as it does live. A station's own hail
 * report always counts.
 * @param {{size:number|null, src:string|null, event?:string}} warned  hailFromAlerts for the hour
 * @param {{size:number, src:string}|null} station  stationHail for the hour
 * @param {object[]|undefined} reports  storm reports for the hour (undefined: not looked up)
 */
export function pastHail(warned, station, reports) {
  const reach = STORM_REPORTS.kinds.hail.radiusMi;
  const known = Array.isArray(reports);
  let report = null; // the biggest hail report within reach
  for (const r of known ? reports : []) {
    if (r.kind !== 'hail' || r.distanceMi == null || r.distanceMi > reach) continue;
    const size = r.magnitude ?? HAIL.unsizedReportIn;
    if (!report || size > report.size) report = { size, r };
  }
  const said = report ? `hail ${fmt(report.size, Number.isInteger(report.size) ? 0 : 2)} in reported ${fmt(report.r.distanceMi, Number.isInteger(report.r.distanceMi) ? 0 : 1)} mi${report.r.dir ? ` ${report.r.dir}` : ''}` : null;
  let best = { size: warned.size, src: warned.src };
  if (warned.size > 0) {
    const by = station ? station.src.replace(/ reports /, ' reported ') : said;
    if (!known && !station) best = { size: warned.size, src: `${warned.src}; storm reports could not be checked, so its size counts` };
    else if (!station && !report) best = { size: 0, src: `${warned.event} expected hail up to ${warned.size} in, but none was reported within ${reach} mi or at the station, so it counts as 0` };
    else if (report && report.size > warned.size) best = { size: report.size, src: `${said[0].toUpperCase()}${said.slice(1)}, bigger than the ${warned.event}'s ${warned.size} in` };
    else best = { size: warned.size, src: `${warned.src}, confirmed: ${by}` };
  }
  if (station && station.size > (best.size ?? -1)) best = station;
  return best;
}

/** A station's hail report → { size, src }: its measured size, else penny size (small hail: below the onset). Null when none. */
function stationHail(hail, sizeIn, label) {
  if (!hail) return null;
  const size = sizeIn ?? (hail === 'small' ? 0.25 : HAIL.unsizedReportIn);
  return {
    size,
    src: sizeIn != null ? `${label} reports ${size} in hail`
      : hail === 'small' ? `${label} reports small hail` : `${label} reports hail, size not given (counted as ¾ in)`,
  };
}

/** Use this hail size if it is the largest so far. */
function takeHail(c, src, h) {
  if (h && h.size != null && (c.hailIn == null || h.size > c.hailIn)) { c.hailIn = h.size; src.hailIn = h.src; }
}

/** Conditions right now: the forecast for this hour, overridden by a fresh station report where one exists. */
export function currentConditions(snap, now) {
  const base = forecastConditions(snap, now, 0);
  const c = { ...base.conditions };
  const src = { ...base.src };
  let precip12hIn = base.extra.precip12hIn;

  // Current-hour AQ/UV: prefer the API's "current" block.
  if (snap.aq?.current) {
    if (snap.aq.current.aqi != null) { c.aqi = snap.aq.current.aqi; src.aqi = AQ; }
    if (snap.aq.current.uv != null) { c.uvIndex = snap.aq.current.uv; src.uvIndex = AQ; }
  }
  // ...but what the nearest monitors measure beats the model.
  const aqNow = measuredAqiNow(snap, now);
  if (aqNow) { c.aqi = aqNow.aqi; src.aqi = aqiSource(aqNow, 'hour'); }

  const obs = snap.obs && now - snap.obs.time <= FRESH_OBS_MS ? snap.obs : null;
  if (obs) {
    const label = `Station ${snap.station.id} (${ageText(now - obs.time)})`;
    // latest non-null value within the freshness window
    const ob = (field) => {
      for (const o of snap.obsList) {
        if (now - o.time > FRESH_OBS_MS) break;
        if (o[field] != null) return o[field];
      }
      return null;
    };
    const take = (key, v) => { if (v != null && Number.isFinite(v)) { c[key] = v; src[key] = label; } };
    take('tempF', ob('tempF'));
    take('dewPointF', ob('dewPointF'));
    take('windMph', ob('windMph'));
    // A fresh report with no gust group means no gusts worth reporting: gusts are the steady
    // wind (as for past days), not the forecast's gusts.
    if (obs.gustMph != null) take('gustMph', obs.gustMph);
    else if (src.windMph === label && c.windMph != null) { c.gustMph = c.windMph; src.gustMph = `${label} (no gusts reported)`; }
    if (c.gustMph != null && c.windMph != null && c.gustMph < c.windMph) c.gustMph = c.windMph;
    take('visibilityMi', ob('visibilityMi'));
    if (src.skyPct !== GRID) take('skyPct', ob('skyPct')); // grid first, then the station's cloud layers
    if (src.tempF === label) {
      const rh = ob('rh') ?? (c.dewPointF != null ? rhFromDewPoint(c.tempF, c.dewPointF) : null);
      c.feelsLikeF = feelsLikeF(c.tempF, rh, c.windMph);
      src.feelsLikeF = `${label}, NWS wind-chill/heat-index formula`;
    }
    // Precipitation: a fresh report with nothing falling and an empty gauge means it is dry
    // now, whatever the forecast's block average says. Otherwise a report of precipitation
    // falling beats the forecast's rate.
    if (!obs.precipTypes.length && !(obs.impliedRateIn > 0) && !(obs.precipLastHourIn > 0)) {
      c.precipRateIn = 0; c.precipTypes = []; src.precipRateIn = `${label} reports nothing falling`; src.precipTypes = null;
    }
    let gauge = false;
    if (obs.precipLastHourIn != null && obs.precipLastHourIn > (c.precipRateIn ?? 0)) {
      c.precipRateIn = obs.precipLastHourIn; src.precipRateIn = `${label}, last-hour gauge`; gauge = true;
    }
    if (obs.impliedRateIn > (c.precipRateIn ?? 0)) {
      c.precipRateIn = obs.impliedRateIn; src.precipRateIn = `${label} reports "${obs.text || 'precipitation'}"`; gauge = false;
    }
    if (obs.precipTypes.length) { c.precipTypes = obs.precipTypes; src.precipTypes = label; }
    // A gauge total only counts as snow or sleet up to what the reported intensity can hold.
    if (gauge) c.precipFrozenCapIn = FROZEN_CAP_IN_HR[obs.precipIntensity || 'moderate'];
    if (obs.thunder) { c.thunderPct = 100; c.thunderNow = true; src.thunderPct = `${label} reports thunder`; }
    takeHail(c, src, stationHail(obs.hail, obs.hailSizeIn, label) ?? (c.hailIn == null ? { size: 0, src: `${label} (no hail reported)` } : null));
    const pc = pressureChange3h(snap.obsList.filter((o) => now - o.time <= 4 * HOUR));
    if (pc) { c.pressureChange3hMb = pc.change; src.pressureChange3hMb = `Station ${snap.station.id} pressure trend`; }
  }

  applyMeasuredSnow({ conditions: c, src }, snap, now);
  c.stormReports = reportsForNow(snap.stormReports, now);
  if (c.stormReports) src.stormReports = SOURCE_NAMES.stormReports;
  if (snap.roads) {
    c.roads = snap.roads;
    src.roads = [snap.roads.stations ? SOURCE_NAMES.rwis : null, snap.roads.incidents ? SOURCE_NAMES.midrive : null].filter(Boolean).join(' + ');
  }

  return {
    conditions: c,
    src,
    anomalyInputs: {
      feelsLikeF: c.feelsLikeF, dewPointF: c.dewPointF, windMph: c.windMph, gustMph: c.gustMph,
      precip12hIn, snow12hIn: base.extra.snow12hCentredIn, skyPct: c.skyPct, pressureChange3hMb: c.pressureChange3hMb,
    },
    anomalySrc: {
      feelsLikeF: src.feelsLikeF, dewPointF: src.dewPointF, windMph: src.windMph, gustMph: src.gustMph,
      precip12hIn: src.precip12hIn, snow12hIn: src.snow12hCentred, skyPct: src.skyPct, pressureChange3hMb: src.pressureChange3hMb,
    },
  };
}

/** Where a factor's value came from, given a conditions source map. */
function sourceFor(f, src) {
  let s = src[FACTOR_FIELD[f.key] ?? f.key] || null;
  if (s && f.key === 'precip' && src.precipTypes && f.value > 0) s += ` · type: ${src.precipTypes}`;
  return s;
}

/** Why a factor has no value in a forecast hour. */
function forecastGapReason(snap, key, src = null) {
  const failed = errorFor(snap, FACTOR_SOURCES[key]);
  if (!failed.startsWith('none of')) return failed;
  if (key === 'visibility' && src?.visibilityDropped) return 'Not used for this hour: the model\'s low visibility comes from rain or snow that the NWS forecast, which the app scores, doesn\'t have.';
  if (key === 'visibility') return 'Not forecast this far ahead: the model\'s visibility is only used for the first 2 days. When rain or snow is falling it is estimated from the rate; dry hours (where fog could form) stay unforecast.';
  if (key === 'airQuality' || key === 'uv') return 'Not forecast this far ahead: the air-quality and UV forecast reaches about 4 days.';
  return 'Not forecast for this hour.';
}

function errorFor(snap, sources) {
  const e = snap.errors || {};
  const msgs = [];
  for (const s of sources) {
    let m = e[s];
    if (!m && (s === 'grid' || s === 'obs') && e.nws) m = e.nws;
    if (m) msgs.push(`${SOURCE_NAMES[s]}: ${m}`);
  }
  return msgs.length ? msgs.join('; ') : 'none of its sources had a value for this time';
}

/**
 * One ensemble member's version of the forecast at hour t. The member supplies
 * what the ensemble forecasts (temperature, humidity, wind, gusts, precipitation,
 * snowfall, cloud, pressure); everything else (thunder, visibility, ice, air
 * quality, UV, alerts) stays as in the main forecast, so the spread reflects
 * the weather the members disagree about.
 */
function memberConditions(snap, det, m, t) {
  const idx = m.idx;
  const i = idx.get(t);
  if (i === undefined || m.t?.[i] == null) return null;
  const T = m.t[i], RH = m.rh?.[i], W = m.w?.[i];
  let G = m.g?.[i];
  if (G == null && W != null) {
    // Models without gusts (ICON, GEM): the member's wind × the main forecast's gust factor for this hour.
    const factor = det.windMph >= 3 && det.gustMph != null ? Math.min(2.5, Math.max(1, det.gustMph / det.windMph)) : 1.5;
    G = W * factor;
  }
  if (G != null && W != null && G < W) G = W;
  const jEnd = idx.get(t + HOUR);              // precipitation is for the hour ending at the stamp
  const rate = jEnd !== undefined ? m.p?.[jEnd] : null;
  let snow = 0, n = 0;
  for (let k = -10; k <= 1; k++) {              // the last 12 h, this hour included: [t−11h, t+1h)
    const j = idx.get(t + k * HOUR);
    if (j !== undefined && m.s?.[j] != null) { snow += m.s[j]; n++; }
  }
  const j3 = idx.get(t - 3 * HOUR);
  const dp = j3 !== undefined && m.pr?.[i] != null && m.pr?.[j3] != null ? m.pr[i] - m.pr[j3] : det.pressureChange3hMb;
  // Members don't say what type falls: keep icy types from the main forecast, otherwise go by the member's temperature.
  const icy = (det.precipTypes || []).filter((x) => x === 'freezingRain' || x === 'sleet');
  return {
    ...det,
    tempF: T, dewPointF: dewPointFromRh(T, RH) ?? det.dewPointF, feelsLikeF: feelsLikeF(T, RH, W ?? det.windMph),
    windMph: W ?? det.windMph, gustMph: G ?? det.gustMph,
    precipRateIn: rate ?? det.precipRateIn, precipTypes: icy,
    snow12hIn: n >= 8 ? snow : det.snow12hIn,
    skyPct: m.c?.[i] ?? det.skyPct, pressureChange3hMb: dp,
  };
}

/** Members' Impact scores at hour t (NaN where a member has no data). */
function memberScores(snap, det, t) {
  if (!snap.ens) return null;
  return snap.ens.members.map((m) => {
    const c = memberConditions(snap, det, m, t);
    return c ? computeImpact(c, { at: t, span: HOUR }).score : NaN;
  });
}

/**
 * How much each run counts, given which models cover the hour or day. Models
 * that don't cover it get 0. While a finer-grid model (under 25 km) covers it,
 * models count by grid detail; where none does (past the end of their
 * forecasts), the models that remain count equally, the way ranges worked
 * before version 21. Either way a model's runs share its weight.
 * @returns {{ weights: number[], byGrid: boolean, share: Map<string, number> }}
 */
export function coverageWeights(ens, covered) {
  const used = ens.models.filter((md) => covered.has(md.key));
  const byGrid = used.some((md) => md.km < REFERENCE_KM);
  const modelW = new Map(used.map((md) => [md.key, byGrid ? md.weight ?? 1 : 1]));
  const total = [...modelW.values()].reduce((a, b) => a + b, 0);
  const size = new Map(ens.models.map((md) => [md.key, md.n]));
  return {
    weights: ens.members.map((m) => (modelW.has(m.model) ? modelW.get(m.model) / size.get(m.model) : 0)),
    byGrid,
    share: new Map([...modelW].map(([k, w]) => [k, w / total])),
  };
}

/** Models with a run for every one of these hours (scores: per hour, one score per member, NaN where it has none). */
export function modelsCovering(ens, scoresByHour) {
  const covered = new Set();
  for (const md of ens.models) {
    const idx = ens.members.map((m, j) => (m.model === md.key ? j : -1)).filter((j) => j >= 0);
    if (scoresByHour.length && scoresByHour.every((ms) => ms && idx.some((j) => Number.isFinite(ms[j])))) covered.add(md.key);
  }
  return covered;
}

/** Which factor the members disagree about most at hour t (largest 10th→90th percentile spread in points). */
function mostUncertainFactor(snap, det, t, weights) {
  if (!snap.ens) return null;
  const byKey = new Map();
  snap.ens.members.forEach((m, j) => {
    if (!(weights[j] > 0)) return;
    const c = memberConditions(snap, det, m, t);
    if (!c) return;
    for (const f of computeImpact(c, { at: t, span: HOUR }).factors) {
      if (!byKey.has(f.key)) byKey.set(f.key, { label: f.label, pts: [], w: [] });
      byKey.get(f.key).pts.push(f.points);
      byKey.get(f.key).w.push(weights[j]);
    }
  });
  let best = null;
  for (const [key, { label, pts, w }] of byKey) {
    const lo = weightedPercentile(pts, w, 10), hi = weightedPercentile(pts, w, 90);
    if (hi - lo >= 1 && (!best || hi - lo > best.hi - best.lo)) best = { key, label, lo, hi };
  }
  return best;
}

/**
 * What you saw at your place on a past day, entered in the app: one hour
 * (local clock, 0–23, the hour starting then) and any of these fields. Each
 * one replaces every other source for that hour, because it is the only
 * record of your exact spot. 0 is a real entry ("no hail here"); a field left
 * blank leaves the other sources alone.
 */
export const MINE_FIELDS = [
  { key: 'hailIn', cond: 'hailIn', label: 'Largest hail', unit: 'in', step: 0.25, max: 8 },
  { key: 'gustMph', cond: 'gustMph', label: 'Strongest gust', unit: 'mph', step: 1, max: 260 },
  { key: 'rainIn', cond: 'precipRateIn', label: 'Rain in the heaviest hour', unit: 'in', step: 0.05, max: 15 },
  { key: 'snowIn', cond: 'snow12hIn', label: 'New snow', unit: 'in', step: 0.5, max: 100 },
  { key: 'iceIn', cond: 'ice12hIn', label: 'Ice on trees and wires', unit: 'in', step: 0.05, max: 4 },
];
export const MINE_SOURCE = 'You, at your place (entered in the app)';

/** A tidy entry { hour, ...fields } keeping only numbers in range, or null when no field is set. */
export function cleanMine(e) {
  if (!e) return null;
  const hour = Math.round(Number(e.hour));
  if (!(hour >= 0 && hour <= 23)) return null;
  const out = { hour };
  for (const f of MINE_FIELDS) {
    const raw = e[f.key];
    if (raw == null || raw === '') continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0 && v <= f.max) out[f.key] = v;
  }
  return Object.keys(out).length > 1 ? out : null;
}

/** Your entry → one hour's conditions (it wins over station, model, warnings and reports). */
export function applyMine(fc, e) {
  for (const f of MINE_FIELDS) {
    if (e[f.key] == null) continue;
    fc.conditions[f.cond] = e[f.key];
    fc.src[f.cond] = MINE_SOURCE;
  }
  if (e.hailIn != null && Array.isArray(fc.conditions.stormReports)) {
    // hail reports nearby describe the same stones: what fell at your place replaces them
    fc.conditions.stormReports = fc.conditions.stormReports.filter((r) => r.kind !== 'hail');
  }
  if (e.rainIn != null) {
    // a rain gauge measures rain: no snow multiplier, no cap for frozen precipitation
    fc.conditions.precipTypes = e.rainIn > 0 ? ['rain'] : [];
    fc.src.precipTypes = MINE_SOURCE;
    delete fc.conditions.precipFrozenCapIn;
  }
}

/** "2 in hail · 60 mph gust" for an entry. */
export function describeMine(e) {
  const n = (v) => String(Number(v.toFixed(2)));
  return MINE_FIELDS.filter((f) => e?.[f.key] != null).map((f) => {
    const v = e[f.key];
    if (f.key === 'hailIn') return v > 0 ? `${n(v)} in hail` : 'no hail';
    if (f.key === 'gustMph') return `${n(v)} mph gust`;
    if (f.key === 'rainIn') return v > 0 ? `${n(v)} in of rain in an hour` : 'no rain';
    if (f.key === 'snowIn') return v > 0 ? `${n(v)} in of new snow` : 'no new snow';
    return v > 0 ? `${n(v)} in of ice` : 'no ice';
  }).join(' · ');
}

/**
 * Storm reports that belong to hour [t, t+1h): events (tornado, hail, wind,
 * flooding) that happened in that hour, and totals (rain, snow, ice) reported
 * within the 12-hour window around it, matching the 12-h snow and ice windows.
 */
export function reportsForHour(reports, t) {
  if (!Array.isArray(reports)) return undefined;
  return reports.filter((r) => (r.total ? r.t >= t - 6 * HOUR && r.t < t + 6 * HOUR : r.t >= t && r.t < t + HOUR));
}

/** Storm reports for right now: events in the last 90 minutes (reports lag a little), totals in the last 6 hours. */
function reportsForNow(reports, now) {
  if (!Array.isArray(reports)) return undefined;
  return reports.filter((r) => r.t <= now && r.t >= now - (r.total ? 6 * HOUR : 1.5 * HOUR));
}

/* ------------------------------------------------------------------ */
/* Measured snow totals correct the model's snowfall                   */
/* ------------------------------------------------------------------ */

// Past hours take their snowfall from the weather model, which can miss how much a storm
// really dropped. NWS snow reports (measured totals from spotters and observers) within
// 15 miles say what fell, so the model's hourly snowfall is scaled to match them.
export const SNOW_REPORTS = {
  windowHours: 24, // a reported total is taken to cover the 24 h up to its report
  minModelIn: 0.1, // below this the model had no snowfall to scale: the total is spread over the last 12 h
  spreadHours: 12,
};
const snowFixCache = new WeakMap();

/**
 * Each measured snow total nearby, set against the model: the 24 hours it covers, what was
 * measured, what the model had in those hours, the factor between them, and its weight
 * (1 ÷ distance², so nearer reports count more).
 */
export function snowCorrections(snap) {
  const reports = snap.stormReports;
  if (!Array.isArray(reports) || !snap.om?.snowfall) return [];
  const hit = snowFixCache.get(reports);
  if (hit && hit.om === snap.om) return hit.list;
  const list = [];
  for (const r of reports) {
    if (r.kind !== 'snow' || !(r.magnitude > 0) || r.distanceMi == null || r.distanceMi > STORM_REPORTS.radiusMi) continue;
    const end = Math.ceil(r.t / HOUR) * HOUR;
    const start = end - SNOW_REPORTS.windowHours * HOUR;
    const model = omSumBetween(snap.om, 'snowfall', start, end);
    if (!model || model.coverage < 0.75) continue; // the model's record doesn't cover those hours: nothing to compare
    list.push({
      start, end, measuredIn: r.magnitude, modelIn: model.amount, distanceMi: r.distanceMi,
      weight: 1 / Math.max(1, r.distanceMi) ** 2,
      factor: model.amount >= SNOW_REPORTS.minModelIn ? r.magnitude / model.amount : null,
    });
  }
  snowFixCache.set(reports, { om: snap.om, list });
  return list;
}

/**
 * The model's snowfall for the hour ending at `end`, corrected by the measured totals that
 * cover it: scaled by their factors (averaged by weight), or, where the model had no snow
 * to scale, the measured total spread over the 12 hours before its report.
 */
function correctedHourSnow(snap, fixes, end) {
  const base = omValueAt(snap.om, 'snowfall', end) ?? 0;
  const cover = fixes.filter((f) => end > f.start && end <= f.end);
  if (!cover.length) return base;
  let w = 0, v = 0;
  for (const f of cover) {
    w += f.weight;
    v += f.weight * (f.factor != null ? base * f.factor : end > f.end - SNOW_REPORTS.spreadHours * HOUR ? f.measuredIn / SNOW_REPORTS.spreadHours : 0);
  }
  return v / w;
}

/**
 * Snow in the 12 hours up to the end of hour t with the measured totals applied, or null
 * when no measured total covers any of those hours: { amount, src }.
 */
export function measuredSnow12h(snap, t) {
  const fixes = snowCorrections(snap);
  if (!fixes.length) return null;
  const h = Math.floor(t / HOUR) * HOUR;
  const a0 = h - 11 * HOUR, a1 = h + HOUR;
  const used = fixes.filter((f) => f.start < a1 && f.end > a0);
  if (!used.length) return null;
  let sum = 0;
  for (let end = a0 + HOUR; end <= a1; end += HOUR) sum += correctedHourSnow(snap, used, end);
  const w = used.reduce((x, f) => x + f.weight, 0);
  const measured = used.reduce((x, f) => x + f.weight * f.measuredIn, 0) / w;
  const model = used.reduce((x, f) => x + f.weight * f.modelIn, 0) / w;
  return {
    amount: sum,
    src: `Snow reports within ${STORM_REPORTS.radiusMi} mi: ${fmt(measured, 1)} in measured (${used.length} report${used.length > 1 ? 's' : ''}, nearer ones counting more); the model had ${fmt(model, 1)} in, so its snowfall is scaled to match`,
  };
}

/** Put the measured snow into an hour's conditions (past hours and right now). */
function applyMeasuredSnow(fc, snap, t) {
  const ms = measuredSnow12h(snap, t);
  if (!ms) return;
  fc.conditions.snow12hIn = ms.amount;
  fc.src.snow12hIn = ms.src;
}

/** Conditions for a whole hour as history sees them: the forecast/model, with the station's measurements on top. */
function hourConditions(snap, t) {
  const fc = forecastConditions(snap, t);
  const ob = snap.pastObs?.get(t);
  if (ob) applyPastObs(fc, ob, snap.pastObs.get(t - 3 * HOUR), 'Station (measured)');
  return fc.conditions;
}

/**
 * How many hours in a row (this one included) have blizzard conditions: 0 if this hour
 * doesn't, otherwise 1 plus the neighbouring hours that do, looking up to 2 hours each
 * way. A Blizzard Warning needs 3 (scoring.js BLIZZARD_HOURS).
 */
export function blizzardRun(snap, t, c) {
  if (!blizzardHour(c)) return 0;
  const h = Math.floor(t / HOUR) * HOUR;
  let run = 1;
  for (const step of [-HOUR, HOUR]) {
    for (let k = 1; k < BLIZZARD_HOURS; k++) {
      if (!blizzardHour(hourConditions(snap, h + k * step))) break;
      run++;
    }
  }
  return run;
}

/** Keep only what the screen shows from a factor row (stored reports stay small). */
function slimFactor(f, src, reason) {
  return {
    key: f.key, label: f.label, weight: f.weight, combo: f.combo || undefined, extra: f.extra || undefined, missing: f.missing,
    points: f.points, s: f.s, display: f.display, scaleNote: f.scaleNote,
    // the numbers "Show the math" needs
    value: f.value, onset: f.onset, reference: f.reference, multiplier: f.multiplier, precipType: f.precipType,
    precipIn: f.precipIn, asRainIn: f.asRainIn, precipTerms: f.precipTerms,
    hailIn: f.hailIn, speedMph: f.speedMph, a: f.a, b: f.b, bDetail: f.bDetail, reports: f.reports, roadDetail: f.roadDetail,
    source: f.missing ? undefined : sourceFor(f, src) || undefined,
    reason: f.missing ? (f.combo ? f.reason : reason(f.key)) : undefined,
  };
}

export const dayKeyOf = (t, tz) => { const p = localParts(t, tz); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };

/**
 * Rebuild each of the last 30 days hour by hour from the model's record of the
 * past (Open-Meteo past days) and past air quality, scored with the same
 * formula. Past alerts aren't available, so history has no alert floors.
 */
/**
 * Lay what the station measured in hour t over the model's conditions: the
 * station wins for everything it reports. No gust reported means no gusts.
 * Measured "no rain" beats the model's rain; a station without a rain gauge
 * leaves the model's amount.
 */
function applyPastObs(fc, ob, prevOb, label) {
  const c = fc.conditions, src = fc.src;
  const take = (key, v) => { if (v != null && Number.isFinite(v)) { c[key] = v; src[key] = label; } };
  take('tempF', ob.tempF);
  take('dewPointF', ob.dewPointF);
  take('windMph', ob.windMph);
  if (ob.windMph != null) take('gustMph', Math.max(ob.gustMph ?? ob.windMph, ob.windMph));
  take('visibilityMi', ob.visibilityMi);
  take('skyPct', ob.skyPct);
  if (src.tempF === label) {
    const rh = ob.rh ?? (c.dewPointF != null ? rhFromDewPoint(c.tempF, c.dewPointF) : null);
    c.feelsLikeF = feelsLikeF(c.tempF, rh, c.windMph);
    src.feelsLikeF = `${label}, NWS wind-chill/heat-index formula`;
  }
  if (ob.precipIn != null) {
    // Two readings of the hour: the gauge total, scored as what the station
    // reported falling with it (snow or sleet only up to what that intensity can
    // hold, the rest as rain), and each report's typical rate for its type. The
    // more severe one counts, so a gauge total is never scored with the
    // multiplier of something reported at another moment in the hour.
    const gauge = {
      tempF: c.tempF, precipRateIn: ob.precipIn,
      precipTypes: ob.gaugeIntensity ? ob.gaugeTypes : ob.types || [],
      precipFrozenCapIn: FROZEN_CAP_IN_HR[ob.gaugeIntensity || ob.intensity || 'moderate'],
    };
    const reported = { tempF: c.tempF, precipRateIn: ob.impliedRateIn || 0, precipTypes: ob.types || [] };
    const useGauge = precipParts(gauge).value >= precipParts(reported).value;
    const pick = useGauge ? gauge : reported;
    c.precipRateIn = pick.precipRateIn;
    c.precipTypes = pick.precipTypes;
    c.precipFrozenCapIn = useGauge ? gauge.precipFrozenCapIn : undefined;
    src.precipRateIn = `${label}, ${useGauge ? 'rain gauge' : 'reported intensity'}`;
    if (pick.precipTypes.length) src.precipTypes = label;
  } else {
    if (ob.impliedRateIn > (c.precipRateIn ?? 0)) {
      c.precipRateIn = ob.impliedRateIn;
      src.precipRateIn = `${label}, reported intensity`;
    }
    if (ob.types?.length) { c.precipTypes = ob.types; src.precipTypes = label; }
  }
  if (ob.thunder) { c.thunderPct = 100; src.thunderPct = `${label} reported thunder`; }
  if (ob.pressureMb != null && prevOb?.pressureMb != null) {
    c.pressureChange3hMb = ob.pressureMb - prevOb.pressureMb;
    src.pressureChange3hMb = `${label} pressure trend`;
  }
}

/**
 * Score every hour from fromT to toT with the same formula and summarise each
 * local day: peak (with full breakdown), low, day average, hours per band, and
 * a compact hourly record. Used for history and for looking up any past date.
 * Days with fewer than minHours scored hours are dropped.
 */
export function scoreDays(snap, tz, fromT, toT, { reason = () => 'No record for this hour.', beforeDay = null, minHours = 20 } = {}) {
  const days = new Map();
  const obsLabel = snap.pastObsStation ? `Station ${snap.pastObsStation} (measured)` : 'Station (measured)';
  for (let t = Math.ceil(fromT / HOUR) * HOUR; t < toT; t += HOUR) {
    const day = dayKeyOf(t, tz);
    if (beforeDay && day >= beforeDay) continue;
    const fc = forecastConditions(snap, t);
    const ob = snap.pastObs?.get(t);
    if (ob) applyPastObs(fc, ob, snap.pastObs.get(t - 3 * HOUR), obsLabel);
    applyMeasuredAqi(fc, snap, t, day);
    applyMeasuredSnow(fc, snap, t); // measured snow totals nearby correct the model's snowfall
    fc.conditions.alerts = snap.pastAlerts || []; // past NWS alerts set the same minimums as live ones
    const reports = reportsForHour(snap.stormReports, t);
    const st = ob ? stationHail(ob.hail, null, obsLabel) : null;
    if (snap.pastAlerts) {
      // looking back: a warning's hail counts only where hail was confirmed (pastHail)
      const hz = pastHail(hailFromAlerts(snap.pastAlerts, t, 'Past NWS alerts'), st, reports);
      fc.conditions.hailIn = hz.size; fc.src.hailIn = hz.src;
    } else if (st) takeHail(fc.conditions, fc.src, st);
    fc.conditions.stormReports = reports;
    if (fc.conditions.stormReports) fc.src.stormReports = SOURCE_NAMES.stormReports;
    // what you entered for your place wins for its hour
    const mine = snap.mine?.[day];
    const mineHour = mine != null && localParts(t, tz).h === mine.hour;
    if (mineHour) applyMine(fc, mine);
    fc.conditions.blizzardRunHours = blizzardRun(snap, t, fc.conditions);
    const r = computeImpact(fc.conditions, { at: t, span: HOUR });
    if (r.missing.includes('thermal')) continue; // no data for this hour
    if (!days.has(day)) days.set(day, { day, n: 0, sum: 0, counts: {}, peak: null, low: null, hourly: [], first: t, measured: 0 });
    const d = days.get(day);
    d.n++;
    d.sum += r.score;
    d.last = t;
    if (ob) d.measured++;
    if (mineHour) d.mine = mine;
    // Compact hourly record (for zooming into a day): time, score, band, top 3 factors as [key, points].
    d.hourly.push({
      t, s: Math.round(r.score * 10) / 10, b: r.band.key,
      top: r.factors.filter((f) => f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3)
        .map((f) => [f.key, Math.round(f.points * 10) / 10]),
      ...(r.floorApplied ? { f: r.floor.alert.event } : {}),
    });
    d.counts[r.band.key] = (d.counts[r.band.key] || 0) + 1;
    if (!d.peak || r.score > d.peak.r.score) d.peak = { t, r, fc };
    if (!d.low || r.score < d.low.score) d.low = { t, score: r.score, band: r.band.key };
  }
  return [...days.values()].filter((d) => d.n >= minHours).map((d) => ({
    day: d.day, hours: d.n, counts: d.counts, measuredHours: d.measured,
    avg: dayAverage(d.sum, d.n), // every hour's score added up ÷ the number of hours (24 on a whole day)
    // NWS watches, warnings and advisories that covered any part of the day
    alerts: (snap.pastAlerts || []).filter((a) => Date.parse(a.onset) < d.last + HOUR && Date.parse(a.ends) > d.first)
      .map((a) => ({ event: a.event, onset: a.onset, ends: a.ends })),
    // storm reports within the radius during the day (what actually happened)
    reports: (snap.stormReports || []).filter((rp) => rp.t >= d.first && rp.t < d.last + HOUR)
      .map((rp) => ({ t: rp.t, kind: rp.kind, typetext: rp.typetext, magnitude: rp.magnitude, ef: rp.ef, distanceMi: rp.distanceMi, dir: rp.dir, place: rp.place })),
    peak: {
      t: d.peak.t, hour: localParts(d.peak.t, tz).h, score: d.peak.r.score, raw: d.peak.r.raw, band: d.peak.r.band.key,
      floor: d.peak.r.floorApplied ? { floor: d.peak.r.floor.floor, event: d.peak.r.floor.alert.event, lifted: d.peak.r.floor.lifted } : null,
      factors: d.peak.r.factors.map((f) => slimFactor(f, d.peak.fc.src, reason)),
    },
    low: { t: d.low.t, hour: localParts(d.low.t, tz).h, score: d.low.score, band: d.low.band },
    hourly: d.hourly,
    ...(d.mine ? { mine: d.mine } : {}), // what you entered for your place, if it counted
  }));
}

/**
 * The latest measured AQI (AirNow monitors) whose hour ended no more than
 * AQ_NOW_MAX_AGE_H hours ago, or null.
 */
export function measuredAqiNow(snap, now) {
  if (!snap.aqHourly?.size) return null;
  let best = null, bestT = -Infinity;
  for (const [t, r] of snap.aqHourly) {
    if (t <= now && t > bestT && now - (t + HOUR) <= AQ_NOW_MAX_AGE_H * HOUR) { best = r; bestT = t; }
  }
  return best ? { ...best, t: bestT } : null;
}

/**
 * A past hour's measured AQI: the monitors' reading for that hour if AirNow
 * still has it (the last ~26 h), else the day's official daily AQI. Measured
 * values replace the model's, which badly undersells wildfire smoke.
 */
function applyMeasuredAqi(fc, snap, t, day) {
  const h = snap.aqHourly?.get(t);
  const d = h ? null : snap.aqDaily?.get(day);
  const m = h || d;
  if (!m) return;
  fc.conditions.aqi = m.aqi;
  fc.src.aqi = aqiSource(m, h ? 'hour' : 'day');
}

/**
 * The forecast's first hours start from what is measured now and ease to the
 * model's forecast over 12 hours: AQI = model + w × (measured now − model),
 * w = 1 − hours ahead ÷ 12, only when the measurement is higher. Smoke that is
 * already here doesn't vanish at the next hour because the model missed it,
 * while smoke the model expects to arrive is kept.
 */
export const AQ_PERSIST_HOURS = 12;
export function persistMeasuredAqi(c, src, aqNow, hoursAhead) {
  if (!aqNow || !(hoursAhead < AQ_PERSIST_HOURS)) return;
  const model = c.aqi ?? 0;
  if (!(aqNow.aqi > model)) return;
  const w = 1 - hoursAhead / AQ_PERSIST_HOURS;
  c.aqi = model + w * (aqNow.aqi - model);
  src.aqi = `measured now (${aqNow.site}, AQI ${Math.round(aqNow.aqi)}) easing to the forecast over ${AQ_PERSIST_HOURS} h`;
}

/**
 * The day average: all of a day's hourly scores added up and divided by how
 * many there are (24 on a whole day). It sits beside the peak and changes no
 * score: a day of dense morning fog and calm afternoon peaks high but averages
 * low, while a day rough from start to finish averages close to its peak.
 */
export function dayAverage(sum, hours) {
  return hours > 0 ? sum / hours : null;
}

/**
 * Today's whole hours before the current one, scored the way history is
 * (station measurements over the model's record of the past), for today's
 * day average. [{ t, s }], oldest first.
 */
function todaySoFar(snap, now, tz) {
  const h0 = Math.floor(now / HOUR) * HOUR;
  const today = dayKeyOf(now, tz);
  let first = h0;
  while (first - HOUR > h0 - 25 * HOUR && dayKeyOf(first - HOUR, tz) === today) first -= HOUR;
  if (first === h0) return [];
  // earlier hours fall under the alerts in effect now as well as the archived ones
  const alerts = [...(snap.pastAlerts || []), ...(snap.alerts || [])];
  const d = scoreDays({ ...snap, pastAlerts: alerts }, tz, first, h0, { minHours: 1 })[0];
  return d ? d.hourly.map((x) => ({ t: x.t, s: x.s })) : [];
}

/**
 * Each day's average over the hours the app has for it: today's earlier hours,
 * the current hour (now) and the forecast hours. [{ day, avg, sum, hours, pastHours }]
 */
function dayAverages(past, nowScore, nowDay, hourly) {
  const by = new Map();
  const add = (day, s, isPast = false) => {
    const a = by.get(day) || { day, sum: 0, hours: 0, pastHours: 0 };
    a.sum += s; a.hours++; if (isPast) a.pastHours++;
    by.set(day, a);
  };
  for (const x of past) add(nowDay, x.s, true);
  if (Number.isFinite(nowScore)) add(nowDay, nowScore);
  for (const x of hourly) add(x.day, x.score);
  return [...by.values()].map((a) => ({ ...a, avg: dayAverage(a.sum, a.hours) }));
}

/**
 * Rebuild the past days the snapshot covers from the model's record of the
 * past (Open-Meteo past days) and past air quality. Past alerts aren't
 * available, so history has no alert floors.
 */
function buildHistory(snap, now, tz) {
  if (!snap.om) return [];
  const h0 = Math.floor(now / HOUR) * HOUR;
  // Every past hour the snapshot has (3 days on a normal refresh, up to 92 when filling gaps).
  const first = Math.max(snap.om.times[0], h0 - 93 * 24 * HOUR);
  const reason = (key) => {
    const failed = errorFor(snap, FACTOR_SOURCES[key]);
    return failed.startsWith('none of') ? 'No record for this hour.' : failed;
  };
  return scoreDays(snap, tz, first, h0, { reason, beforeDay: dayKeyOf(now, tz) });
}

/**
 * Build everything the screen needs. Plain JSON (safe to store for offline use).
 */
export function buildReport(snap, now = Date.now()) {
  const cur = currentConditions(snap, now);
  cur.conditions.blizzardRunHours = blizzardRun(snap, now, cur.conditions);
  const impact = computeImpact(cur.conditions, { at: now });
  for (const f of impact.factors) {
    f.source = sourceFor(f, cur.src);
    if (f.missing && !f.combo) f.reason = errorFor(snap, FACTOR_SOURCES[f.key]);
  }

  // Anomaly
  const tz = snap.timeZone;
  const lp = localParts(now, tz);
  let anomaly;
  if (snap.climo) {
    const stats = snap.climo.statsFor(lp.m, lp.d, lp.h);
    anomaly = computeAnomaly(cur.anomalyInputs, stats);
    for (const r of anomaly.factors) r.source = cur.anomalySrc[r.key] || null;
    anomaly.climoPeriod = `${snap.climo.firstYear}–${snap.climo.lastYear}`;
    anomaly.climoYears = snap.climo.yearsLoaded.length;
    anomaly.climoFromCache = !!snap.climo.fromCache;
  } else {
    anomaly = { score: null, band: null, factors: [], missing: [], error: snap.errors?.climo || 'climatology not loaded' };
  }
  anomaly.noClimatology = NO_CLIMATOLOGY;
  anomaly.localHour = lp.h;

  // 7-day outlook (next 168 whole hours)
  const h0 = Math.floor(now / HOUR) * HOUR;
  const hourly = [];
  const dayPeak = new Map(); // day -> { t, r, fc, hours: [index] } of its highest-scoring forecast hour
  const membersByHour = [];
  const aqNow = measuredAqiNow(snap, now);
  for (let i = 1; i <= OUTLOOK_HOURS; i++) {
    const t = h0 + i * HOUR;
    const fc = forecastConditions(snap, t);
    persistMeasuredAqi(fc.conditions, fc.src, aqNow, (t - now) / HOUR);
    fc.conditions.blizzardRunHours = blizzardRun(snap, t, fc.conditions);
    const r = computeImpact(fc.conditions, { at: t, span: HOUR });
    const ms = memberScores(snap, fc.conditions, t);
    membersByHour.push(ms);
    const range = ms ? likelyRange(r.score, ms, coverageWeights(snap.ens, modelsCovering(snap.ens, [ms])).weights) : null;
    const top = r.factors.filter((f) => f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3)
      .map((f) => ({ key: f.key, label: f.label, points: f.points }));
    const lp2 = localParts(t, tz);
    hourly.push({
      t, hour: lp2.h, day: `${lp2.y}-${String(lp2.m).padStart(2, '0')}-${String(lp2.d).padStart(2, '0')}`,
      score: r.score, raw: r.raw, band: r.band.key,
      floor: r.floorApplied ? { level: r.floor.level, event: r.floor.alert.event } : null,
      missing: r.missing, top,
      ...(fc.src.visibilityMi === ESTIMATED_VIS ? { estimated: ['visibility'] } : {}),
      ...(range ? { lo: range.lo, hi: range.hi, pm: range.plusMinus } : {}),
    });
    const day = hourly[hourly.length - 1].day;
    if (!dayPeak.has(day)) dayPeak.set(day, { t, r, fc, hours: [] });
    const dp = dayPeak.get(day);
    dp.hours.push(i - 1);
    if (r.score > dp.r.score) Object.assign(dp, { t, r, fc });
  }

  // Full breakdown of each day's peak hour, so the app can explain the day's score.
  const days = [...dayPeak.entries()].map(([day, { t, r, fc, hours }]) => {
    // Uncertainty of the day's peak: each member's own worst hour that day.
    let range = null, driver = null, models = null, byGrid = null, leftOut = null;
    if (snap.ens) {
      // Only models whose forecast reaches every hour of the day count: a model that
      // runs out partway through would offer a worst hour from part of the day.
      const covered = modelsCovering(snap.ens, hours.map((h) => membersByHour[h]));
      const cw = coverageWeights(snap.ens, covered);
      byGrid = cw.byGrid;
      const peaks = snap.ens.members.map((m, j) => (covered.has(m.model)
        ? Math.max(...hours.map((h) => membersByHour[h]?.[j]).filter(Number.isFinite))
        : NaN));
      range = likelyRange(r.score, peaks.map((v) => (Number.isFinite(v) ? v : NaN)), cw.weights);
      if (range) range.models = covered.size;
      driver = mostUncertainFactor(snap, fc.conditions, t, cw.weights);
      // What each model says: the median of its own members' worst hour that day.
      models = snap.ens.models.filter((md) => covered.has(md.key)).map((md) => {
        const own = peaks.filter((v, j) => snap.ens.members[j].model === md.key && Number.isFinite(v));
        return own.length ? { key: md.key, label: md.label, from: md.from, km: md.km, weight: md.weight, share: cw.share.get(md.key), median: weightedPercentile(own, null, 50), n: own.length } : null;
      }).filter(Boolean).sort((a, b) => b.median - a.median);
      leftOut = snap.ens.models.filter((md) => !covered.has(md.key)).map((md) => ({ key: md.key, label: md.label, km: md.km }));
    }
    return {
      day, t, hour: localParts(t, tz).h, score: r.score, raw: r.raw, band: r.band.key,
      floor: r.floorApplied ? { floor: r.floor.floor, level: r.floor.level, event: r.floor.alert.event, lifted: r.floor.lifted } : null,
      factors: r.factors.map((f) => slimFactor(f, fc.src, (key) => forecastGapReason(snap, key, fc.src))),
      ...(range ? { range: { lo: range.lo, hi: range.hi, pm: range.plusMinus, members: range.n, models: range.models, byGrid } } : {}),
      ...(leftOut?.length ? { leftOut } : {}),
      ...(driver ? { driver } : {}),
      ...(models && models.length ? { models } : {}),
    };
  });

  const alerts = (snap.alerts || []).map((a) => ({
    event: a.event, headline: a.headline, severity: a.severity, onset: a.onset || a.effective, ends: a.ends || a.expires,
    activeNow: impactAlertActive(a, now),
    // the tags that set its minimum and hail size
    damageThreat: a.damageThreat ?? undefined, tornadoDamageThreat: a.tornadoDamageThreat ?? undefined,
    tornadoDetection: a.tornadoDetection ?? undefined, maxHailSizeIn: a.maxHailSizeIn ?? undefined,
  }));

  const sources = Object.keys(SOURCE_NAMES).filter((k) => k !== 'nws' && (!(k in ROAD_SOURCES) || snap.roadsTried?.[k] || snap.errors?.[k])).map((k) => ({
    key: k, name: SOURCE_NAMES[k],
    ok: !(snap.errors?.[k] || ((k === 'grid' || k === 'obs') && snap.errors?.nws)),
    error: snap.errors?.[k] || ((k === 'grid' || k === 'obs') ? snap.errors?.nws : null) || null,
  }));

  const past = todaySoFar(snap, now, tz);

  return {
    version: 1,
    days,
    dayAverages: dayAverages(past, impact.score, dayKeyOf(now, tz), hourly),
    todaySoFar: past,
    history: buildHistory(snap, now, tz),
    generatedAt: now,
    location: {
      lat: snap.lat, lon: snap.lon,
      label: snap.place?.city ? `${snap.place.city}, ${snap.place.state}` : `${snap.lat.toFixed(3)}, ${snap.lon.toFixed(3)}`,
      office: snap.place?.office || null, station: snap.station || null, timeZone: tz, state: snap.place?.state || null,
      nearestStation: snap.station?.id || snap.stationList?.[0]?.id || null,
      aqPrefixes: snap.aqPrefixes || [],
    },
    impact, anomaly, hourly, alerts, sources,
    roads: roadsSummary(snap.roads, cur.conditions),
    conditions: { ...cur.conditions, roads: undefined },
  };
}

function impactAlertActive(a, t) {
  const start = a.onset || a.effective, end = a.ends || a.expires;
  return !(start && t < Date.parse(start)) && !(end && t >= Date.parse(end));
}

export { IMPACT_FACTORS };
