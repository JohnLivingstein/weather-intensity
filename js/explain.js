// Weather Intensity — the worked arithmetic behind every number in the breakdown.
// Pure functions (no DOM, no network): given a factor as stored in the report,
// return the steps with the real numbers plugged in, so each point can be
// checked by hand. The app renders these; the tests check them.

import { COMFORT_POINT_F, THERMAL, PRECIP_TYPES, ANOMALY_FACTORS, HAIL, WIND, COMBINATIONS, STORM_REPORTS, RARITY_P, bandFor, dayBandFor, BANDS, DAY_AVERAGE_SCALE, fmt } from './scoring.js';
import { ROADS } from './roads.js';

export const MINUS = '−';

/** A number for a worked step: at most `d` decimals, trailing zeros dropped, true minus sign. */
export function num(x, d = 2) {
  if (x == null || !Number.isFinite(Number(x))) return '—';
  let v = Number(x).toFixed(d);
  if (v.includes('.')) v = v.replace(/0+$/, '').replace(/\.$/, '');
  if (v === '-0') v = '0';
  return v.replace(/^-/, MINUS);
}

/** Fixed decimals with a true minus sign (for s, z and points, where the width should stay steady). */
export function fixed(x, d) {
  return fmt(x, d).replace(/^-/, MINUS);
}

/** "+1.32" / "−1.04" / "0". */
export function signed(x, d = 2) {
  const s = num(x, d);
  return s.startsWith(MINUS) || s === '0' ? s : `+${s}`;
}

/* ------------------------------------------------------------------ */
/* Impact factors                                                      */
/* ------------------------------------------------------------------ */

const UNIT = {
  thermal: (x) => `${x}°`,
  precip: (x) => `${x} in/hr`,
  gust: (x) => `${x} mph`,
  wind: (x) => `${x} mph`,
  visibility: (x) => `${x} mi`,
  thunder: (x) => `${x}%`,
  hail: (x) => `${x} in²`,
  ice: (x) => `${x} in`,
  snow: (x) => `${x} in`,
  airQuality: (x) => `AQI ${x}`,
  humidity: (x) => `${x}°F`,
  uv: (x) => `UV ${x}`,
  sky: (x) => `${x}%`,
  pressure: (x) => `${x} mb`,
};

// Why each severe benchmark (s = 1) sits where it does. Same sources as METHODOLOGY.md §2.3.
const SEVERE_WHY = {
  precip: 'NWS "heavy rain"',
  gust: 'NWS High Wind Warning',
  wind: 'NWS High Wind Warning',
  visibility: 'NWS Dense Fog Advisory / Blizzard Warning',
  thunder: 'NWS: storms expected',
  ice: 'NWS Ice Storm Warning',
  snow: 'NWS Winter Storm Warning',
  airQuality: 'unhealthy for everyone, EPA',
  humidity: 'oppressive',
  uv: 'EPA "Very High"',
  sky: 'overcast',
  pressure: 'reported as changing rapidly',
};

/** Which side of 65 °F a feels-like factor is on, read from its severe reference. */
function thermalSide(f) {
  return f.reference === COMFORT_POINT_F - THERMAL.coldReferenceF ? 'cold' : 'hot';
}

