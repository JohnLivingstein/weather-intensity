// Weather Intensity — app controller: location, refresh, offline, rendering.
import { loadSnapshot, makeGetJSON, FALLBACK_LOCATION, localParts } from './data.js';
import { buildReport } from './report.js';
import { BANDS, bandRange, fmt } from './scoring.js';
import { explainImpactFactor, explainAnomalyFactor, sumLine, shownScore, fixed, MINUS } from './explain.js';
import { renderChart } from './chart.js';

const LS_REPORT = 'wi-last-report-v1';
const STALE_AFTER_MS = 5 * 60e3;   // refresh again when reopened after this long
const $ = (id) => document.getElementById(id);

const state = { report: null, loading: false, lastRefresh: 0, live: false };

/* ------------------------------------------------------------------ */
/* DOM helper (all API text goes in via textContent)                   */
/* ------------------------------------------------------------------ */
function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v;
    else n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}

const withUnit = (x, u) => `${String(x).replace(/^-/, MINUS)}${u === '°F' || u === '%' ? '' : ' '}${u}`;
const shown = (x) => Math.floor(x + 1e-9); // whole number that never crosses into the next band

function timeFmt(t, tz, opts = { hour: 'numeric', minute: '2-digit' }) {
  try { return new Intl.DateTimeFormat([], { ...opts, timeZone: tz || undefined }).format(new Date(t)); } catch { return new Date(t).toLocaleTimeString(); }
}
function agoText(t) {
  const min = Math.round((Date.now() - t) / 60e3);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr} h ${min % 60} min ago`;
  return `${Math.floor(hr / 24)} days ago`;
}

/* ------------------------------------------------------------------ */
/* Location                                                            */
/* ------------------------------------------------------------------ */
function getPosition() {
  return new Promise((resolve) => {
    const fallback = (reason) => resolve({ ...FALLBACK_LOCATION, source: 'fallback', reason });
    if (!('geolocation' in navigator)) return fallback('this browser has no location access');
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, source: 'gps' }),
      (err) => fallback(err.code === 1 ? 'location permission is off' : err.code === 3 ? 'location timed out' : 'location unavailable'),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 2 * 60e3 },
    );
  });
}

/* ------------------------------------------------------------------ */
/* Refresh                                                             */
/* ------------------------------------------------------------------ */
async function refresh() {
  if (state.loading) return;
  state.loading = true;
  document.body.classList.add('loading');
  setStatus('Finding your location…');
  try {
    const pos = await getPosition();
    setStatus('Fetching weather…');
    let done = 0;
    const snap = await loadSnapshot({
      lat: pos.lat, lon: pos.lon, getJSON: makeGetJSON(), storage: safeStorage(),
      onProgress: (step) => {
        if (step === 'climo-year') setStatus(`Building 30-year normals… ${++done}/30`);
      },
    });
    const usable = snap.grid || snap.obs || snap.om;
    if (!usable) throw new Error(Object.values(snap.errors)[0] || 'no weather source answered');
    const report = buildReport(snap, Date.now());
    report.location.source = pos.source;
    report.location.accuracy = pos.accuracy ?? null;
    report.location.reason = pos.reason ?? null;
    state.report = report;
    state.live = true;
    state.lastRefresh = Date.now();
    try { localStorage.setItem(LS_REPORT, JSON.stringify(report)); } catch { /* full */ }
    render(report, { live: true });
  } catch (e) {
    const cached = state.report || loadCached();
    if (cached) {
      render(cached, { live: false, error: e.message });
    } else {
      setStatus(`Couldn't load weather: ${e.message}`);
      showBanner(navigator.onLine === false ? 'You are offline and there is no saved result yet.' : `Couldn't load weather: ${e.message}`);
    }
  } finally {
    state.loading = false;
    document.body.classList.remove('loading');
  }
}

function safeStorage() {
  try { localStorage.setItem('wi-test', '1'); localStorage.removeItem('wi-test'); return localStorage; } catch { return null; }
}
function loadCached() {
  try { return JSON.parse(localStorage.getItem(LS_REPORT) || 'null'); } catch { return null; }
}

