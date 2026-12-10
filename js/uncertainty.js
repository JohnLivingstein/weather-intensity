// Weather Intensity — forecast uncertainty from an ensemble.
// The same Impact formula is run on each of the GFS ensemble's 31 members
// (31 slightly different versions of the forecast). How far apart their
// scores land says how sure the forecast is. Pure functions; see
// METHODOLOGY.md §5 ("How sure is the forecast?").

/** p-th percentile (0–100) of numbers, linear interpolation between ranks. */
export function percentile(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const r = (p / 100) * (v.length - 1);
  const lo = Math.floor(r), hi = Math.ceil(r);
  return v[lo] + (v[hi] - v[lo]) * (r - lo);
}

/**
 * The likely range around our score. The members' spread (10th → 90th
 * percentile, measured from their median) is laid around the app's own score,
 * so the range always contains the number shown and keeps the ensemble's
 * lopsidedness (e.g. "maybe a lot more snow, not much less"). Nothing is
 * capped; the low end stops at 0 only because scores can't be negative.
 * @returns {{lo:number, hi:number, plusMinus:number, p10:number, p50:number, p90:number, n:number}|null}
 */
export function likelyRange(score, memberScores) {
  const n = memberScores.filter(Number.isFinite).length;
  if (n < 5 || !Number.isFinite(score)) return null;
  const p10 = percentile(memberScores, 10), p50 = percentile(memberScores, 50), p90 = percentile(memberScores, 90);
  const down = Math.max(0, p50 - p10), up = Math.max(0, p90 - p50);
  return { lo: Math.max(0, score - down), hi: score + up, plusMinus: (down + up) / 2, p10, p50, p90, n };
}

/** Dew point (°F) from temperature (°F) and relative humidity (%), Magnus formula. */
export function dewPointFromRh(tF, rh) {
  if (tF == null || rh == null || rh <= 0) return null;
  const t = (tF - 32) / 1.8;
  const a = 17.625, b = 243.04;
  const g = Math.log(rh / 100) + (a * t) / (b + t);
  return ((b * g) / (a - g)) * 1.8 + 32;
}