function measuredText(f, unit, d) {
  switch (f.key) {
    case 'thermal': {
      const cold = thermalSide(f) === 'cold';
      const fl = cold ? COMFORT_POINT_F - f.value : COMFORT_POINT_F + f.value;
      return `${num(fl, 1)}°F feels-like, which is ${num(f.value, d)}° ${cold ? 'below' : 'above'} ${COMFORT_POINT_F}°F`;
    }
    case 'precip': {
      if (!(f.value > 0)) return 'Nothing falling: 0 in/hr';
      const mult = f.multiplier || 1;
      const type = (PRECIP_TYPES[f.precipType]?.label || 'Rain').toLowerCase();
      if (f.precipTerms?.some((t) => t.as === 'beyond') && f.precipIn != null) {
        const say = (t) => (t.as === 'rain' ? `${num(t.in, 3)} as rain × 1`
          : t.as === 'beyond' ? `${num(t.in, 3)} beyond that × ${t.mult} (counted like snow)`
            : `${num(t.in, 3)} × ${t.mult} (${type} multiplier, up to its severe rate of ${num(PRECIP_TYPES[f.precipType].severeRate, 3)} in/hr)`);
        return `${num(f.precipIn, 3)} in/hr of ${type}: ${f.precipTerms.map(say).join(' + ')} = ${num(f.value, 3)} in/hr rain-equivalent`;
      }
      if (f.asRainIn > 0 && f.precipIn != null) {
        const typed = f.precipIn - f.asRainIn;
        return `${num(f.precipIn, 3)} in/hr in the station's gauge. The ${type} it reported can hold at most ${num(typed, 3)} in/hr of water, `
          + `so ${num(typed, 3)} × ${mult} (${type} multiplier) + ${num(f.asRainIn, 3)} as rain × 1 = ${num(f.value, 3)} in/hr rain-equivalent`;
      }
      return `${num(f.value / mult, 3)} in/hr of ${type} × ${mult} (${type} multiplier) = ${num(f.value, 3)} in/hr rain-equivalent`;
    }
    case 'pressure': {
      const sign = String(f.display || '').trim().charAt(0);
      const dir = sign === '+' ? 'Rose' : sign === MINUS || sign === '-' ? 'Fell' : 'Changed';
      return `${dir} ${num(f.value, d)} mb in 3 h (rising and falling count the same)`;
    }
    case 'thunder':
      if (/reported/i.test(f.display || '')) return 'Thunder reported now: counted as 100%';
      return unit(num(f.value, d));
    case 'hail': {
      const size = f.hailIn ?? Math.sqrt(f.value);
      if (!(size > 0)) return 'No hail expected: size 0, so size² = 0';
      return `${num(size, 2)} in stones, scored on size²: ${num(size, 2)} × ${num(size, 2)} = ${num(f.value, d)}`;
    }
    case 'gust':
    case 'wind': {
      if (!windSquared(f)) {
        const w = f.key === 'gust' ? WIND.gust : WIND.sustained;
        // below the warning level wind counts by its speed (rows saved v31–v36 used speed² throughout)
        return f.reference === w.referenceMph && f.value <= w.referenceMph
          ? `${unit(num(f.value, d))}, counted by its speed up to ${w.referenceMph} mph (past it, by speed², its force)`
          : unit(num(f.value, d));
      }
      const v = f.speedMph ?? Math.sqrt(f.value);
      return `${num(v, 2)} mph, scored on speed² (wind force): ${num(v, 2)} × ${num(v, 2)} = ${num(f.value, d)}`;
    }
    default:
      return unit(num(f.value, d));
  }
}

/**
 * The benchmarks of a wind factor scored on speed², or null for one scored on
 * plain mph, which is explained that way. Since v37 wind is scored on speed²
 * only past the warning level (58 mph gusts, 40 mph sustained); v31–v36 scored
 * all of it on speed², and rows saved before v31 none of it.
 */
function windSquared(f) {
  const w = f.key === 'gust' ? WIND.gust : f.key === 'wind' ? WIND.sustained : null;
  return w && f.onset === w.onsetMph ** 2 && f.reference === w.referenceMph ** 2 ? w : null;
}

function onsetText(f, unit, d) {
  if (f.key === 'hail') return `${num(HAIL.onsetIn)} in (marble): size² = ${num(f.onset, d)}`;
  const w = windSquared(f);
  if (w) return `${num(w.onsetMph)} mph: speed² = ${num(f.onset, d)} (the force scale's zero; below ${num(w.referenceMph)} mph wind counts from ${num(w.lightOnsetMph)} mph)`;
  if (f.key === 'thermal') {
    const cold = thermalSide(f) === 'cold';
    return `${num(f.onset, d)}° from ${COMFORT_POINT_F}°F (${num(cold ? COMFORT_POINT_F - f.onset : COMFORT_POINT_F + f.onset)}°F feels-like)`;
  }
  return unit(num(f.onset, d));
}

function severeText(f, unit, d) {
  if (f.key === 'thermal') {
    const cold = thermalSide(f) === 'cold';
    const t = cold ? THERMAL.coldReferenceF : THERMAL.heatReferenceF;
    return `${num(f.reference, d)}° from ${COMFORT_POINT_F}°F (${num(t)}°F, NWS Extreme ${cold ? 'Cold' : 'Heat'} Warning)`;
  }
  if (f.key === 'hail') return `${num(HAIL.referenceIn)} in (quarter, NWS severe hail): size² = ${num(f.reference, d)}`;
  const why = SEVERE_WHY[f.key];
  const w = windSquared(f);
  if (w) return `${num(w.referenceMph)} mph (${why}): speed² = ${num(f.reference, d)}`;
  return why ? `${unit(num(f.reference, d))} (${why})` : unit(num(f.reference, d));
}