function setStatus(text) { $('status').textContent = text; }
function showBanner(text) {
  const b = $('banner');
  if (!text) { b.hidden = true; return; }
  b.textContent = text;
  b.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */
function render(r, { live, error } = {}) {
  const tz = r.location.timeZone;
  const loc = r.location;
  $('place').textContent = loc.source === 'fallback' ? `${loc.label} (fallback)` : loc.label;
  const when = timeFmt(r.generatedAt, tz);
  setStatus(live ? `Updated ${when}` : `Saved result from ${when} · ${agoText(r.generatedAt)}`);
  document.body.classList.toggle('stale', !live);

  const banners = [];
  if (!live) banners.push(`Offline — showing the last result, from ${timeFmt(r.generatedAt, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} (${agoText(r.generatedAt)}).${error ? ` (${error})` : ''}`);
  if (live && loc.source === 'fallback') banners.push(`Using the fallback location because ${loc.reason}. Turn on location for this site to score where you are.`);
  showBanner(banners.join(' '));

  renderImpact(r);
  renderAnomaly(r);
  renderAlerts(r);
  renderOutlook(r);
  renderData(r);
}

/** Round a scale length up to a tidy number. */
function niceSpan(x) {
  const step = x <= 200 ? 10 : x <= 500 ? 50 : x <= 2000 ? 100 : 1000;
  return Math.ceil(x / step) * step;
}

/**
 * Open-ended linear bar: a straight 0→N scale with no end point. The visible
 * stretch always runs past the score (and past 100) and fades out with
 * "no limit →", so the bar reads as one that keeps growing, not a gauge with
 * a maximum. Bar length is exactly proportional to the score.
 */
function meter(host, score, bandKey) {
  host.textContent = '';
  host.className = `${host.className.replace(/\bband-\S+/g, '').trim()} band-${bandKey}`;
  const s = Math.max(0, score);
  const span = niceSpan(Math.max(100, s) * 1.3);  // score and 100 both land in the first ~77%
  const pct = (v) => (v / span) * 100;
  const LABEL_LIMIT = 79;                          // keep tick labels clear of "no limit →"
  host.setAttribute('data-span', String(span));
  host.append(h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${Math.max(0.8, pct(s))}%` })));

  // Ticks: band edges, then evenly spaced past 100 (as far as the solid part reaches).
  const ticks = span <= 500 ? [20, 40, 70, 100] : [100]; // band edges only while they're far enough apart to see
  const step = span <= 200 ? 50 : span <= 500 ? 100 : span <= 2000 ? 500 : 1000;
  for (let v = Math.ceil(101 / step) * step; pct(v) <= LABEL_LIMIT; v += step) ticks.push(v);
  for (const v of ticks) host.append(h('span', { class: 'tick', style: `left:calc(${pct(v)}% - 1px)` }));

  let last = -Infinity;
  for (const v of [0, ...ticks]) {
    const p = pct(v);
    if (p > LABEL_LIMIT || p - last < 8) continue;
    host.append(h('span', { class: v === 0 ? 'tick-label start' : 'tick-label', style: `left:${p}%` }, String(v)));
    last = p;
  }
  host.append(h('span', { class: 'tick-label end more', style: 'left:100%' }, 'no limit →'));
}

function setBand(elId, band, label) {
  const e = $(elId);
  e.className = `band-label band-${band.key}`;
  e.querySelector('.txt').textContent = label;
}

function renderImpact(r) {
  const imp = r.impact;
  const iv = $('impact-value');
  iv.textContent = String(shown(imp.score));
  iv.dataset.digits = String(Math.min(5, iv.textContent.length));
  setBand('impact-label', imp.band, imp.band.label);
  meter($('impact-meter'), imp.score, imp.band.key);
  const fn = $('impact-floor');
  if (imp.floorApplied) {
    fn.hidden = false;
    fn.textContent = `${imp.floor.alert.event}: minimum ${imp.floor.floor} + ¼ of the weather's ${fmt(imp.raw, 1)}`;
  } else {
    fn.hidden = true;
  }

  const d = $('impact-detail');
  d.textContent = '';
  const scored = imp.factors.filter((f) => !f.missing && f.points > 0).sort((a, b) => b.points - a.points);
  const zero = imp.factors.filter((f) => !f.missing && f.points === 0);
  const missing = imp.factors.filter((f) => f.missing);
  const maxPts = Math.max(1, ...scored.map((f) => f.points));
  const bi = BANDS.findIndex((b) => b.key === imp.band.key);

  // The whole calculation in four lines, before the detail.
  const eq = h('dl', { class: 'calc' },
    h('dt', {}, 'Add up the factors'),
    h('dd', {}, h('span', { class: 'eqn' }, sumLine(scored.map((f) => f.points), imp.raw)),
      h('span', { class: 'calc-sub' }, scored.length
        ? `${scored.length} of ${imp.factors.length} factors add points; the other ${imp.factors.length - scored.length} add 0.`
        : 'No factor is past the point where it starts to count.')),
    h('dt', {}, 'NWS alert'),
    h('dd', {}, imp.floor
      ? [h('span', { class: 'eqn' }, `${imp.floor.floor} + ${fixed(imp.raw, 2)} ÷ 4 = ${fixed(imp.floor.lifted ?? imp.floor.floor, 2)}`),
        h('span', { class: 'calc-sub' }, `${imp.floor.alert.event}: minimum ${imp.floor.floor}, plus a quarter of the weather on top. ${imp.floorApplied ? `That beats the weather alone (${fixed(imp.raw, 2)}), so it is the score.` : `The weather alone (${fixed(imp.raw, 2)}) is higher, so the weather is the score.`}`)]
      : 'None in effect, so the weather total is the score.'),
    h('dt', {}, 'Shown as'),
    h('dd', {}, h('span', { class: 'eqn' }, `${shownScore(imp.score)}`), h('span', { class: 'calc-sub inl' }, ', rounded down so it never crosses into the next band')),
    h('dt', {}, 'Band'),
    h('dd', {}, `${imp.band.label} (${bandRange(bi)})`),
  );
  d.append(h('div', { class: 'calc-head' }, h('h3', {}, 'How the score is worked out'), expandAllButton()), eq);
  d.append(h('p', { class: 'note formula' }, `Each factor: s = (now − starts counting) ÷ (severe − starts counting), never below 0, with no top limit. Points = weight × s. The ${imp.factors.length} weights add up to 100.`));

  d.append(h('h3', {}, `Adding points (${scored.length})`));
  const ul = h('ul', { class: 'rows' });
  for (const f of scored) ul.append(impactRow(f, maxPts));
  if (!scored.length) ul.append(h('li', { class: 'row empty' }, 'Nothing right now.'));
  d.append(ul);

  if (zero.length) {
    const zl = h('ul', { class: 'rows' });
    for (const f of zero) zl.append(impactRow(f, maxPts));
    d.append(group('impact:zero', `${zero.length} factors adding 0 points`, zero.map((f) => f.label).join(', '), zl));
  }
  if (missing.length) {
    const ml = h('ul', { class: 'rows' });
    for (const f of missing) ml.append(impactRow(f, maxPts));
    d.append(group('impact:missing', `${missing.length} missing`, 'Counted as 0 until data returns', ml));
  }
  d.append(h('p', { class: 'note' }, 'Numbers are rounded for display. The app works with full precision, so a last digit can differ by 1.'));
  syncExpandAll(d);
}

/** One Impact factor: name, value and points, with the worked math inside. */
function impactRow(f, maxPts) {
  const x = explainImpactFactor(f);
  const head = [
    h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label),
      f.missing
        ? h('span', { class: 'row-pts' }, 'missing')
        : h('span', { class: 'row-pts' }, fixed(f.points, 2), h('small', {}, ` of ${f.weight} at severe`))),
    h('span', { class: 'row-val' }, f.missing ? 'No data' : f.display),
    f.points > 0 ? h('span', { class: 'row-bar' }, h('span', { style: `width:${(f.points / maxPts) * 100}%` })) : null,
    h('span', { class: 'open-hint' }),
  ];
  const body = [];
  if (x.scale) body.push(sScale(x.scale));
  body.push(stepsList(x.steps));
  body.push(h('p', { class: 'verdict' }, x.verdict));
  if (f.missing && f.reason) body.push(h('p', { class: 'row-src' }, f.reason));
  if (f.source) body.push(h('p', { class: 'row-src' }, `Source: ${f.source}`));
  return h('li', { class: `row${f.missing ? ' missing' : ''}${f.points > 0 ? '' : ' quiet'}` }, mathDetails(`impact:${f.key}`, head, body));
}

