// Weather Intensity — scoring engine.
// Pure functions only (no network, no DOM) so the same code runs in the app,
// the unit tests and the live command-line check. Every number here is
// documented in METHODOLOGY.md; keep the two in sync.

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
// as dangerous as 0.30 in/hr of heavy rain). See METHODOLOGY.md §3.2.
// Hail's water is scored as rain here; the stones themselves are scored by
// the Hail factor (size from the NWS warning or a station report).
export const PRECIP_TYPES = {
  rain:         { label: 'Rain',          multiplier: 1,  severeRate: 0.30 },
  snow:         { label: 'Snow',          multiplier: 6,  severeRate: 0.05 },
  sleet:        { label: 'Sleet',         multiplier: 12, severeRate: 0.025 },
  freezingRain: { label: 'Freezing rain', multiplier: 25, severeRate: 0.012 },
};

/** Highest multiplier among the types falling (mixed precipitation is scored as its worst component). */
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
      if (c.precipRateIn == null) return null;
      const rate = Math.max(0, c.precipRateIn);
      let m = precipMultiplier(c.precipTypes);
      if (!m && rate > 0) {
        const t = inferPrecipType(c.tempF);
        m = { type: t, ...PRECIP_TYPES[t], inferred: true };
      }
      const mult = m ? m.multiplier : 1;
      const value = rate * mult;
      return {
        value, onset: 0, reference: PRECIP_REFERENCE_IN_HR,
        display: rate > 0
          ? `${fmt(rate, rate < 0.01 ? 3 : 2)} in/hr ${m.label.toLowerCase()}${m.inferred ? ' (type guessed from temperature)' : ''} × ${mult} = ${fmt(value, value < 0.01 ? 3 : 2)}`
          : 'None falling',
        scaleNote: 'onset 0 → severe 0.30 in/hr rain-equivalent',
        precipType: m ? m.type : null, multiplier: mult,
      };
    },
  },
  {
    key: 'gust', label: 'Wind gusts', weight: 8, unit: 'mph',
    inputs: ['gustMph'],
    measure(c) {
      const g = c.gustMph ?? c.windMph;
      if (g == null) return null;
      return { value: g, onset: 15, reference: 58, display: `${fmt(g, 0)} mph`, scaleNote: 'onset 15 → severe 58 mph' };
    },
  },
  {
    key: 'wind', label: 'Sustained wind', weight: 5, unit: 'mph',
    inputs: ['windMph'],
    measure(c) {
      if (c.windMph == null) return null;
      return { value: c.windMph, onset: 10, reference: 40, display: `${fmt(c.windMph, 0)} mph`, scaleNote: 'onset 10 → severe 40 mph' };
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
        display: d > 0 ? `${fmt(d, Number.isInteger(d) ? 0 : 2)} in hail` : 'None expected',
        scaleNote: 'onset ½ in → severe 1 in (quarter), scored on size²',
        hailIn: d,
      };
    },
  },
  {
    key: 'ice', label: 'Ice accretion (12 h)', weight: 3, unit: 'in',
    inputs: ['ice12hIn'],
    measure(c) {
      if (c.ice12hIn == null) return null;
      return { value: c.ice12hIn, onset: 0, reference: 0.25, display: `${fmt(c.ice12hIn, 2)} in`, scaleNote: 'onset 0 → severe 0.25 in' };
    },
  },
  {
    key: 'snow', label: 'New snow (12 h)', weight: 2, unit: 'in',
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
/* NWS alert floors                                                    */
/* ------------------------------------------------------------------ */

export const ALERT_FLOORS = { advisory: 40, watch: 55, warning: 75, extreme: 90 };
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

/** Minimum for one alert: { level, floor } (0 for statements and non-weather alerts). */
export function alertFloor(alert) {
  const event = String(alert.event || '');
  const e = event.toLowerCase();
  if (NON_WEATHER_EVENTS.some((w) => e.includes(w))) return { level: 'none', floor: 0 };
  const threat = String(alert.damageThreat || '').toUpperCase();
  if (e.includes('tornado warning')) {
    const t = String(alert.tornadoDamageThreat || alert.damageThreat || '').toUpperCase();
    if (t === 'CATASTROPHIC' || e.includes('emergency')) return { level: 'tornadoEmergency', floor: TORNADO_FLOORS.catastrophic };
    if (t === 'CONSIDERABLE') return { level: 'tornadoConsiderable', floor: TORNADO_FLOORS.considerable };
    if (String(alert.tornadoDetection || '').toUpperCase() === 'OBSERVED') return { level: 'tornadoObserved', floor: TORNADO_FLOORS.observed };
    return { level: 'tornado', floor: TORNADO_FLOORS.warning };
  }
  if (alert.severity === 'Extreme' || e.includes('emergency') || threat === 'CATASTROPHIC') {
    return { level: 'extreme', floor: ALERT_FLOORS.extreme };
  }
  if (e.includes('warning')) return { level: 'warning', floor: ALERT_FLOORS.warning };
  if (e.includes('watch')) return { level: 'watch', floor: ALERT_FLOORS.watch };
  if (e.includes('advisory')) return { level: 'advisory', floor: ALERT_FLOORS.advisory };
  return { level: 'none', floor: 0 };
}

/** True when the alert's hazard window (onset→ends, falling back to effective→expires) contains time t. */
export function alertActiveAt(alert, t) {
  const time = +t;
  const start = alert.onset || alert.effective;
  const end = alert.ends || alert.expires;
  if (start && time < Date.parse(start)) return false;
  if (end && time >= Date.parse(end)) return false;
  return true;
}

/** Highest floor among alerts in effect at time t. */
export function alertFloorAt(alerts, t) {
  let best = { floor: 0, alert: null, level: 'none' };
  for (const a of alerts || []) {
    if (t != null && !alertActiveAt(a, t)) continue;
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
export const BANDS = [
  { key: 'calm',         min: 0,   label: 'Calm',         anomalyLabel: 'Near normal' },
  { key: 'noticeable',   min: 20,  label: 'Noticeable',   anomalyLabel: 'Noticeable' },
  { key: 'rough',        min: 40,  label: 'Rough',        anomalyLabel: 'Unusual' },
  { key: 'severe',       min: 70,  label: 'Severe',       anomalyLabel: 'Very unusual' },
  { key: 'extreme',      min: 100, label: 'Extreme',      anomalyLabel: 'Extreme' },
  { key: 'violent',      min: 150, label: 'Violent',      anomalyLabel: 'Exceptional' },
  { key: 'destructive',  min: 200, label: 'Destructive',  anomalyLabel: 'Historic' },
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

/* ------------------------------------------------------------------ */
/* Impact computation                                                  */
/* ------------------------------------------------------------------ */

/**
 * @param {object} c conditions: feelsLikeF, tempF, windMph, gustMph, precipRateIn,
 *   precipTypes[], visibilityMi, thunderPct, hailIn, ice12hIn, snow12hIn, aqi, dewPointF,
 *   uvIndex, skyPct, pressureChange3hMb, alerts[]
 * @param {object} [opts] { at: Date|number — time used to decide which alerts are in effect }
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
      hailIn: m.hailIn,
    };
  });
  const raw = factors.reduce((sum, f) => sum + f.points, 0);
  const floor = alertFloorAt(c.alerts, opts.at ?? null);
  // An alert sets a minimum, and the weather still adds a quarter of its points on
  // top of it, so two warned storms only match if their weather matches. When the
  // weather alone is higher, the weather wins.
  const lifted = floor.floor > 0 ? floor.floor + WEATHER_ON_TOP * raw : 0;
  const score = Math.max(raw, lifted);
  return {
    score, raw, band: bandFor(score),
    floor: floor.floor > 0 ? { ...floor, onTop: WEATHER_ON_TOP * raw, lifted } : null,
    floorApplied: lifted > raw,
    factors,
    missing: factors.filter((f) => f.missing).map((f) => f.key),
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