/** Short labels for the ends of the little onset → severe picture. */
function scaleLabels(f, unit, d) {
  if (f.key === 'thermal') {
    const cold = thermalSide(f) === 'cold';
    return {
      start: `${num(cold ? COMFORT_POINT_F - f.onset : COMFORT_POINT_F + f.onset)}°F`,
      severe: `${num(cold ? THERMAL.coldReferenceF : THERMAL.heatReferenceF)}°F`,
    };
  }
  if (f.key === 'hail') return { start: `${num(HAIL.onsetIn)} in`, severe: `${num(HAIL.referenceIn)} in` };
  const w = windSquared(f);
  if (w) return { start: `${num(w.onsetMph)} mph`, severe: `${num(w.referenceMph)} mph` };
  return { start: unit(num(f.onset, d)), severe: unit(num(f.reference, d)) };
}

export function sVerdict(s) {
  if (!(s > 0)) return 'Not past the point where it starts to count, so it adds 0 points.';
  if (s < 0.995) return `${s < 0.01 ? 'Under 1%' : `${Math.round(s * 100)}%`} of the way from where it starts counting to severe.`;
  if (s <= 1.005) return 'Right at the severe benchmark: the full weight.';
  return `${fixed(s, 2)} times the distance to severe: past the benchmark and still counting (there is no cap).`;
}

/**
 * Step-by-step working for one Impact factor.
 * @returns {{status:'scoring'|'zero'|'missing', steps:{label:string,text:string,math?:boolean}[], verdict:string, scale?:{s:number,start:string,severe:string}}}
 */
export function explainImpactFactor(f) {
  if (f.combo) return explainCombo(f);
  if (f.key === 'roads') return explainRoads(f);
  if (f.extra) return explainReports(f);
  if (f.missing) {
    return { status: 'missing', steps: [], verdict: 'No data right now, so it counts as 0 until data comes back.' };
  }
  if (f.value == null || f.onset == null || f.reference == null) {
    // Days saved on the phone before version 20 kept only the result.
    return { status: f.points > 0 ? 'scoring' : 'zero', steps: [], verdict: `${f.scaleNote ? `${f.scaleNote}. ` : ''}Saved before the step-by-step view, so only its points were kept: s = ${fixed(f.s, 3)}, points = ${fixed(f.points, 2)}.` };
  }
  const unit = UNIT[f.key] || ((x) => x);
  const d = f.key === 'precip' ? 3 : f.key === 'hail' ? 4 : windSquared(f) ? 1 : 2; // hail: size² needs 4 places (1.75² = 3.0625)
  // "Lower is worse" (visibility): write it the other way round so both parts stay positive.
  const flipped = f.reference < f.onset;
  const a = flipped ? f.onset - f.value : f.value - f.onset;
  const b = flipped ? f.onset - f.reference : f.reference - f.onset;
  const top = flipped ? `${num(f.onset, d)} − ${num(f.value, d)}` : `${num(f.value, d)} − ${num(f.onset, d)}`;
  const bottom = flipped ? `${num(f.onset, d)} − ${num(f.reference, d)}` : `${num(f.reference, d)} − ${num(f.onset, d)}`;
  const ratio = a / b;
  const end = ratio < 0 ? `${fixed(ratio, 3)}, below where it starts, so s = 0` : fixed(f.s, 3);

  const steps = [
    { label: 'Now', text: measuredText(f, unit, d) },
    { label: 'Starts counting at', text: onsetText(f, unit, d) },
    { label: `Severe (full ${f.weight} pts)`, text: severeText(f, unit, d) },
    { label: 'Share of the way (s)', text: `(${top}) ÷ (${bottom}) = ${num(a, d)} ÷ ${num(b, d)} = ${end}`, math: true },
    { label: 'Points', text: `weight × s = ${f.weight} × ${fixed(f.s, 3)} = ${fixed(f.points, 2)}`, math: true },
  ];
  return {
    status: f.points > 0 ? 'scoring' : 'zero',
    steps,
    verdict: sVerdict(f.s),
    scale: { s: f.s, ...scaleLabels(f, unit, d) },
  };
}

