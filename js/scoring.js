// Weather Intensity — scoring engine.
// Pure functions only (no network, no DOM) so the same code runs in the app,
// the unit tests and the live command-line check. Every number here is
// documented in METHODOLOGY.md; keep the two in sync.

import { roadsRow } from './roads.js';

/* ------------------------------------------------------------------ */
/* Core linear rule                                                    */
/* ------------------------------------------------------------------ */

/**
 * The one scaling rule every Impact factor uses:
 *   s = max(0, (value − onset) / (reference − onset))
 * s = 0 at the onset, 1 at the severe reference, and keeps rising in a
 * straight line past it. Works for "lower is worse" factors (visibility)
 * because reference < onset flips the sign of the denominator.
 * There is deliberately no upper clamp.
 */
export function linearScale(value, onset, reference) {
  return Math.max(0, (value - onset) / (reference - onset));
}

/* ------------------------------------------------------------------ */
/* Feels-like temperature (NWS formulas)                               */
/* ------------------------------------------------------------------ */

/** NWS (2001) wind chill, °F and mph. Defined for T ≤ 50 °F and V > 3 mph. */
export function windChillF(tF, windMph) {
  const v16 = Math.pow(windMph, 0.16);
  return 35.74 + 0.6215 * tF - 35.75 * v16 + 0.4275 * tF * v16;
}

/** NWS heat index (Rothfusz regression with the NWS adjustments), °F and %RH. */
export function heatIndexF(tF, rh) {
  const simple = 0.5 * (tF + 61.0 + (tF - 68.0) * 1.2 + rh * 0.094);
  if ((simple + tF) / 2 < 80) return simple;
  let hi =
    -42.379 + 2.04901523 * tF + 10.14333127 * rh - 0.22475541 * tF * rh -
    0.00683783 * tF * tF - 0.05481717 * rh * rh + 0.00122874 * tF * tF * rh +
    0.00085282 * tF * rh * rh - 0.00000199 * tF * tF * rh * rh;
  if (rh < 13 && tF >= 80 && tF <= 112) {
    hi -= ((13 - rh) / 4) * Math.sqrt((17 - Math.abs(tF - 95)) / 17);
  } else if (rh > 85 && tF >= 80 && tF <= 87) {
    hi += ((rh - 85) / 10) * ((87 - tF) / 5);
  }
  return hi;
}

/** Relative humidity (%) from temperature and dew point (°F), Magnus formula. */
export function rhFromDewPoint(tF, tdF) {
  const t = (tF - 32) / 1.8;
  const td = (tdF - 32) / 1.8;
  const a = 17.625, b = 243.04;
  return 100 * Math.exp((a * td) / (b + td) - (a * t) / (b + t));
}

/** NWS "apparent temperature": wind chill when cold and windy, heat index when hot, else air temperature. */
export function feelsLikeF(tF, rh, windMph) {
  if (tF == null) return null;
  if (tF <= 50 && windMph != null && windMph > 3) return windChillF(tF, windMph);
  if (tF >= 80 && rh != null) return Math.max(tF, heatIndexF(tF, rh));
  return tF;
}

/* ------------------------------------------------------------------ */
/* Precipitation types                                                 */
/* ------------------------------------------------------------------ */

// Multiplier = 0.30 in/hr ÷ (the liquid-equivalent rate at which that type is
// as dangerous as 0.30 in/hr of heavy rain). See METHODOLOGY.md §2.4.
// Hail's water is scored as rain here; the stones themselves are scored by
// the Hail factor (size from the NWS warning or a station report).
export const PRECIP_TYPES = {
  rain:         { label: 'Rain',          multiplier: 1,  severeRate: 0.30 },
  snow:         { label: 'Snow',          multiplier: 6,  severeRate: 0.05 },
  sleet:        { label: 'Sleet',         multiplier: 12, severeRate: 0.025 },
  freezingRain: { label: 'Freezing rain', multiplier: 25, severeRate: 0.012 },
};

/** Highest multiplier among the types falling (mixed precipitation is scored as its worst component, except a rain/snow mix: see mixSnowShare). */
export function precipMultiplier(types) {
  let best = null;
  for (const t of types || []) {
    const info = PRECIP_TYPES[t];
    if (info && (!best || info.multiplier > best.multiplier)) best = { type: t, ...info };
  }
  return best;
}

/**
 * Precipitation type when no report says what is falling: decide by air
 * temperature (snow at or below 34 °F, rain above).
 */
export function inferPrecipType(tempF) {
  if (tempF == null) return 'rain';
  return tempF <= 34 ? 'snow' : 'rain';
}

/**
 * A rain/snow mix is split by air temperature: all rain at 37 °F or warmer, all snow at
 * 32 °F or colder, a straight blend between (half and half when the temperature isn't
 * known). Before v41 the whole amount counted as snow (× 6) and, for the wind-driven
 * rain bonus, as rain as well: a 40 °F mix at 0.08 in/hr with 35 mph gusts scored 82.
 */
export const MIX = { allRainF: 37, allSnowF: 32 };
/** The share of a rain/snow mix that is snow (0–1), or null when it isn't such a mix. */
export function mixSnowShare(types, tempF) {
  const t = types || [];
  if (!t.includes('rain') || !t.includes('snow') || t.includes('sleet') || t.includes('freezingRain')) return null;
  if (tempF == null) return 0.5;
  return Math.min(1, Math.max(0, (MIX.allRainF - tempF) / (MIX.allRainF - MIX.allSnowF)));
}

/**
 * The most water an hour of snow or sleet can plausibly hold, by the
 * intensity a station reported (inches of liquid per hour). Light snow rarely
 * passes ½ in of snow an hour, moderate about 1 in, heavy 2–3 in; at a wet 5:1
 * snow-to-water ratio that is 0.10, 0.20 and 0.40 in of water. A station gauge
 * total above this (a burst of rain or graupel, a gauge flushing out) is not
 * believable as snow, so the rest is scored as rain.
 */
export const FROZEN_CAP_IN_HR = { light: 0.10, moderate: 0.20, heavy: 0.40 };

/**
 * How an hour's precipitation is scored: the part counted at its type's
 * multiplier (`typed`) and the part counted as rain (`asRain`). Everything is
 * `typed` unless c.precipFrozenCapIn is set (a station gauge total) and snow or
 * sleet would hold more water than that. value = typed × multiplier + asRain.
 * Returns null when there is no precipitation reading.
 */