function renderAnomaly(r) {
  const an = r.anomaly;
  const d = $('anomaly-detail');
  d.textContent = '';
  if (an.score == null) {
    $('anomaly-value').textContent = '–';
    setBand('anomaly-label', { key: 'none' }, 'Unavailable');
    $('anomaly-sub').textContent = an.error ? `No 30-year normals: ${an.error}` : 'No 30-year normals';
    $('anomaly-meter').textContent = '';
    d.append(h('p', { class: 'note' }, an.error || 'Climatology could not be loaded.'));
    return;
  }
  $('anomaly-value').textContent = String(shown(an.score));
  setBand('anomaly-label', an.band, an.band.anomalyLabel);
  $('anomaly-sub').textContent = `vs ${an.climoPeriod} at ${an.localHour}:00`;
  meter($('anomaly-meter'), an.score, an.band.key);

  const rows = [...an.factors].filter((x) => !x.missing).sort((a, b) => (b.points || 0) - (a.points || 0));
  const gone = an.factors.filter((x) => x.missing);
  const maxPts = Math.max(1, ...rows.map((x) => x.points || 0));
  const bi = BANDS.findIndex((b) => b.key === an.band.key);
  const coverage = an.weightCoverage ?? 1;

  const eq = h('dl', { class: 'calc' },
    h('dt', {}, 'Add up the factors'),
    h('dd', {}, h('span', { class: 'eqn' }, sumLine(rows.map((x) => x.points), an.score)),
      h('span', { class: 'calc-sub' }, 'Each factor: 33.33 × weight × how many standard deviations it is from normal.')),
    h('dt', {}, 'Shown as'),
    h('dd', {}, h('span', { class: 'eqn' }, `${shownScore(an.score)}`), h('span', { class: 'calc-sub inl' }, ', rounded down')),
    h('dt', {}, 'Band'),
    h('dd', {}, `${an.band.anomalyLabel} (${bandRange(bi)})`),
    h('dt', {}, 'Normal means'),
    h('dd', {}, `${an.climoYears} years (${an.climoPeriod}) at this spot, this date ±7 days, ${an.localHour}:00 ±1 hour`),
  );
  d.append(h('div', { class: 'calc-head' }, h('h3', {}, 'How the score is worked out'), expandAllButton()), eq);
  d.append(h('p', { class: 'note formula' }, 'z = (now − normal) ÷ σ, where σ is the typical spread in the 30-year record. Points = 33.33 × weight × |z|, so conditions averaging 3σ from normal score 100.'));

  d.append(h('h3', {}, 'Distance from normal'));
  const ul = h('ul', { class: 'rows' });
  for (const f of rows) {
    const x = explainAnomalyFactor(f, coverage);
    const dir = Math.abs(f.z) < 0.05 ? 'right at normal' : `${fmt(Math.abs(f.z), 1)}σ ${f.z > 0 ? 'above' : 'below'} normal`;
    const dec = f.unit === 'in' ? 2 : f.unit === 'mb' ? 1 : 0;
    const head = [
      h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, fixed(f.points, 2))),
      h('span', { class: 'row-val' }, `Now ${withUnit(fmt(f.value, dec), f.unit)} · normal ${withUnit(fmt(f.mean, dec), f.unit)} · ${dir}`),
      h('span', { class: 'row-bar' }, h('span', { style: `width:${(f.points / maxPts) * 100}%` })),
      h('span', { class: 'open-hint' }),
    ];
    const body = [zScale(x.scale), stepsList(x.steps), h('p', { class: 'verdict' }, x.verdict)];
    if (f.source) body.push(h('p', { class: 'row-src' }, `Now from: ${f.source}`));
    ul.append(h('li', { class: 'row' }, mathDetails(`anomaly:${f.key}`, head, body)));
  }
  for (const f of gone) {
    ul.append(h('li', { class: 'row missing quiet' }, mathDetails(`anomaly:${f.key}`, [
      h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, 'missing')),
      h('span', { class: 'open-hint' }),
    ], [h('p', { class: 'verdict' }, explainAnomalyFactor(f, coverage).verdict)])));
  }
  d.append(ul);
  d.append(h('p', { class: 'note' },
    `Not included (no 30-year record): ${an.noClimatology.map((x) => x.label.toLowerCase()).join(', ')}. `,
    'Numbers are rounded for display; a last digit can differ by 1.'));
  syncExpandAll(d);
}