/** A worse-together bonus: weight × s of one hazard × s of the other. */
function explainCombo(f) {
  const def = COMBINATIONS.find((k) => k.key === f.key);
  const aName = def?.aName || 'first', bName = def?.bName || 'second';
  const why = def ? `because ${def.why}` : '';
  if (f.missing) return { status: 'missing', steps: [], verdict: f.reason || `Needs both ${aName} and ${bName}.` };
  if (f.a == null || f.b == null) {
    return { status: f.points > 0 ? 'scoring' : 'zero', steps: [], verdict: `${f.scaleNote || ''}. Saved before the step-by-step view, so only its points were kept.` };
  }
  const bNote = f.key === 'blowingSnow' ? ' (falling rate at the snow multiplier + new snow, each as s)'
    : f.bDetail ? `: ${f.bDetail}` : '';
  const capped = f.key === 'windRain'; // its cold-rain share stops at 1
  return {
    status: f.points > 0 ? 'scoring' : 'zero',
    steps: [
      { label: `${cap(aName)} (s)`, text: `${fixed(f.a, 3)}, the same s its own factor uses` },
      { label: `${cap(bName)} (s)`, text: `${fixed(f.b, 3)}${bNote}` },
      { label: 'Bonus', text: `weight × ${aName} × ${bName} = ${f.weight} × ${fixed(f.a, 3)} × ${fixed(f.b, 3)} = ${fixed(f.points, 2)}`, math: true },
    ],
    verdict: capped
      ? `Counts only when both are happening, ${why}. Cold rain stops at 1 (soaked is soaked), so steady rain at 50 °F or colder with 58 mph gusts adds ${f.weight}, and only stronger wind adds more.`
      : `Counts only when both are happening, ${why}. With both at severe (s = 1) it adds ${f.weight}; with both at twice severe, 4 × ${f.weight}.`,
  };
}

/** Storm reports nearby: 20 points per unit, each report's units × closeness, strongest of each kind. */
function explainReports(f) {
  const { radiusMi, pointsPerUnit, kinds } = STORM_REPORTS;
  const reps = f.reports || [];
  const steps = reps.map((r) => {
    const units = r.units ?? kinds[r.kind]?.units(r) ?? 0;
    const reach = r.reachMi ?? kinds[r.kind]?.radiusMi ?? radiusMi;
    const close = r.closeness ?? Math.max(0, 1 - r.distanceMi / reach);
    const full = units * close;
    const less = r.hailDeducted ? ` − ${num(r.hailDeducted / pointsPerUnit, 3)} already counted in Hail size = ${num(full - r.hailDeducted / pointsPerUnit, 3)}` : '';
    return {
      label: `${kinds[r.kind]?.describe(r) || r.typetext}, ${num(r.distanceMi, 1)} mi${r.dir ? ` ${r.dir}` : ''}`,
      text: `${num(units, 2)} units × closeness (1 − ${num(r.distanceMi, 1)} ÷ ${reach} = ${num(close, 3)}) = ${num(full, 3)}${less}`,
      math: true,
    };
  });
  if (reps.length) steps.push({ label: 'Points', text: `${pointsPerUnit} × ${num(f.s, 3)} units = ${fixed(f.points, 2)}`, math: true });
  return {
    status: f.points > 0 ? 'scoring' : 'zero',
    steps,
    verdict: reps.length
      ? `What people actually reported nearby: tornadoes and hail within 5 miles, wind and flooding within ${radiusMi}. The strongest report of each kind counts, closer counts more, different kinds add up, and hail only adds what goes beyond the Hail size factor.`
      : `No storm reports nearby.`,
  };
}

/** Slick roads nearby: the worst road sensor's slickness × closeness, plus crashes on wintry roads. */
function explainRoads(f) {
  const { pointsPerUnit, stationReachMi, crashReachMi, crashUnit } = ROADS;
  const d = f.roadDetail || {};
  const steps = [];
  if (d.worst) {
    const w = d.worst;
    steps.push({
      label: `${w.surface} at ${w.name}, ${num(w.distanceMi, 1)} mi ${w.dir}`,
      text: `slickness ${num(w.slick, 1)} × closeness (1 − ${num(w.distanceMi, 1)} ÷ ${stationReachMi} = ${num(w.closeness, 3)}) = ${num(w.slick * w.closeness, 3)}`,
      math: true,
    });
  }
  if (d.crashCount) {
    steps.push(d.wintry
      ? { label: `${d.crashCount} crash${d.crashCount > 1 ? 'es' : ''} within ${crashReachMi} mi`, text: `each ${crashUnit} × closeness (1 − miles ÷ ${crashReachMi}), added up = ${num(d.crashUnits, 3)}`, math: true }
      : { label: `${d.crashCount} crash${d.crashCount > 1 ? 'es' : ''} within ${crashReachMi} mi`, text: 'not counted: the roads aren\'t wintry, so these are ordinary traffic' });
  }
  if (d.worst || d.crashUnits) steps.push({ label: 'Points', text: `${pointsPerUnit} × ${num(f.s, 3)} = ${fixed(f.points, 2)}`, math: true });
  const why = d.wintry ? ` Roads count as wintry here: ${d.why.join('; ')}.` : '';
  return {
    status: f.points > 0 ? 'scoring' : 'zero',
    steps,
    verdict: `What the pavement sensors in the road report (state DOT road weather stations): ice or snow on the road counts 1, slush, frost or a wet road at or below 32 °F counts 0.5, the worst station within ${stationReachMi} mi counts, closer counts more. Crashes (MDOT, Michigan) only add points when the roads are wintry; on dry or wet roads they're traffic, not weather.${why}`,
  };
}