export function precipParts(c) {
  if (c.precipRateIn == null) return null;
  const rate = Math.max(0, c.precipRateIn);
  // A rain/snow mix: its snow share counts as snow, the rest as rain (mixSnowShare).
  let types = c.precipTypes || [];
  let share = mixSnowShare(types, c.tempF ?? c.feelsLikeF);
  if (share != null && share <= 0) { types = types.filter((t) => t !== 'snow'); share = null; }
  else if (share != null && share >= 1) { types = types.filter((t) => t !== 'rain'); share = null; }
  let m = precipMultiplier(types);
  if (!m && rate > 0) {
    const t = inferPrecipType(c.tempF);
    m = { type: t, ...PRECIP_TYPES[t], inferred: true };
  }
  const mult = m ? m.multiplier : 1;
  const frozen = m && (m.type === 'snow' || m.type === 'sleet');
  const cap = c.precipFrozenCapIn;
  const snowPart = share != null ? rate * share : rate;
  const typed = frozen && cap != null && snowPart > cap ? cap : snowPart;
  const asRain = rate - typed;
  // Freezing rain and sleet count at their multiplier up to their own severe rate (the
  // point where a glaze or pellets make every untreated surface treacherous); beyond it,
  // more water adds damage like heavy snow does (× 6) rather than another × 25 or × 12.
  // Otherwise 0.25 in/hr of freezing rain alone would outscore an EF5 tornado.
  const terms = [];
  if (typed > 0) {
    const icy = m && (m.type === 'freezingRain' || m.type === 'sleet');
    const atFull = icy ? Math.min(typed, m.severeRate) : typed;
    terms.push({ in: atFull, mult, as: 'type' });
    if (icy && typed > m.severeRate) terms.push({ in: typed - m.severeRate, mult: PRECIP_TYPES.snow.multiplier, as: 'beyond' });
  }
  if (asRain > 0) terms.push({ in: asRain, mult: 1, as: 'rain' });
  const value = terms.reduce((v, t) => v + t.in * t.mult, 0);
  return { rate, m, mult, typed, asRain, terms, value, types, mixShare: share };
}

/* ------------------------------------------------------------------ */
/* Impact Score                                                        */
/* ------------------------------------------------------------------ */

export const COMFORT_POINT_F = 65;
export const THERMAL = {
  onsetDistance: 10,        // comfortable band: 55–75 °F feels-like
  coldReferenceF: -25,      // NWS Extreme Cold Warning wind chill (Great Lakes offices)
  heatReferenceF: 105,      // NWS Extreme Heat Warning heat index (Great Lakes offices)
};
export const PRECIP_REFERENCE_IN_HR = 0.30; // NWS/AMS "heavy rain" rate
// Wind counts by its speed up to the NWS warning level, the way it is felt, and by
// speed squared beyond it, like hail by size squared: the force wind puts on a
// wall (what building codes design for) grows with the square of its speed, so a
// 231 mph gust pushes about 16× as hard as a 58 mph one. The two meet at the
// benchmark: 58 mph gusts and 40 mph sustained earn exactly the full weight.
// (v31–v36 used speed² all the way down, which made a 30 mph gust count 40% less.)
// Below the warning level wind starts counting at lightOnsetMph (since v38: a
// 10 mph gust or a 5 mph breeze is already felt); the force scale past it keeps
// its own zero point, onsetMph, so strong winds score exactly as before.
export const WIND = {
  gust: { onsetMph: 15, lightOnsetMph: 10, referenceMph: 58 },     // NWS High Wind Warning / severe-thunderstorm gust
  sustained: { onsetMph: 10, lightOnsetMph: 5, referenceMph: 40 }, // NWS High Wind Warning sustained
};
/**
 * A wind factor's measure: plain mph up to the reference, speed² against onset²
 * and reference² above it. Both give s = 1 at the reference, so the scale is one
 * unbroken line that steepens there.
 */
function windMeasure(mph, { onsetMph, lightOnsetMph, referenceMph }) {
  const v = Math.max(0, mph);
  const force = v > referenceMph;
  return {
    value: force ? v * v : v, onset: force ? onsetMph ** 2 : lightOnsetMph, reference: force ? referenceMph ** 2 : referenceMph,
    display: `${fmt(mph, 0)} mph`,
    scaleNote: `onset ${lightOnsetMph} → severe ${referenceMph} mph; past ${referenceMph} mph scored on speed² (wind force)`,
    speedMph: v,
  };
}
// Wind-driven rain: being soaked in wind at 50 °F or colder strips body heat
// fast (wet clothing loses most of its insulation, and wind carries the heat
// away), which is why outdoor-safety guidance names cold, wet, windy weather in
// the 30s and 40s as hypothermia weather. The bonus multiplies the gust share by
// a "cold rain" share: how wet (full at steady light rain, 0.04 in/hr or about
// 1 mm an hour: more rain doesn't make you wetter, and the Precipitation factor
// still counts it) × how cold (full at 50 °F or below, nothing from 60 °F).
export const COLD_RAIN = { wetIn: 0.04, coldF: 50, mildF: 60 };
// Hail is scored on the stone's size squared: damage climbs much faster than
// width (a 2 in stone carries about 16× the energy of a 1 in one), and size²
// is the middle ground that keeps softball hail below a hurricane eyewall.
export const HAIL = {
  onsetIn: 0.5,          // marble: below this, hail rarely damages anything
  referenceIn: 1.0,      // quarter: the NWS severe-thunderstorm hail criterion
  unsizedReportIn: 0.75, // a station reports hail but gives no size: counted as penny size
};

/**
 * Impact factors. Weights sum to 100 (the 13 original weights were trimmed
 * about 10% to make room for hail). Each `measure` turns a conditions
 * object into { value, onset, reference, display } or null when the input is
 * missing. `value`, `onset` and `reference` are in the factor's own unit.
 */
