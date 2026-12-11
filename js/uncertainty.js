// Weather Intensity — forecast uncertainty from a multi-model ensemble.
// The same Impact formula is run on every member of several models'
// ensembles (GFS, ECMWF, ICON, GEM, UKMO: 161 slightly different versions of
// the forecast). How far apart their scores land says how sure the forecast
// is. A model's runs share its weight, however many runs it has, and models
// with finer grids weigh more (data.js modelWeight). Pure functions; see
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
 * p-th percentile (0–100) where each value carries a weight (a run's share of
 * its model's weight: fewer runs, more each; finer grid, more in total). Each
 * value sits at the middle of its share of the total weight; interpolates
 * between neighbours.
 */
export function weightedPercentile(values, weights, p) {
  const pairs = values.map((v, i) => [v, weights ? weights[i] : 1])
    .filter(([v, w]) => Number.isFinite(v) && w > 0).sort((a, b) => a[0] - b[0]);
  if (!pairs.length) return null;
  const total = pairs.reduce((t, [, w]) => t + w, 0);
  let cum = 0;
  const pts = pairs.map(([v, w]) => { const mid = cum + w / 2; cum += w; return [mid / total, v]; });
  const q = p / 100;
  if (q <= pts[0][0]) return pts[0][1];
  if (q >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i][0] >= q) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (q - x0)) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
}

/**
 * The likely range around our score. The members' spread (10th → 90th
 * percentile, measured from their median) is laid around the app's own score,
 * so the range always contains the number shown and keeps the ensemble's
 * lopsidedness (e.g. "maybe a lot more snow, not much less"). Nothing is
 * capped; the low end stops at 0 only because scores can't be negative.
 * @returns {{lo:number, hi:number, plusMinus:number, p10:number, p50:number, p90:number, n:number}|null}
 */
export function likelyRange(score, memberScores, weights = null) {
  const n = memberScores.filter(Number.isFinite).length;
  if (n < 5 || !Number.isFinite(score)) return null;
  const pct = (p) => (weights ? weightedPercentile(memberScores, weights, p) : percentile(memberScores, p));
  const p10 = pct(10), p50 = pct(50), p90 = pct(90);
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