const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);

/* ------------------------------------------------------------------ */
/* Anomaly factors                                                     */
/* ------------------------------------------------------------------ */

function anomalyUnit(u) {
  if (u === '°F') return (x) => `${x}°F`;
  if (u === '%') return (x) => `${x}%`;
  return (x) => `${x} ${u}`;
}

/**
 * Step-by-step working for one Anomaly factor.
 * @param {object} r  a row of anomaly.factors
 * @param {number} coverage  sum of the base weights of the factors that have data (anomaly.weightCoverage)
 */
export function explainAnomalyFactor(r, coverage = 1) {
  if (r.missing) {
    return { status: 'missing', steps: [], verdict: 'No reading or no 30-year record right now, so it is left out and the other weights are scaled up to add to 1.' };
  }
  const unit = anomalyUnit(r.unit);
  const def = ANOMALY_FACTORS.find((x) => x.key === r.key);
  if (r.rarity) return explainRarity(r, coverage, unit);
  const sigma = r.sigma ?? Math.max(r.std, def?.sigmaFloor ?? 0);
  const weightUsed = r.weightUsed ?? r.weight;
  const steps = [
    { label: 'Now', text: unit(num(r.value, 2)) },
    { label: 'Normal', text: `${unit(num(r.mean, 2))} on average, typical spread (σ) ${num(r.std, 2)}${r.n ? `, from ${r.n.toLocaleString('en-US')} hourly readings` : ''}` },
  ];
  if (sigma > r.std + 1e-9) {
    steps.push({ label: 'σ used', text: `${num(sigma, 2)}: the minimum for this factor, because the record barely varies at this time of year` });
  }
  steps.push({
    label: 'z',
    text: `(now − normal) ÷ σ = (${num(r.value, 2)} − ${num(r.mean, 2)}) ÷ ${num(sigma, 2)} = ${signed(r.value - r.mean, 2)} ÷ ${num(sigma, 2)} = ${signed(r.z, 3)}`,
    math: true,
  });
  if (Math.abs(weightUsed - r.weight) > 1e-9) {
    steps.push({ label: 'Weight', text: `${num(r.weight, 2)} ÷ ${num(coverage, 2)} (only the factors with data count) = ${num(weightUsed, 3)}`, math: true });
  } else {
    steps.push({ label: 'Weight', text: num(r.weight, 2) });
  }
  steps.push({
    label: 'Points',
    text: `33.33 × weight × |z| = 33.33 × ${num(weightUsed, 3)} × ${num(Math.abs(r.z), 3)} = ${fixed(r.points, 2)}`,
    math: true,
  });
  const az = Math.abs(r.z);
  const verdict = az < 0.05
    ? 'Right at normal for this place, date and hour.'
    : `${fixed(az, 1)} standard deviations ${r.z > 0 ? 'above' : 'below'} normal. Above and below count the same.`;
  return { status: r.points > 0 ? 'scoring' : 'zero', steps, verdict, scale: { z: r.z, normal: unit(num(r.mean, Math.abs(r.mean) < 1 ? 2 : 1)) } };
}