export const IMPACT_FACTORS = [
  {
    key: 'thermal', label: 'Feels-like temperature', weight: 20, unit: '°F',
    inputs: ['feelsLikeF'],
    measure(c) {
      if (c.feelsLikeF == null) return null;
      const fl = c.feelsLikeF;
      const distance = Math.abs(fl - COMFORT_POINT_F);
      const cold = fl < COMFORT_POINT_F;
      const refDistance = cold
        ? COMFORT_POINT_F - THERMAL.coldReferenceF
        : THERMAL.heatReferenceF - COMFORT_POINT_F;
      return {
        value: distance, onset: THERMAL.onsetDistance, reference: refDistance,
        display: `${fmt(fl, 0)}°F feels-like (${fmt(distance, 0)}° ${cold ? 'below' : 'above'} 65°F)`,
        scaleNote: cold ? 'onset 55°F → severe −25°F' : 'onset 75°F → severe 105°F',
      };
    },
  },
  {
    key: 'precip', label: 'Precipitation', weight: 18, unit: 'in/hr rain-equiv.',
    inputs: ['precipRateIn'],
    measure(c) {
      const p = precipParts(c);
      if (!p) return null;
      const { rate, m, mult, asRain, terms, value } = p;
      const n = (x) => fmt(x, x < 0.01 ? 3 : 2);
      const nt = (x) => fmt(x, x < 0.1 ? 3 : 2);
      const kind = m ? `${m.label.toLowerCase()}${m.inferred ? ' (type guessed from temperature)' : ''}` : '';
      const term = (t) => (t.as === 'rain' ? `${nt(t.in)} as rain` : t.as === 'beyond' ? `${nt(t.in)} more × ${t.mult}` : `${nt(t.in)} as ${kind} × ${t.mult}`);
      return {
        value, onset: 0, reference: PRECIP_REFERENCE_IN_HR,
        display: !(rate > 0) ? 'None falling'
          : terms.length > 1 ? `${n(rate)} in/hr: ${terms.map(term).join(' + ')} = ${n(value)}`
            : `${n(rate)} in/hr ${kind} × ${mult} = ${n(value)}`,
        scaleNote: 'onset 0 → severe 0.30 in/hr rain-equivalent',
        precipType: m ? m.type : null, multiplier: mult, precipIn: rate, asRainIn: asRain,
        precipTerms: terms.length > 1 ? terms : undefined,
      };
    },
  },
  {
    key: 'gust', label: 'Wind gusts', weight: 8, unit: 'mph (speed² past 58 mph)',
    inputs: ['gustMph'],
    measure(c) {
      const g = c.gustMph ?? c.windMph;
      if (g == null) return null;
      return windMeasure(g, WIND.gust);
    },
  },
  {
    key: 'wind', label: 'Sustained wind', weight: 5, unit: 'mph (speed² past 40 mph)',
    inputs: ['windMph'],
    measure(c) {
      if (c.windMph == null) return null;
      return windMeasure(c.windMph, WIND.sustained);
    },
  },
  {
    key: 'visibility', label: 'Visibility', weight: 9, unit: 'mi',
    inputs: ['visibilityMi'],
    measure(c) {
      if (c.visibilityMi == null) return null;
      return { value: c.visibilityMi, onset: 5, reference: 0.25, display: `${fmt(c.visibilityMi, c.visibilityMi < 1 ? 2 : 1)} mi`, scaleNote: 'onset 5 → severe ¼ mi' };
    },
  },
  {
    key: 'thunder', label: 'Thunder chance', weight: 9, unit: '%',
    inputs: ['thunderPct'],
    measure(c) {
      if (c.thunderPct == null) return null;
      return { value: c.thunderPct, onset: 15, reference: 75, display: c.thunderNow ? 'Thunder reported now' : `${fmt(c.thunderPct, 0)}%`, scaleNote: 'onset 15% → severe 75%' };
    },
  },
  {
    key: 'hail', label: 'Hail size', weight: 10, unit: 'in² (size squared)',
    inputs: ['hailIn'],
    measure(c) {
      if (c.hailIn == null) return null;
      const d = Math.max(0, c.hailIn);
      return {
        value: d * d, onset: HAIL.onsetIn ** 2, reference: HAIL.referenceIn ** 2,
        display: d > 0 ? `${fmt(d, Number.isInteger(d) ? 0 : 2)} in hail` : 'None',
        scaleNote: 'onset ½ in → severe 1 in (quarter), scored on size²',
        hailIn: d,
      };
    },
  },
  {
    key: 'ice', label: 'Ice accretion (last 12 h)', weight: 3, unit: 'in',
    inputs: ['ice12hIn'],
    measure(c) {
      if (c.ice12hIn == null) return null;
      return { value: c.ice12hIn, onset: 0, reference: 0.25, display: `${fmt(c.ice12hIn, 2)} in`, scaleNote: 'onset 0 → severe 0.25 in' };
    },
  },
  {
    key: 'snow', label: 'New snow (last 12 h)', weight: 2, unit: 'in',
    inputs: ['snow12hIn'],
    measure(c) {
      if (c.snow12hIn == null) return null;
      return { value: c.snow12hIn, onset: 0, reference: 6, display: `${fmt(c.snow12hIn, 1)} in`, scaleNote: 'onset 0 → severe 6 in' };
    },
  },
  {
    key: 'airQuality', label: 'Air quality', weight: 4, unit: 'US AQI',
    inputs: ['aqi'],
    measure(c) {
      if (c.aqi == null) return null;
      return { value: c.aqi, onset: 50, reference: 150, display: `AQI ${fmt(c.aqi, 0)}`, scaleNote: 'onset 50 → severe 150' };
    },
  },
  {
    key: 'humidity', label: 'Humidity (dew point)', weight: 4, unit: '°F',
    inputs: ['dewPointF'],
    measure(c) {
      if (c.dewPointF == null) return null;
      return { value: c.dewPointF, onset: 60, reference: 75, display: `${fmt(c.dewPointF, 0)}°F dew point`, scaleNote: 'onset 60°F → severe 75°F' };
    },
  },
  {
    key: 'uv', label: 'UV index', weight: 3, unit: '',
    inputs: ['uvIndex'],
    measure(c) {
      if (c.uvIndex == null) return null;
      return { value: c.uvIndex, onset: 2, reference: 8, display: `UV ${fmt(c.uvIndex, 1)}`, scaleNote: 'onset 2 → severe 8' };
    },
  },
  {
    key: 'sky', label: 'Sky cover', weight: 3, unit: '%',
    inputs: ['skyPct'],
    measure(c) {
      if (c.skyPct == null) return null;
      return { value: c.skyPct, onset: 50, reference: 100, display: `${fmt(c.skyPct, 0)}%`, scaleNote: 'onset 50% → severe 100%' };
    },
  },
  {
    key: 'pressure', label: 'Pressure change (3 h)', weight: 2, unit: 'mb',
    inputs: ['pressureChange3hMb'],
    measure(c) {
      if (c.pressureChange3hMb == null) return null;
      const d = c.pressureChange3hMb;
      return { value: Math.abs(d), onset: 1, reference: 6, display: `${d >= 0 ? '+' : '−'}${fmt(Math.abs(d), 1)} mb`, scaleNote: 'onset 1 → severe 6 mb' };
    },
  },
];

/* ------------------------------------------------------------------ */
/* Combination bonuses ("worse together")                              */
/* ------------------------------------------------------------------ */

/**
 * Hazards that make each other worse. Each bonus is
 *   points = weight × s_A × s_B
 * using the same 0-at-onset, 1-at-severe scales as the factors. It is 0
 * unless both hazards are present, has no cap, and with either side held
 * fixed it is still a straight line in the other (double one excess, double
 * the bonus). When both rise together it grows faster than a straight line.
 * The 14 single factors still add to 100 at their severe benchmarks; the
 * bonuses come on top of that. See METHODOLOGY.md §2.6.
 */
export const COMBINATIONS = [
  {
    key: 'blowingSnow', label: 'Blowing snow (gusts × snow)', weight: 10, aName: 'gusts', bName: 'snow',
    why: 'wind lifts falling and fresh snow into whiteouts and drifts',
    // the larger of the falling-snow and new-snow scales: adding both counted the same snow twice
    parts: (x) => [x.gust, x.snowRate == null && x.newSnow == null ? null : Math.max(x.snowRate ?? 0, x.newSnow ?? 0)],
  },
  {
    key: 'iceWind', label: 'Ice + wind (gusts × ice)', weight: 6, aName: 'gusts', bName: 'ice',
    why: 'ice-loaded trees and power lines break in wind',
    parts: (x) => [x.gust, x.ice],
  },
  {
    key: 'stormWind', label: 'Storm winds (gusts × thunder)', weight: 6, aName: 'gusts', bName: 'thunder',
    why: 'thunderstorms bring sudden damaging gusts',
    parts: (x) => [x.gust, x.thunder],
  },
  {
    key: 'flashFlood', label: 'Flash flooding (heavy rain × thunder)', weight: 4, aName: 'rain', bName: 'thunder',
    why: 'downpours in thunderstorms flood roads quickly',
    parts: (x) => [x.rainRate, x.thunder],
  },
  {
    // Its cold-rain share stops at 1 (soaked is soaked), unlike the others' rain and snow
    // shares, so its weight is larger: steady cold rain with 58 mph gusts adds 40.
    key: 'windRain', label: 'Wind-driven rain (gusts × cold rain)', weight: 40, aName: 'gusts', bName: 'cold rain',
    why: 'wind drives cold rain through clothing and carries body heat away: hypothermia weather',
    parts: (x) => [x.gust, x.coldRain?.share ?? null],
    detail: (x) => x.coldRain && `how wet ${fmt(x.coldRain.wet, 3)} (${fmt(x.coldRain.rainIn, 3)} in/hr of rain ÷ ${COLD_RAIN.wetIn}, at most 1)`
      + ` × how cold ${fmt(x.coldRain.cold, 3)} (${fmt(x.coldRain.tempF, 0)}°F: 1 at ${COLD_RAIN.coldF}°F or colder, 0 at ${COLD_RAIN.mildF}°F)`,
  },
];