/* ------------------------------------------------------------------ */
/* "Show the math" pieces                                              */
/* ------------------------------------------------------------------ */
const openMath = new Set(); // which panels are open; kept when the screen refreshes

function mathDetails(key, summaryKids, bodyKids) {
  const det = h('details', { class: 'math', 'data-k': key },
    h('summary', {}, ...summaryKids),
    h('div', { class: 'math-body' }, ...bodyKids));
  if (openMath.has(key)) det.open = true;
  det.addEventListener('toggle', () => {
    if (det.open) openMath.add(key); else openMath.delete(key);
    syncExpandAll(det.closest('.detail'));
  });
  return det;
}

/** A collapsible group of rows (the 0-point and missing factors). */
function group(key, title, sub, list) {
  return mathDetails(key, [
    h('span', { class: 'row-top' }, h('span', { class: 'row-name' }, title), h('span', { class: 'open-hint grp' })),
    h('span', { class: 'row-val' }, sub),
  ], [list]);
}

function stepsList(steps) {
  const dl = h('dl', { class: 'steps' });
  for (const s of steps) dl.append(h('dt', {}, s.label), h('dd', { class: s.math ? 'eqn' : null }, s.text));
  return dl;
}

/** Where "s" sits between "starts counting" (0) and severe (1); the line keeps going past 1. */
function sScale({ s, start, severe }) {
  const span = Math.max(1.25, s * 1.15);
  const p = (v) => (v / span) * 100;
  const sevLeft = p(1);
  return h('div', { class: 'scale', 'aria-hidden': 'true' },
    h('span', { class: 'sc-track' }, h('span', { class: 'sc-fill', style: `width:${p(s)}%` })),
    h('span', { class: 'sc-tick', style: `left:${sevLeft}%` }),
    h('span', { class: 'sc-dot', style: `left:${p(s)}%` }),
    h('span', { class: 'sc-lab start' }, `0 at ${start}`),
    h('span', { class: `sc-lab${sevLeft < 45 ? ' above' : ''}${sevLeft > 80 ? ' end' : ''}`, style: `left:${sevLeft}%` }, `1 at ${severe}`),
  );
}