/** A rain or snow total, scored by rarity (scoring.js rarityZ). */
function explainRarity(r, coverage, unit) {
  const { p, q, beyondRecord } = r.rarity;
  const [dry, ...rest] = q;
  const vals = rest.slice(0, RARITY_P.length), max = rest[RARITY_P.length];
  const v90 = vals[RARITY_P.indexOf(0.9)], v99 = vals[RARITY_P.indexOf(0.99)];
  const wetWord = r.key === 'snow12hIn' ? 'snowier' : 'wetter';
  const noneWord = r.key === 'snow12hIn' ? 'no snow' : 'dry';
  const weightUsed = r.weightUsed ?? r.weight;
  const steps = [
    { label: 'Now', text: unit(num(r.value, 2)) },
    { label: 'The record', text: `${num(dry * 100, 0)}% of ${(r.n || 0).toLocaleString('en-US')} hourly readings were ${noneWord}; 90% were at most ${unit(num(v90, 2))}, 99% at most ${unit(num(v99, 2))}, the most ${unit(num(max, 2))}` },
    {
      label: 'How rare',
      text: beyondRecord ? `More than the most on record (${unit(num(max, 2))})`
        : !(r.value > 0.0005) ? (dry >= 0.5 ? `${cap(noneWord)}, as most of the record is` : `${cap(noneWord)}, which only ${num(dry * 100, 0)}% of the record was`)
          : `${cap(wetWord)} than ${num(p * 100, 1)}% of the record`,
    },
    {
      label: 'z',
      text: beyondRecord ? `the record's top, extended in a straight line with the slope of its top 1% = ${signed(r.z, 3)}`
        : `the point on a bell curve with ${num(p * 100, 1)}% below it = ${signed(r.z, 3)}`,
      math: true,
    },
  ];
  steps.push(Math.abs(weightUsed - r.weight) > 1e-9
    ? { label: 'Weight', text: `${num(r.weight, 2)} ÷ ${num(coverage, 2)} (only the factors with data count) = ${num(weightUsed, 3)}`, math: true }
    : { label: 'Weight', text: num(r.weight, 2) });
  steps.push({ label: 'Points', text: `33.33 × weight × |z| = 33.33 × ${num(weightUsed, 3)} × ${num(Math.abs(r.z), 3)} = ${fixed(r.points, 2)}`, math: true });
  const az = Math.abs(r.z);
  return {
    status: r.points > 0 ? 'scoring' : 'zero',
    steps,
    verdict: `${az < 0.05 ? 'Right at normal.' : `As rare as ${fixed(az, 1)} standard deviations ${r.z > 0 ? 'above' : 'below'} normal.`} Rain and snow totals are scored by how rare they are, because most hours have none: an average and spread would make an ordinary wet day look like a once-in-decades one.`,
    scale: { z: r.z, normal: unit(num(r.mean, Math.abs(r.mean) < 1 ? 2 : 1)) },
  };
}

/* ------------------------------------------------------------------ */
/* Totals                                                              */
/* ------------------------------------------------------------------ */

/** "3.75 + 2.04 + 0.52 = 6.31", largest first; "0" when nothing adds points. */
export function sumLine(pointsList, total) {
  const terms = pointsList.filter((p) => p > 0).sort((x, y) => y - x).map((p) => fixed(p, 2));
  if (!terms.length) return `0 = ${fixed(total || 0, 2)}`;
  if (terms.length === 1) return `${terms[0]}`;
  return `${terms.join(' + ')} = ${fixed(total, 2)}`;
}

/** The whole number the app shows: rounded down, so it never crosses into the next band. */
export function shownScore(x) {
  return Math.floor(x + 1e-9);
}

/**
 * The day average with its arithmetic, e.g. "Day average 12 (Calm): the 24
 * hourly scores add up to 290.4, and 290.4 ÷ 24 = 12.1." `scores` are the
 * day's hourly scores; `parts` (optional) says where they came from.
 */
export function explainDayAverage(scores, { parts = '' } = {}) {
  const list = (scores || []).filter(Number.isFinite);
  if (!list.length) return null;
  const sum = list.reduce((a, b) => a + b, 0), n = list.length, avg = sum / n;
  // Day averages are read on their own scale: the band names at half the hourly numbers.
  const band = dayBandFor(avg);
  const next = BANDS[BANDS.findIndex((b) => b.key === band.key) + 1];
  const range = next ? `${band.min}–${next.min / DAY_AVERAGE_SCALE}` : `${band.min} and up`;
  const whole = n === 24 ? 'the 24 hourly scores' : `the ${n} hourly scores${parts ? '' : ' it has'}`;
  return {
    avg, sum, hours: n, band,
    text: `Day average ${shownScore(avg)} (${band.dayLabel}): ${whole}${parts ? ` (${parts})` : ''} add up to ${fixed(sum, 1)}, `
      + `and ${fixed(sum, 1)} ÷ ${n} = ${fixed(avg, 1)}. On the day-average scale ${range} is a ${band.dayLabel}: `
      + `the bands sit at half the hourly numbers, because holding a score all day is rarer than touching it for an hour.`,
  };
}