/**
 * The scaled inputs the bonuses use. Snow and rain rates are measured on their
 * own (snow at the snow multiplier, rain at 1), so a rain/snow mix counts its
 * snow for blowing snow and its rain for flooding.
 */
function comboInputs(c, byKey) {
  const s = (k) => (byKey[k] && !byKey[k].missing ? byKey[k].s : null);
  const rate = c.precipRateIn == null ? null : Math.max(0, c.precipRateIn);
  // Water beyond what the reported snow can hold counts as rain here too, and a rain/snow
  // mix is split by temperature, so no water counts as both snow and rain (precipParts).
  const p = precipParts(c);
  const types = p?.types ?? c.precipTypes ?? [];
  const fallback = rate > 0 && !types.length ? inferPrecipType(c.tempF) : null;
  const snowing = types.includes('snow') || fallback === 'snow';
  const raining = types.includes('rain') || fallback === 'rain';
  const mixed = p?.mixShare != null;
  const snowWater = p && p.m?.type === 'snow' ? p.typed : rate;
  const rainWater = mixed ? p.asRain : raining ? rate : p ? p.asRain : 0;
  // cold rain: how wet × how cold, for the wind-driven-rain bonus
  const tempF = c.tempF ?? c.feelsLikeF;
  const wet = rate == null ? null : Math.min(1, (rainWater || 0) / COLD_RAIN.wetIn);
  const cold = tempF == null ? null : Math.min(1, Math.max(0, (COLD_RAIN.mildF - tempF) / (COLD_RAIN.mildF - COLD_RAIN.coldF)));
  return {
    coldRain: wet == null || cold == null ? null : { share: wet * cold, wet, cold, rainIn: rainWater || 0, tempF },
    gust: s('gust'), ice: s('ice'), thunder: s('thunder'), newSnow: s('snow'),
    snowRate: rate == null ? null : snowing ? (snowWater * PRECIP_TYPES.snow.multiplier) / PRECIP_REFERENCE_IN_HR : 0,
    rainRate: rate == null ? null : (rainWater || 0) / PRECIP_REFERENCE_IN_HR,
  };
}

/* ------------------------------------------------------------------ */
/* Reported storms nearby (NWS Local Storm Reports)                    */
/* ------------------------------------------------------------------ */

/**
 * What actually happened, from NWS storm reports (spotters, police, NWS
 * damage surveys): each report is turned into "units" of severity, linear in
 * its size, and weighted by how close it was (1 at your location, falling in a
 * straight line to 0 at 15 miles). points = 20 × Σ over kinds of the strongest
 * report of that kind in the hour. No cap. See METHODOLOGY.md §2.7.
 */
export const STORM_REPORTS = {
  radiusMi: 15,
  pointsPerUnit: 20,
  // Tornado tracks and hail swaths are narrow: they count out to 5 mi, not 15.
  kinds: {
    tornado: { label: 'Tornado', radiusMi: 5, units: (r) => 4 + (r.ef ?? 0), describe: (r) => `Tornado${r.ef != null ? ` (EF${r.ef})` : ''}` },
    hail: { label: 'Hail', radiusMi: 5, units: (r) => r.magnitude ?? 1, describe: (r) => `Hail ${r.magnitude ?? '?'} in` },
    windGust: { label: 'Wind gust', units: (r) => Math.max(0, ((r.magnitude ?? 58) - 40) / 18), describe: (r) => `Gust ${r.magnitude ?? '?'} mph` },
    windDamage: { label: 'Wind damage', units: () => 1, describe: () => 'Wind damage' },
    flashFlood: { label: 'Flash flood', units: () => 1, describe: () => 'Flash flooding' },
    flood: { label: 'Flooding', units: () => 0.5, describe: () => 'Flooding' },
    rain: { label: 'Rain total', units: (r) => Math.max(0, (r.magnitude ?? 0) - 1), describe: (r) => `Rain ${r.magnitude} in` },
    snow: { label: 'Snow total', units: (r) => Math.max(0, ((r.magnitude ?? 0) - 2) / 4), describe: (r) => `Snow ${r.magnitude} in` },
    ice: { label: 'Ice', units: (r) => (r.magnitude ?? 0) / 0.25, describe: (r) => `Ice ${r.magnitude} in` },
    other: { label: 'Other severe weather', units: () => 1, describe: (r) => r.typetext },
  },
};

/** Report kinds that add to the score: events, not accumulation totals (listed in the day panel only). */
export const SCORED_REPORT_KINDS = new Set(['tornado', 'hail', 'windGust', 'windDamage', 'flashFlood', 'flood', 'other']);

/** Report type text (NWS LSR) → kind, or null for reports that don't count here (marine, fog, funnel clouds…). */
export function stormReportKind(typetext) {
  const t = String(typetext || '').toUpperCase();
  if (t.includes('MARINE') || t.includes('WATERSPOUT') || t.includes('WATER SPOUT') || t.includes('FUNNEL')) return null;
  if (t.includes('TORNADO')) return 'tornado';
  if (t.includes('HAIL')) return 'hail';
  if (t.includes('WND GST') || t.includes('WIND GUST')) return 'windGust';
  if (t.includes('WND DMG') || t.includes('WIND DAMAGE') || t === 'DOWNBURST') return 'windDamage';
  if (t.includes('FLASH FLOOD')) return 'flashFlood';
  if (t.includes('FLOOD')) return 'flood';
  if (t.includes('RAIN') && !t.includes('FREEZING')) return 'rain';
  if (t.includes('SNOW') || t.includes('BLIZZARD')) return t.includes('BLIZZARD') ? 'other' : 'snow';
  if (t.includes('ICE') || t.includes('FREEZING RAIN') || t.includes('SLEET')) return 'ice';
  if (t.includes('LIGHTNING') || t.includes('DUST STORM') || t.includes('TROPICAL') || t.includes('HURRICANE')) return 'other';
  return null;
}

/**
 * The "Reported storms nearby" row for a set of reports (each with kind,
 * distanceMi and its fields), or null when reports weren't looked up.
 */