/** Where "now" sits against the 30-year normal, in standard deviations. */
function zScale({ z, normal }) {
  const lim = Math.max(3, Math.ceil(Math.abs(z) + 0.25));
  const p = (v) => ((v + lim) / (2 * lim)) * 100;
  const step = lim <= 4 ? 1 : lim <= 8 ? 2 : Math.ceil(lim / 4);
  const host = h('div', { class: 'scale zs', 'aria-hidden': 'true' },
    h('span', { class: 'sc-track' }),
    h('span', { class: 'zs-band two', style: `left:${p(-2)}%;width:${p(2) - p(-2)}%` }),
    h('span', { class: 'zs-band one', style: `left:${p(-1)}%;width:${p(1) - p(-1)}%` }),
    h('span', { class: 'sc-tick mid', style: `left:${p(0)}%` }),
    h('span', { class: 'sc-dot', style: `left:${p(Math.max(-lim, Math.min(lim, z)))}%` }),
    h('span', { class: 'sc-lab above mid', style: `left:${p(0)}%` }, `normal ${normal}`),
  );
  for (let v = -Math.floor(lim / step) * step; v <= lim; v += step) {
    if (v === 0) continue;
    const edge = p(v) < 6 ? ' start' : p(v) > 94 ? ' end' : '';
    host.append(h('span', { class: `sc-lab${edge}`, style: edge === ' start' ? 'left:0' : `left:${p(v)}%` }, `${v > 0 ? '+' : MINUS}${Math.abs(v)}σ`));
  }
  return host;
}