export function stormReportsRow(reports, { hailPoints = 0 } = {}) {
  if (!Array.isArray(reports)) return null;
  const { radiusMi, pointsPerUnit, kinds } = STORM_REPORTS;
  const best = new Map(); // kind → { contrib, report }
  for (const r of reports) {
    const k = kinds[r.kind];
    const reach = k?.radiusMi ?? radiusMi;
    if (!k || r.distanceMi == null || r.distanceMi > reach) continue;
    // Rain, snow and ice totals are what the accumulation factors measure; counting their
    // reports too gave a 14 in snow report 52 points against the snow factor's 4.7.
    if (!SCORED_REPORT_KINDS.has(r.kind)) continue;
    const closeness = Math.max(0, 1 - r.distanceMi / reach);
    const contrib = closeness * k.units(r);
    if (contrib > 0 && (!best.has(r.kind) || contrib > best.get(r.kind).contrib)) best.set(r.kind, { contrib, report: r, closeness, reach });
  }
  // Hail counts once: the Hail factor (the size a warning expects, or a station measured)
  // and a hail report describe the same stones, so the report only adds what goes beyond
  // the Hail factor's points.
  const hail = best.get('hail');
  if (hail && hailPoints > 0) {
    const full = hail.contrib;
    hail.deducted = Math.min(hailPoints, pointsPerUnit * full);
    hail.contrib = Math.max(0, full - hailPoints / pointsPerUnit);
    hail.fullContrib = full;
    if (hail.contrib === 0) { best.delete('hail'); best.set('hail', { ...hail, counted: false }); }
  }
  const parts = [...best.values()].filter((p) => p.counted !== false).sort((a, b) => b.contrib - a.contrib);
  const notCounted = [...best.values()].filter((p) => p.counted === false);
  const s = parts.reduce((t, p) => t + p.contrib, 0);
  return {
    key: 'stormReports', label: 'Reported storms nearby', weight: pointsPerUnit, unit: '', extra: true, missing: false,
    s, points: pointsPerUnit * s,
    display: parts.length
      ? parts.map((p) => `${kinds[p.report.kind].describe(p.report)} ${fmt(p.report.distanceMi, 0)} mi${p.report.dir ? ` ${p.report.dir}` : ''}`).join(' · ')
        + (notCounted.length ? ' · hail already counted in Hail size' : '')
      : notCounted.length ? 'Hail reported nearby, already counted in Hail size' : `None within ${radiusMi} mi`,
    scaleNote: `${pointsPerUnit} points per unit × closeness (1 at your location → 0 at ${radiusMi} mi, 5 mi for tornadoes and hail)`,
    reports: parts.map((p) => ({
      ...p.report, units: kinds[p.report.kind].units(p.report), closeness: p.closeness, reachMi: p.reach,
      ...(p.deducted ? { hailDeducted: p.deducted } : {}),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* NWS alert floors                                                    */
/* ------------------------------------------------------------------ */

export const ALERT_FLOORS = { advisory: 40, watch: 55, warning: 75, extreme: 90 };
// Severe Thunderstorm and Flash Flood Warnings carry a damage-threat tag: "considerable"
// (70 mph gusts or 1.75 in hail; considerable flash flooding), "destructive" (80 mph or
// 2.75 in hail; it sets off phones' emergency alerts, as a Tornado Warning does) and
// "catastrophic" (a Flash Flood Emergency).
export const DAMAGE_FLOORS = { considerable: 85, destructive: 100, catastrophic: 150 };
// Tornado Warnings get their own, higher minimums, read from the warning's own tags.
export const TORNADO_FLOORS = { warning: 100, observed: 125, considerable: 150, catastrophic: 200 };
// Above an alert's minimum the weather still counts: this share of its points is added on top.
export const WEATHER_ON_TOP = 0.25;

// Alerts that use the NWS system but are not about the weather.
const NON_WEATHER_EVENTS = [
  'child abduction', 'civil danger', 'civil emergency', 'law enforcement', 'local area emergency',
  '911 telephone', 'telephone outage', 'nuclear power', 'radiological', 'hazardous materials',
  'shelter in place', 'evacuation', 'administrative', 'test message', 'blue alert', 'earthquake',
  'volcano', 'avalanche',
];

/**
 * Alerts that don't describe how intense the weather is where you are. They
 * are still shown, but set no minimum. Each rule: [test on the lower-case event
 * name, why it doesn't count]. Everything about weather in the air around you
 * counts: thunderstorms and tornadoes, flash floods, wind, snow, ice and
 * blizzards, cold and heat, fog, smoke and dust, tropical storms.
 */
const NOT_INTENSITY = [
  [(e) => /\bfrost\b|\bfreeze\b/.test(e), 'about protecting crops and plants'],
  [(e) => e.includes('red flag') || e.includes('fire weather'), 'about wildfire danger'],
  [(e) => e.includes('air stagnation'), 'about pollution build-up (air quality is scored separately)'],
  [(e) => e.includes('flood') && !e.includes('flash flood') && !e.includes('flood watch'), 'about river and water levels, not the weather itself'],
  [(e) => e.includes('hydrologic'), 'about river and water levels, not the weather itself'],
  [(e) => /coastal|lakeshore|beach|rip current|high surf|tsunami|low water/.test(e), 'about the shore and water'],
  [(e) => /marine|small craft|gale|hazardous seas|freezing spray|brisk wind|hurricane force wind/.test(e)
    || e === 'storm warning' || e === 'storm watch', 'for boats on open water'],
  [(e) => e.includes('ashfall'), 'about volcanic ash, not weather'],
];

/** Why an alert doesn't count toward the score (null if it does). */
export function alertExclusion(alert) {
  const e = String(alert.event || '').toLowerCase().trim();
  if (NON_WEATHER_EVENTS.some((w) => e.includes(w))) return 'not about the weather';
  const rule = NOT_INTENSITY.find(([test]) => test(e));
  return rule ? rule[1] : null;
}

/** Minimum for one alert: { level, floor } (0 for statements and non-weather alerts). */
export function alertFloor(alert) {
  const event = String(alert.event || '');
  const e = event.toLowerCase();
  if (alertExclusion(alert)) return { level: 'none', floor: 0 };
  const threat = String(alert.damageThreat || '').toUpperCase();
  if (e.includes('tornado warning')) {
    const t = String(alert.tornadoDamageThreat || alert.damageThreat || '').toUpperCase();
    if (t === 'CATASTROPHIC' || e.includes('emergency')) return { level: 'tornadoEmergency', floor: TORNADO_FLOORS.catastrophic };
    if (t === 'CONSIDERABLE') return { level: 'tornadoConsiderable', floor: TORNADO_FLOORS.considerable };
    if (String(alert.tornadoDetection || '').toUpperCase() === 'OBSERVED') return { level: 'tornadoObserved', floor: TORNADO_FLOORS.observed };
    return { level: 'tornado', floor: TORNADO_FLOORS.warning };
  }
  if (e.includes('warning') && threat === 'CATASTROPHIC') return { level: 'catastrophic', floor: DAMAGE_FLOORS.catastrophic };
  if (e.includes('flash flood emergency')) return { level: 'catastrophic', floor: DAMAGE_FLOORS.catastrophic };
  if (e.includes('warning') && threat === 'DESTRUCTIVE') return { level: 'destructive', floor: DAMAGE_FLOORS.destructive };
  if (alert.severity === 'Extreme' || e.includes('emergency') || threat === 'CATASTROPHIC') {
    return { level: 'extreme', floor: ALERT_FLOORS.extreme };
  }
  if (e.includes('warning') && threat === 'CONSIDERABLE') return { level: 'considerable', floor: DAMAGE_FLOORS.considerable };
  if (e.includes('warning')) return { level: 'warning', floor: ALERT_FLOORS.warning };
  if (e.includes('watch')) return { level: 'watch', floor: ALERT_FLOORS.watch };
  if (e.includes('advisory')) return { level: 'advisory', floor: ALERT_FLOORS.advisory };
  return { level: 'none', floor: 0 };
}

/**
 * True when the alert's hazard window (onset→ends, falling back to
 * effective→expires) contains time t, or, given spanMs, overlaps any part of
 * [t, t + spanMs). Hourly scores use a one-hour span, so a 40-minute warning
 * from 6:07 to 6:45 still counts for the 6 PM hour.
 */
export function alertActiveAt(alert, t, spanMs = 0) {
  const time = +t;
  const start = alert.onset || alert.effective;
  const end = alert.ends || alert.expires;
  const s = start ? Date.parse(start) : -Infinity;
  const e = end ? Date.parse(end) : Infinity;
  return spanMs > 0 ? s < time + spanMs && e > time : time >= s && time < e;
}

/**
 * NWS alert criteria the weather itself can meet. The single factors are
 * scaled so that 100 means every factor severe at once, which leaves one
 * hazard at its warning level (58 mph gusts, a −25 °F wind chill, a 105 °F
 * heat index) at only 14–29 points. So weather that meets an NWS criterion
 * counts as that alert, issued or not: the same minimum (warning level 75,
 * advisory level 40) with a quarter of the weather on top. This covers
 * history before alerts were archived, forecast days before any alert is
 * issued, and warnings that were never sent. Criteria are those used by the
 * Great Lakes NWS offices, matching the severe references (§2.3).
 * Each: [test(conditions), event (reads as "raised by the <event>"), minimum].
 */
const snowingNow = (c) => c.precipRateIn > 0 && ((c.precipTypes || []).includes('snow')
  || (!(c.precipTypes || []).length && c.tempF != null && c.tempF <= 34));
/** Hours in a row a Blizzard Warning needs (NWS: 3 hours or more). */
export const BLIZZARD_HOURS = 3;
/**
 * One hour of blizzard conditions: snow actually falling (a rate above 0, not just a
 * "snow" weather type), visibility ¼ mi or less and gusts of 35 mph or more.
 */
export const blizzardHour = (c) => snowingNow(c) && c.visibilityMi != null && c.visibilityMi <= 0.25 && (c.gustMph ?? 0) >= 35;
/**
 * Blizzard Warning level needs those conditions for 3 hours in a row. Hourly scoring sets
 * c.blizzardRunHours (the length of the run this hour is in); where it isn't known
 * (a single set of conditions on its own) the hour is taken as part of a blizzard.
 */
const blizzardSustained = (c) => blizzardHour(c) && (c.blizzardRunHours ?? BLIZZARD_HOURS) >= BLIZZARD_HOURS;
export const WEATHER_CRITERIA = [
  [(c) => (c.gustMph ?? 0) >= 58 || (c.windMph ?? 0) >= 40, 'High Wind Warning–level wind', ALERT_FLOORS.warning],
  [(c) => c.feelsLikeF != null && c.feelsLikeF <= -25, 'Extreme Cold Warning–level wind chill', ALERT_FLOORS.warning],
  [(c) => c.feelsLikeF != null && c.feelsLikeF >= 105, 'Extreme Heat Warning–level heat', ALERT_FLOORS.warning],
  [(c) => (c.snow12hIn ?? 0) >= 6, 'Winter Storm Warning–level snow', ALERT_FLOORS.warning],
  [(c) => (c.ice12hIn ?? 0) >= 0.25, 'Ice Storm Warning–level ice', ALERT_FLOORS.warning],
  [(c) => (c.hailIn ?? 0) >= 2.75 || ((c.thunderPct ?? 0) >= 75 && (c.gustMph ?? 0) >= 80), 'Severe Thunderstorm Warning–level storm (destructive)', DAMAGE_FLOORS.destructive],
  [(c) => (c.hailIn ?? 0) >= 1.75 || ((c.thunderPct ?? 0) >= 75 && (c.gustMph ?? 0) >= 70), 'Severe Thunderstorm Warning–level storm (considerable damage)', DAMAGE_FLOORS.considerable],
  [(c) => (c.hailIn ?? 0) >= 1 || ((c.thunderPct ?? 0) >= 75 && (c.gustMph ?? 0) >= 58), 'Severe Thunderstorm Warning–level storm', ALERT_FLOORS.warning],
  [blizzardSustained, 'Blizzard Warning–level snow and wind', ALERT_FLOORS.warning],
  // Air quality by the EPA's categories (wildfire smoke): Unhealthy 151+, Very Unhealthy 201+, Hazardous 301+.
  [(c) => (c.aqi ?? 0) >= 301, 'EPA Hazardous–level air quality', ALERT_FLOORS.extreme],
  [(c) => (c.aqi ?? 0) >= 201, 'EPA Very Unhealthy–level air quality', ALERT_FLOORS.warning],
  [(c) => (c.gustMph ?? 0) >= 46 || (c.windMph ?? 0) >= 31, 'Wind Advisory–level wind', ALERT_FLOORS.advisory],
  [(c) => (c.aqi ?? 0) >= 151, 'EPA Unhealthy–level air quality', ALERT_FLOORS.advisory],
  [(c) => c.feelsLikeF != null && c.feelsLikeF <= -15, 'Cold Weather Advisory–level wind chill', ALERT_FLOORS.advisory],
  [(c) => c.feelsLikeF != null && c.feelsLikeF >= 100, 'Heat Advisory–level heat', ALERT_FLOORS.advisory],
  // A whiteout shorter than a blizzard's 3 hours (a snow squall) counts at advisory level.
  [blizzardHour, 'Snow squall–level whiteout (under 3 hours)', ALERT_FLOORS.advisory],
  [(c) => c.visibilityMi != null && c.visibilityMi <= 0.25, 'Dense Fog Advisory–level visibility', ALERT_FLOORS.advisory],
  [(c) => (c.snow12hIn ?? 0) >= 3 || (c.precipRateIn > 0 && (c.precipTypes || []).some((t) => t === 'freezingRain' || t === 'sleet')),
    'Winter Weather Advisory–level snow or ice', ALERT_FLOORS.advisory],
];

/** The highest alert minimum the weather itself meets: { floor, event, level }. */
export function weatherFloor(c) {
  let best = { floor: 0, event: null, level: 'none' };
  for (const [test, event, floor] of WEATHER_CRITERIA) {
    if (floor > best.floor && test(c)) best = { floor, event, level: floor >= ALERT_FLOORS.warning ? 'weatherWarning' : 'weatherAdvisory' };
  }
  return best;
}

/** Highest minimum among alerts in effect at time t (or during [t, t + spanMs)). */
export function alertFloorAt(alerts, t, spanMs = 0) {
  let best = { floor: 0, alert: null, level: 'none' };
  for (const a of alerts || []) {
    if (t != null && !alertActiveAt(a, t, spanMs)) continue;
    const f = alertFloor(a);
    if (f.floor > best.floor) best = { floor: f.floor, alert: a, level: f.level };
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Bands                                                               */
/* ------------------------------------------------------------------ */

// Labels only: the scores themselves are linear and uncapped, and the top band
// is open-ended. Anomaly 100 = 3σ on average, 150 = 4.5σ, 200 = 6σ, 300 = 9σ, 500 = 15σ.
// `key` is a fixed id for each stretch of the scale: saved days store it and the
// colours (css --band-<key>) hang off it. It keeps the band's original name, so
// since v32, when Extreme moved up to 200–300, the keys 'extreme', 'violent' and
// 'destructive' no longer match their labels. Show `label`, never `key`.
export const BANDS = [
  { key: 'calm',         min: 0,   label: 'Calm',         anomalyLabel: 'Near normal' },
  { key: 'noticeable',   min: 20,  label: 'Noticeable',   anomalyLabel: 'Noticeable' },
  { key: 'rough',        min: 40,  label: 'Rough',        anomalyLabel: 'Unusual' },
  { key: 'severe',       min: 70,  label: 'Severe',       anomalyLabel: 'Very unusual' },
  { key: 'extreme',      min: 100, label: 'Violent',      anomalyLabel: 'Extreme' },
  { key: 'violent',      min: 150, label: 'Destructive',  anomalyLabel: 'Exceptional' },
  { key: 'destructive',  min: 200, label: 'Extreme',      anomalyLabel: 'Historic' },
  { key: 'catastrophic', min: 300, label: 'Catastrophic', anomalyLabel: 'Unprecedented' },
  { key: 'apocalyptic',  min: 500, label: 'Apocalyptic',  anomalyLabel: 'Beyond records' },
];

/** "100–150", or "500+" for the open-ended top band. */
export function bandRange(i) {
  const b = BANDS[i], next = BANDS[i + 1];
  return next ? `${b.min}–${next.min}` : `${b.min}+`;
}

export function bandFor(score) {
  let band = BANDS[0];
  for (const b of BANDS) if (score >= b.min) band = b;
  return band;
}

/**
 * A day average has its own scale: the same band names at half the hourly numbers
 * (Calm under 10, Noticeable 10–20, Rough 20–35, Severe 35–50, Violent 50–75, …).
 * Over the 92 days first checked, a day's average ran at about half its peak hour
 * (median 0.5), so a day that holds 20 all day is as far from ordinary as an hour at 40.
 * Read on the hourly scale every one of those days but two came out Calm.
 */
export const DAY_AVERAGE_SCALE = 2;
export function dayBandFor(avg) {
  const b = bandFor(avg * DAY_AVERAGE_SCALE);
  return { ...b, min: b.min / DAY_AVERAGE_SCALE, dayLabel: `${b.label} day` };
}

/* ------------------------------------------------------------------ */
/* Impact computation                                                  */
/* ------------------------------------------------------------------ */

/**
 * @param {object} c conditions: feelsLikeF, tempF, windMph, gustMph, precipRateIn,
 *   precipTypes[], precipFrozenCapIn (station gauge totals only, see precipParts), visibilityMi, thunderPct, hailIn, ice12hIn, snow12hIn, aqi, dewPointF,
 *   uvIndex, skyPct, pressureChange3hMb, alerts[]
 * @param {object} [opts] { at: Date|number — time used to decide which alerts are in effect;
 *   span: ms — count alerts in effect at any time during [at, at + span) (hourly scores use one hour) }
 */
export function computeImpact(c, opts = {}) {
  const factors = IMPACT_FACTORS.map((f) => {
    const m = f.measure(c);
    if (!m) {
      return { key: f.key, label: f.label, weight: f.weight, unit: f.unit, missing: true, s: 0, points: 0 };
    }
    const s = linearScale(m.value, m.onset, m.reference);
    return {
      key: f.key, label: f.label, weight: f.weight, unit: f.unit, missing: false,
      value: m.value, onset: m.onset, reference: m.reference, s, points: f.weight * s,
      display: m.display, scaleNote: m.scaleNote, precipType: m.precipType, multiplier: m.multiplier,
      precipIn: m.precipIn, asRainIn: m.asRainIn, precipTerms: m.precipTerms, hailIn: m.hailIn, speedMph: m.speedMph,
    };
  });
  // Combination bonuses on top of the single factors.
  const byKey = Object.fromEntries(factors.map((f) => [f.key, f]));
  const x = comboInputs(c, byKey);
  for (const k of COMBINATIONS) {
    const [a, b] = k.parts(x);
    const base = { key: k.key, label: k.label, weight: k.weight, unit: '', combo: true };
    if (a == null || b == null) {
      factors.push({ ...base, missing: true, s: 0, points: 0, reason: `Needs both ${k.aName} and ${k.bName}.` });
      continue;
    }
    const prod = a * b;
    factors.push({
      ...base, missing: false, a, b, s: prod, points: k.weight * prod,
      display: `${k.aName} ${fmt(a, 2)} × ${k.bName} ${fmt(b, 2)}`,
      scaleNote: `bonus = ${k.weight} × ${k.aName} × ${k.bName}, because ${k.why}`,
      ...(k.detail ? { bDetail: k.detail(x) || undefined } : {}),
    });
  }

  // What actually happened nearby (only for hours where reports were looked up).
  const reportsRow = stormReportsRow(c.stormReports, { hailPoints: byKey.hail && !byKey.hail.missing ? byKey.hail.points : 0 });
  if (reportsRow) factors.push(reportsRow);

  // Slick roads nearby (score now only: road sensors, and crashes on wintry roads).
  const roadRow = roadsRow(c.roads, c);
  if (roadRow) factors.push(roadRow);

  const raw = factors.reduce((sum, f) => sum + f.points, 0);
  let floor = alertFloorAt(c.alerts, opts.at ?? null, opts.span ?? 0);
  // Weather at an NWS alert criterion counts as that alert, issued or not (see WEATHER_CRITERIA).
  const wf = weatherFloor(c);
  if (wf.floor > floor.floor) floor = { floor: wf.floor, alert: { event: wf.event, fromWeather: true }, level: wf.level };
  // An alert (or weather at an alert's criteria) sets a minimum, and the weather still adds a quarter of its points on
  // top of it, so two warned storms only match if their weather matches. When the
  // weather alone is higher, the weather wins.
  const lifted = floor.floor > 0 ? floor.floor + WEATHER_ON_TOP * raw : 0;
  const score = Math.max(raw, lifted);
  return {
    score, raw, band: bandFor(score),
    floor: floor.floor > 0 ? { ...floor, onTop: WEATHER_ON_TOP * raw, lifted } : null,
    floorApplied: lifted > raw,
    factors,
    // Single factors with no data. (A bonus is only "missing" because one of these is.)
    missing: factors.filter((f) => f.missing && !f.combo && !f.extra).map((f) => f.key),
  };
}

/* ------------------------------------------------------------------ */
/* Anomaly Score                                                       */
/* ------------------------------------------------------------------ */

/**
 * Anomaly factors (weights sum to 1). `sigmaFloor` keeps the z-score finite
 * when the 30-year record has (almost) no spread, e.g. snowfall in July.
 */
export const ANOMALY_FACTORS = [
  { key: 'feelsLikeF',         label: 'Feels-like temperature', weight: 0.35, unit: '°F', sigmaFloor: 1 },
  { key: 'dewPointF',          label: 'Dew point',              weight: 0.10, unit: '°F', sigmaFloor: 1 },
  { key: 'windMph',            label: 'Sustained wind',         weight: 0.10, unit: 'mph', sigmaFloor: 1 },
  { key: 'gustMph',            label: 'Wind gusts',             weight: 0.10, unit: 'mph', sigmaFloor: 1 },
  { key: 'precip12hIn',        label: 'Precipitation (12 h)',   weight: 0.15, unit: 'in', sigmaFloor: 0.02 },
  { key: 'snow12hIn',          label: 'Snowfall (12 h)',        weight: 0.10, unit: 'in', sigmaFloor: 0.2 },
  { key: 'skyPct',             label: 'Cloud cover',            weight: 0.05, unit: '%', sigmaFloor: 5 },
  { key: 'pressureChange3hMb', label: 'Pressure change (3 h)',  weight: 0.05, unit: 'mb', sigmaFloor: 0.3 },
];

/** Impact factors that have no free 30-year record, so they cannot enter the Anomaly Score. */
export const NO_CLIMATOLOGY = [
  { key: 'visibility', label: 'Visibility', reason: 'the reanalysis archive has no visibility' },
  { key: 'thunder', label: 'Thunder', reason: 'no 30-year lightning record in the free archive' },
  { key: 'ice', label: 'Ice accretion', reason: 'the archive does not separate freezing rain' },
  { key: 'airQuality', label: 'Air quality', reason: 'air-quality records start in the 2010s, not 30 years ago' },
  { key: 'uv', label: 'UV index', reason: 'no 30-year UV record in the free archive' },
];

/**
 * Rain and snow totals are lopsided (most hours have none), so a mean and
 * standard deviation make an ordinary wet day look like a 5–6σ event. For
 * these the normals also keep how often it was dry and a few percentiles, and
 * z comes from rarity instead: the share of the record that was drier,
 * converted to the matching point on a bell curve. Past the wettest reading
 * on record, z keeps climbing in a straight line (no cap).
 */
export const RARITY_VARS = ['precip12hIn', 'snow12hIn'];
/** Percentile levels the normals keep for RARITY_VARS, between "dry" and "most on record". */
export const RARITY_P = [0.25, 0.5, 0.75, 0.9, 0.95, 0.975, 0.99, 0.995];
const DRY_IN = 0.0005;

/** Inverse of the standard normal CDF (Acklam's approximation, |error| < 1.2e-9). */
export function inverseNormal(p) {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - lo) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * z from rarity for a lopsided total. st.q = [share dry, value at each RARITY_P, most on record].
 * Returns { z, p, beyondRecord }. Dry when dry is usual (half the record or more) is z = 0.
 */
export function rarityZ(x, st, sigmaFloor) {
  const [dry, ...rest] = st.q;
  const vals = rest.slice(0, RARITY_P.length), max = rest[RARITY_P.length];
  const n = Math.max(2, st.n);
  const pTop = 1 - 1 / (2 * n);
  if (!(x > DRY_IN)) {
    // a tie with every dry reading: the point of that group closest to the median
    const p = dry >= 0.5 ? 0.5 : Math.max(dry, 1 / (2 * n));
    return { z: inverseNormal(p), p, beyondRecord: false };
  }
  if (x > max) {
    // past the wettest on record: a straight line with the slope of the top of the record
    const zTop = inverseNormal(pTop);
    const v99 = vals[RARITY_P.indexOf(0.99)];
    const slope = max - v99 > 1e-6 ? (zTop - inverseNormal(0.99)) / (max - v99) : 1 / sigmaFloor;
    return { z: zTop + (x - Math.max(max, 0)) * slope, p: pTop, beyondRecord: true };
  }
  // the record's CDF, straight lines between its stored points
  const pts = [[0, dry]];
  RARITY_P.forEach((pp, i) => { if (pp > dry && vals[i] > pts[pts.length - 1][0]) pts.push([vals[i], pp]); });
  if (max > pts[pts.length - 1][0]) pts.push([max, pTop]);
  let p = pts[pts.length - 1][1];
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const [v0, p0] = pts[i - 1], [v1, p1] = pts[i];
      p = p0 + ((p1 - p0) * (x - v0)) / (v1 - v0);
      break;
    }
  }
  p = Math.min(pTop, Math.max(1 / (2 * n), p));
  return { z: inverseNormal(p), p, beyondRecord: false };
}

/**
 * @param {object} current values keyed like ANOMALY_FACTORS (feelsLikeF, dewPointF, …)
 * @param {object} climo { [key]: { mean, std, n } } for this location, date ±7 days and hour
 */
export function computeAnomaly(current, climo) {
  const rows = ANOMALY_FACTORS.map((f) => {
    const v = current ? current[f.key] : null;
    const st = climo ? climo[f.key] : null;
    if (v == null || !st || st.n < 30 || st.mean == null) {
      return { key: f.key, label: f.label, unit: f.unit, weight: f.weight, missing: true, points: 0 };
    }
    if (st.q && RARITY_VARS.includes(f.key)) {
      const { z, p, beyondRecord } = rarityZ(v, st, f.sigmaFloor);
      return { key: f.key, label: f.label, unit: f.unit, weight: f.weight, missing: false, value: v, mean: st.mean, std: st.std, n: st.n, z, rarity: { p, q: st.q, beyondRecord } };
    }
    const sigma = Math.max(st.std, f.sigmaFloor);
    const z = (v - st.mean) / sigma;
    return { key: f.key, label: f.label, unit: f.unit, weight: f.weight, missing: false, value: v, mean: st.mean, std: st.std, sigma, n: st.n, z };
  });
  const available = rows.filter((r) => !r.missing);
  const wSum = available.reduce((s, r) => s + r.weight, 0);
  if (wSum === 0) {
    return { score: null, band: null, factors: rows, missing: rows.map((r) => r.key) };
  }
  for (const r of available) {
    r.weightUsed = r.weight / wSum;
    r.points = (100 / 3) * r.weightUsed * Math.abs(r.z);
  }
  const score = available.reduce((s, r) => s + r.points, 0);
  return {
    score, band: bandFor(score), factors: rows,
    weightCoverage: wSum,
    missing: rows.filter((r) => r.missing).map((r) => r.key),
  };
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export function fmt(x, digits = 0) {
  if (x == null || Number.isNaN(x)) return '—';
  const v = Number(x).toFixed(digits);
  return v === '-0' || /^-0\.0+$/.test(v) ? v.slice(1) : v;
}