function expandAllButton() {
  const b = h('button', { class: 'expand-all', type: 'button' }, 'Open all');
  b.addEventListener('click', () => {
    const panel = b.closest('.detail');
    const all = [...panel.querySelectorAll('details.math')];
    const open = !all.every((x) => x.open);
    for (const x of all) x.open = open; // each fires 'toggle', which remembers it
    syncExpandAll(panel);
  });
  return b;
}

function syncExpandAll(panel) {
  if (!panel) return;
  const b = panel.querySelector('.expand-all');
  if (!b) return;
  const all = [...panel.querySelectorAll('details.math')];
  b.textContent = all.length && all.every((x) => x.open) ? 'Close all' : 'Open all';
}

function renderAlerts(r) {
  const box = $('alerts');
  box.textContent = '';
  const list = (r.alerts || []).filter(Boolean);
  if (!list.length) { box.hidden = true; return; }
  box.hidden = false;
  box.append(h('h2', {}, 'NWS alerts'));
  const tz = r.location.timeZone;
  for (const a of list) {
    const level = /warning/i.test(a.event) ? 'severe' : /watch/i.test(a.event) ? 'rough' : /advisory/i.test(a.event) ? 'noticeable' : 'calm';
    const span = `${a.onset ? timeFmt(a.onset, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'now'} – ${a.ends ? timeFmt(a.ends, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'until further notice'}`;
    box.append(h('div', { class: `alert band-${a.severity === 'Extreme' ? 'extreme' : level}` },
      h('div', { class: 'alert-event' }, a.event, a.activeNow ? ' · in effect' : ' · later'),
      h('div', { class: 'alert-time' }, span)));
  }
}

let lastChartItems = null;
function renderOutlook(r) {
  const tz = r.location.timeZone;
  const hourLabel = (t) => timeFmt(t, tz, { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, x) => x.toLowerCase());
  const nowItem = {
    label: 'Now', longLabel: 'Now', isNow: true, score: r.impact.score, bandKey: r.impact.band.key, bandLabel: r.impact.band.label,
    floor: r.impact.floorApplied ? { event: r.impact.floor.alert.event } : null,
    top: r.impact.factors.filter((f) => f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3),
  };
  const items = [nowItem, ...r.hourly.map((x) => {
    const band = BANDS.find((b) => b.key === x.band);
    return {
      label: hourLabel(x.t), longLabel: timeFmt(x.t, tz, { weekday: 'short', hour: 'numeric' }), isNow: false,
      score: x.score, bandKey: x.band, bandLabel: band.label, floor: x.floor, top: x.top,
    };
  })];
  lastChartItems = items;
  renderChart($('chart'), $('chart-tip'), items);

  const peak = r.hourly.reduce((a, b) => (b.score > a.score ? b : a), r.hourly[0]);
  $('outlook-peak').textContent = peak ? `Peak ${shown(peak.score)} (${BANDS.find((b) => b.key === peak.band).label}) at ${timeFmt(peak.t, tz, { hour: 'numeric' })}` : '';

  const tb = $('outlook-table').querySelector('tbody');
  tb.textContent = '';
  for (const it of items) {
    tb.append(h('tr', {}, h('td', {}, it.longLabel), h('td', {}, fmt(it.score, 1)), h('td', {}, it.bandLabel),
      h('td', {}, it.top[0] ? `${it.top[0].label} ${fmt(it.top[0].points, 1)}` : '—')));
  }
}

function renderData(r) {
  const ul = $('sources');
  ul.textContent = '';
  for (const s of r.sources) {
    ul.append(h('li', { class: s.ok ? 'ok' : 'fail' }, h('span', { class: 'dot' }),
      h('span', {}, s.name, s.key === 'obs' && s.ok && r.location.station ? ` (${r.location.station.id})` : '',
        s.ok ? '' : h('span', { class: 'err' }, ` — failed: ${s.error}`))));
  }
  const miss = $('missing');
  miss.textContent = '';
  const m = r.impact.factors.filter((f) => f.missing);
  if (m.length) {
    miss.append(h('p', {}, h('strong', {}, 'Missing right now: '), m.map((f) => f.label).join(', '), '. These count as 0 until data returns.'));
  } else {
    miss.append(h('p', {}, `All ${r.impact.factors.length} Impact factors have data.`));
  }
  const loc = r.location;
  miss.append(h('p', { class: 'muted' },
    `Location: ${loc.lat.toFixed(4)}, ${loc.lon.toFixed(4)} · ${loc.source === 'gps' ? `GPS ±${Math.round(loc.accuracy || 0)} m` : 'fallback point'}`,
    loc.office ? ` · NWS ${loc.office}` : ''));
}

/* ------------------------------------------------------------------ */
/* Interaction                                                         */
/* ------------------------------------------------------------------ */
function wireToggle(btnId, panelId) {
  const btn = $(btnId), panel = $(panelId);
  btn.addEventListener('click', () => {
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    btn.querySelector('.tap-hint').textContent = open ? 'Hide the math' : 'Show the math';
  });
}

function wirePullToRefresh() {
  const ptr = $('ptr');
  const text = ptr.querySelector('.ptr-text');
  const THRESHOLD = 70;
  let startY = null, dist = 0;
  window.addEventListener('touchstart', (e) => {
    if (window.scrollY > 0 || state.loading || e.touches.length !== 1) { startY = null; return; }
    startY = e.touches[0].clientY; dist = 0;
    ptr.classList.add('dragging');
  }, { passive: true });
  window.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    dist = Math.max(0, (e.touches[0].clientY - startY) * 0.5);
    if (dist > 0 && window.scrollY <= 0) {
      ptr.style.transform = `translateY(${Math.min(dist, 110)}px)`;
      ptr.classList.toggle('ready', dist >= THRESHOLD);
      text.textContent = dist >= THRESHOLD ? 'Release to refresh' : 'Pull to refresh';
    }
  }, { passive: true });
  const end = () => {
    if (startY == null) return;
    ptr.classList.remove('dragging', 'ready');
    if (dist >= THRESHOLD) {
      text.textContent = 'Refreshing…';
      ptr.style.transform = 'translateY(64px)';
      refresh().finally(() => { ptr.style.transform = ''; text.textContent = 'Pull to refresh'; });
    } else {
      ptr.style.transform = '';
    }
    startY = null; dist = 0;
  };
  window.addEventListener('touchend', end);
  window.addEventListener('touchcancel', end);
}

function renderLegend() {
  const ul = $('legend');
  ul.textContent = '';
  BANDS.forEach((b, i) => ul.append(h('li', { class: `band-${b.key}` }, h('span', { class: 'swatch' }), `${b.label} ${bandRange(i)}`)));
}

function init() {
  renderLegend();
  wireToggle('impact-toggle', 'impact-detail');
  wireToggle('anomaly-toggle', 'anomaly-detail');
  wirePullToRefresh();
  $('refresh').addEventListener('click', () => refresh());
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#chart')) { $('chart-tip').hidden = true; document.querySelectorAll('#chart .bar.dim').forEach((b) => b.classList.remove('dim')); }
  });
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (lastChartItems) renderChart($('chart'), $('chart-tip'), lastChartItems); }, 150);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - state.lastRefresh > STALE_AFTER_MS) refresh();
  });
  window.addEventListener('online', () => refresh());

  // Open instantly: draw the last saved result, then refresh.
  const cached = loadCached();
  if (cached && cached.version === 1) {
    state.report = cached;
    render(cached, { live: false });
    showBanner(navigator.onLine === false ? `Offline — showing the last result, from ${agoText(cached.generatedAt)}.` : '');
    setStatus(`Updating… (showing ${agoText(cached.generatedAt)})`);
  }
  refresh();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* app still works online */ });
  }
}

init();

// Exposed for debugging in the browser console.
window.__wi = { state, refresh, render, localParts };
