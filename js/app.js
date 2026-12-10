// Weather Intensity — app controller: location, refresh, offline, rendering.
import { loadSnapshot, makeGetJSON, FALLBACK_LOCATION, localParts } from './data.js';
import { buildReport } from './report.js';
import { BANDS, bandRange, fmt, IMPACT_FACTORS, COMBINATIONS } from './scoring.js';
import { renderChart, renderRangeChart } from './chart.js';
import { APP_VERSION, RELEASED } from './version.js';

const LS_REPORT = 'wi-last-report-v1';
const LS_VERSION = 'wi-app-version';    // last version this phone ran, to announce updates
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

const shown = (x) => Math.floor(x + 1e-9); // whole number that never crosses into the next band
/** Lower-case the first letter for use mid-sentence, but leave acronyms like "AQI" and "UV" alone. */
const lowerFirst = (str) => (/^[A-Z]{2}/.test(str) ? str : str.charAt(0).toLowerCase() + str.slice(1));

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
  setStatus(`${live ? `Updated ${when}` : `Saved result from ${when} · ${agoText(r.generatedAt)}`} · v${APP_VERSION}`);
  document.body.classList.toggle('stale', !live);

  const banners = [];
  if (updateNote()) banners.push(updateNote());
  if (!live) banners.push(`Offline — showing the last result, from ${timeFmt(r.generatedAt, tz, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} (${agoText(r.generatedAt)}).${error ? ` (${error})` : ''}`);
  if (live && loc.source === 'fallback') banners.push(`Using the fallback location because ${loc.reason}. Turn on location for this site to score where you are.`);
  showBanner(banners.join(' '));

  renderImpact(r);
  renderAnomaly(r);
  renderAlerts(r);
  renderOutlook(r);
  renderHistory(r);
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
    fn.textContent = `Raised to ${imp.floor.floor} by the ${imp.floor.alert.event} (weather alone: ${fmt(imp.raw, 1)})`;
  } else {
    fn.hidden = true;
  }

  const d = $('impact-detail');
  d.textContent = '';
  appendBreakdown(d, {
    factors: imp.factors, raw: imp.raw,
    floor: imp.floorApplied ? { floor: imp.floor.floor, event: imp.floor.alert.event } : null,
  });
  d.append(h('p', { class: 'note' }, 'Each factor: points = weight × (value − onset) ÷ (severe − onset); the 13 weights add to 100. A bonus = its weight × the two factors\' scales multiplied. Nothing is capped.'));
}

/**
 * Points-by-factor list: scored factors (largest first) with value, scale and
 * source, then missing ones with the reason, then the zero-point ones, the
 * weather total and any alert floor.
 */
function appendBreakdown(container, { factors, raw, floor, heading = 'Points by factor' }) {
  const singles = factors.filter((f) => !f.combo);
  const combos = factors.filter((f) => f.combo && !f.missing && f.points > 0).sort((a, b) => b.points - a.points);
  const scored = singles.filter((f) => !f.missing && f.points > 0).sort((a, b) => b.points - a.points);
  const zero = singles.filter((f) => !f.missing && f.points === 0);
  const missing = singles.filter((f) => f.missing);
  const maxPts = Math.max(1, ...scored.map((f) => f.points), ...combos.map((f) => f.points));
  const row = (f) => h('li', { class: f.combo ? 'row combo' : 'row' },
    h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label),
      h('span', { class: 'row-pts' }, `${f.combo ? '+' : ''}${fmt(f.points, 1)}`, h('small', {}, f.combo ? ` / ${f.weight} if both severe` : ` / ${f.weight} at severe`))),
    h('div', { class: 'row-val' }, f.combo ? `${f.display} · ${f.scaleNote}` : `${f.display} · ${f.scaleNote} · s = ${fmt(f.s, 2)}`),
    h('div', { class: 'row-bar' }, h('span', { style: `width:${(f.points / maxPts) * 100}%` })),
    f.source ? h('div', { class: 'row-src' }, `Source: ${f.source}`) : null,
  );
  container.append(h('h3', {}, heading));
  const ul = h('ul', { class: 'rows' });
  for (const f of scored) ul.append(row(f));
  for (const f of missing) {
    ul.append(h('li', { class: 'row missing' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, 'missing')),
      h('div', { class: 'row-src' }, `Counted as 0. ${f.reason || ''}`),
    ));
  }
  container.append(ul);
  if (zero.length) {
    container.append(h('div', { class: 'zero-list' }, `0 points (below onset): ${zero.map((f) => `${f.label} ${lowerFirst(f.display)}`).join(' · ')}`));
  }
  // Combination bonuses: extra points when two hazards happen together.
  container.append(h('h3', { class: 'combo-head' }, 'Worse together'));
  if (combos.length) {
    container.append(h('ul', { class: 'rows' }, combos.map(row)));
  } else {
    container.append(h('div', { class: 'zero-list' }, 'No combination bonus right now. Bonuses need two hazards at once: gusts + snow, gusts + ice, gusts + thunder, or heavy rain + thunder.'));
  }
  container.append(h('div', { class: 'sum' }, h('span', {}, 'Weather total'), h('span', {}, fmt(raw, 1))));
  if (floor && floor.floor > raw) container.append(h('div', { class: 'sum' }, h('span', {}, `Alert floor (${floor.event})`), h('span', {}, String(floor.floor))));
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
  $('anomaly-sub').textContent = `vs ${an.climoPeriod} at ${an.localHour}:00 · tap for breakdown`;
  meter($('anomaly-meter'), an.score, an.band.key);

  d.append(h('h3', {}, 'Distance from normal'));
  const ul = h('ul', { class: 'rows' });
  const rows = [...an.factors].sort((a, b) => (b.points || 0) - (a.points || 0));
  const maxPts = Math.max(1, ...rows.map((x) => x.points || 0));
  for (const f of rows) {
    if (f.missing) {
      ul.append(h('li', { class: 'row missing' }, h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, 'missing'))));
      continue;
    }
    const dec = f.unit === 'in' ? 2 : f.unit === 'mb' ? 1 : 0;
    const dir = Math.abs(f.z) < 0.05 ? 'right at normal' : `${fmt(Math.abs(f.z), 1)}σ ${f.z > 0 ? 'above' : 'below'} normal`;
    ul.append(h('li', { class: 'row' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, fmt(f.points, 1))),
      h('div', { class: 'row-val' }, `Now ${fmt(f.value, dec)} ${f.unit} · normal ${fmt(f.mean, dec)} ± ${fmt(f.std, dec)} · ${dir}`),
      h('div', { class: 'row-bar' }, h('span', { style: `width:${(f.points / maxPts) * 100}%` })),
      f.source ? h('div', { class: 'row-src' }, `Now from: ${f.source}`) : null,
    ));
  }
  d.append(ul);
  d.append(h('div', { class: 'sum' }, h('span', {}, 'Anomaly'), h('span', {}, fmt(an.score, 1))));
  d.append(h('p', { class: 'note' },
    `Normal = ${an.climoYears} years (${an.climoPeriod}) of hourly ERA5 data for this spot, this date ±7 days, this hour ±1. `,
    'Anomaly = 33.3 × Σ weight × |z|; 100 means conditions average 3 standard deviations from normal. ',
    `Not included (no 30-year record): ${an.noClimatology.map((x) => x.label.toLowerCase()).join(', ')}.`));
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
let chartApi = null;
function drawChart(items) {
  chartApi = renderChart($('chart'), $('chart-tip'), items);
}

function renderOutlook(r) {
  const tz = r.location.timeZone;
  const dayKey = (t) => { const p = localParts(t, tz); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };
  const nowItem = {
    longLabel: 'Now', isNow: true, t: r.generatedAt, day: dayKey(r.generatedAt), dayLabel: 'Today', hourLabel: 'Now',
    score: r.impact.score, bandKey: r.impact.band.key, bandLabel: r.impact.band.label,
    floor: r.impact.floorApplied ? { event: r.impact.floor.alert.event } : null,
    top: r.impact.factors.filter((f) => f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3),
  };
  const items = [nowItem, ...r.hourly.map((x) => {
    const band = BANDS.find((b) => b.key === x.band) || BANDS[0];
    return {
      longLabel: timeFmt(x.t, tz, { weekday: 'short', hour: 'numeric' }), isNow: false, t: x.t,
      day: dayKey(x.t), dayLabel: timeFmt(x.t, tz, { weekday: 'short' }),
      hourLabel: timeFmt(x.t, tz, { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, a) => a.toLowerCase()),
      score: x.score, bandKey: band.key, bandLabel: band.label, floor: x.floor, top: x.top || [], missing: x.missing || [],
      lo: x.lo, hi: x.hi,
    };
  })];
  lastChartItems = items;
  drawChart(items);
  if (fsOpen && fsMode === 'outlook') renderFullscreen();

  const peakIdx = items.reduce((a, d, i) => (i > 0 && d.score > items[a].score ? i : a), 1);
  const peak = items[peakIdx];
  const hours = r.hourly.length;
  $('outlook-title').textContent = hours >= 48 ? `Next ${Math.round(hours / 24)} days` : `Next ${hours} hours`;
  $('outlook-peak').textContent = peak ? `Peak ${shown(peak.score)} (${peak.bandLabel}) ${peak.longLabel}` : '';

  renderDays(items, r);
  renderOutlookNote(items, tz);

  const tb = $('outlook-table').querySelector('tbody');
  tb.textContent = '';
  for (const it of items) {
    tb.append(h('tr', {}, h('td', {}, it.longLabel), h('td', {}, fmt(it.score, 1)), h('td', {}, it.bandLabel),
      h('td', {}, it.top[0] ? `${it.top[0].label} ${fmt(it.top[0].points, 1)}` : '—')));
  }
}

let openDay = null; // day key whose panel is open
/** One tile per day showing that day's peak. Tapping a tile opens the day's breakdown and marks its peak on the chart. */
/** Split outlook items into calendar days: { day, label, peak, first, last } (indexes into items). */
function groupDays(items) {
  const groups = [];
  items.forEach((d, i) => {
    const g = groups[groups.length - 1];
    if (!g || g.day !== d.day) groups.push({ day: d.day, label: i === 0 ? 'Today' : d.dayLabel, peak: i, first: i, last: i });
    else { g.last = i; if (d.score > items[g.peak].score) g.peak = i; }
  });
  return groups;
}

function renderDays(items, r) {
  const box = $('days');
  box.textContent = '';
  const groups = groupDays(items);
  for (const g of groups) {
    const p = items[g.peak];
    const btn = h('button', {
      type: 'button', class: `day band-${p.bandKey}`, 'aria-expanded': String(openDay === g.day), 'aria-controls': 'day-detail',
      'aria-label': `${g.label}: peak ${shown(p.score)}, ${p.bandLabel}, ${p.longLabel}. Show why.`,
    }, h('span', { class: 'swatch' }), h('span', { class: 'day-name' }, g.label), h('span', { class: 'day-peak' }, String(shown(p.score))),
      dayPlusMinus(g, r) ? h('span', { class: 'day-pm' }, `±${dayPlusMinus(g, r)}`) : null);
    btn.addEventListener('click', () => {
      openDay = openDay === g.day ? null : g.day;
      box.querySelectorAll('.day').forEach((b) => b.setAttribute('aria-expanded', 'false'));
      btn.setAttribute('aria-expanded', String(openDay === g.day));
      renderDayDetail(openDay ? g : null, items, r);
      if (openDay && chartApi) chartApi.show(g.peak);
    });
    box.append(btn);
  }
  // Keep an open panel in step after a refresh (or close it if that day has passed).
  renderDayDetail(groups.find((g) => g.day === openDay) || null, items, r);
}

/** "±N" for a forecast day's peak (none when its worst hour is right now, which is observed). */
function dayPlusMinus(g, r) {
  if (g.peak === 0) return null;
  const pm = (r.days || []).find((d) => d.day === g.day)?.range?.pm;
  return pm != null && pm >= 0.5 ? Math.round(pm) : null;
}

/** The "why" panel for one day: its worst hour, factor by factor, and how its hours split across bands. */
function renderDayDetail(g, items, r) {
  const panel = $('day-detail');
  panel.textContent = '';
  if (!g) { panel.hidden = true; openDay = null; return; }
  const tz = r.location.timeZone;
  const p = items[g.peak];
  const isNow = g.peak === 0;
  const detail = isNow
    ? { factors: r.impact.factors, raw: r.impact.raw, floor: r.impact.floorApplied ? { floor: r.impact.floor.floor, event: r.impact.floor.alert.event } : null }
    : (r.days || []).find((d) => d.day === g.day);

  const when = isNow ? 'right now' : `at ${timeFmt(p.t, tz, { hour: 'numeric' })}`;
  const close = h('button', { type: 'button', class: 'day-close', 'aria-label': 'Close' }, '×');
  close.addEventListener('click', () => {
    openDay = null;
    $('days').querySelectorAll('.day').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    renderDayDetail(null, items, r);
    if (chartApi) chartApi.hide();
  });
  panel.append(h('div', { class: 'day-head' },
    h('div', {}, h('div', { class: 'day-title' }, `${g.label === 'Today' ? 'Today' : timeFmt(p.t, tz, { weekday: 'long' })}: ${shown(p.score)} `,
      h('span', { class: `band-label band-${p.bandKey}` }, h('span', { class: 'swatch' }), h('span', { class: 'txt' }, p.bandLabel))),
    h('div', { class: 'muted' }, `The day's score is its worst hour, ${when}.`)),
    close));

  // How the day's hours split across bands, e.g. "Rough 2 h · Noticeable 5 h · Calm 17 h".
  const counts = new Map();
  for (let i = g.first; i <= g.last; i++) counts.set(items[i].bandKey, (counts.get(items[i].bandKey) || 0) + 1);
  const split = BANDS.filter((b) => counts.has(b.key)).reverse().map((b) => `${b.label} ${counts.get(b.key)} h`).join(' · ');
  const low = Math.min(...items.slice(g.first, g.last + 1).map((d) => d.score));
  panel.append(h('p', { class: 'day-split' }, `${split}. Lowest ${shown(low)}.`));
  const dayInfo = (r.days || []).find((d) => d.day === g.day);
  if (!isNow && dayInfo?.range) {
    const rg = dayInfo.range;
    const why = dayInfo.driver
      ? ` They disagree most about ${lowerFirst(dayInfo.driver.label)}: ${fmt(dayInfo.driver.lo, 0)}–${fmt(dayInfo.driver.hi, 0)} points.`
      : '';
    panel.append(h('p', { class: 'day-range' },
      h('strong', {}, `Likely ${shown(rg.lo)}–${shown(rg.hi)} (±${Math.round(rg.pm)}). `),
      `That's the middle 80% of ${rg.members} forecast runs, laid around this score.${why}`));
  }

  if (detail && detail.factors) {
    appendBreakdown(panel, { ...detail, heading: `Why ${shown(p.score)} ${when}` });
  } else {
    // Saved results from before version 7 only kept the top three factors.
    panel.append(h('h3', {}, `Biggest factors ${when}`));
    panel.append(h('ul', { class: 'rows' }, p.top.map((f) => h('li', { class: 'row' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-name' }, f.label), h('span', { class: 'row-pts' }, fmt(f.points, 1)))))));
  }
  panel.hidden = false;
}

/* ------------------------------------------------------------------ */
/* Full-screen chart (the 7-day outlook or the past days)              */
/* ------------------------------------------------------------------ */
let fsOpen = false;
let fsMode = 'outlook'; // 'outlook' | 'history'
let fsZoom = 'all';     // 'all' or a day key
let fsApi = null;
let fsDraw = null;      // () => chart API: redraws the current full-screen chart at its current size
let fsOpener = null;    // the expand button that opened it (focus returns there)

/** Factor key → its label (single factors and combination bonuses). */
const FACTOR_LABELS = Object.fromEntries([...IMPACT_FACTORS, ...COMBINATIONS].map((f) => [f.key, f.label]));

function fsChips(list) {
  const zoom = $('fs-zoom');
  zoom.textContent = '';
  for (const c of list) {
    const b = h('button', { type: 'button', class: `fs-chip band-${c.bandKey}`, 'aria-pressed': String(fsZoom === c.key), disabled: c.disabled || null },
      h('span', { class: 'swatch' }), h('span', { class: 'fs-chip-name' }, c.label), c.sub ? h('span', { class: 'fs-chip-sub' }, c.sub) : null);
    b.addEventListener('click', () => { fsZoom = c.key; renderFullscreen(); });
    zoom.append(b);
  }
  zoom.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function fsShow(draw, focus) {
  fsDraw = draw;
  fsApi = draw();
  if (focus != null) fsApi.show(focus);
}

function renderFullscreen() {
  if (!fsOpen || !state.report) return;
  if (fsMode === 'history') renderFsHistory(); else renderFsOutlook();
}

function renderFsOutlook() {
  const items = lastChartItems;
  const r = state.report;
  if (!items) return;
  const tz = r.location.timeZone;
  const groups = groupDays(items);
  if (fsZoom !== 'all' && !groups.some((g) => g.day === fsZoom)) fsZoom = 'all';
  const weekPeak = items.reduce((a, d, i) => (d.score > items[a].score ? i : a), 0);
  fsChips([
    { key: 'all', label: '7 days', sub: String(shown(items[weekPeak].score)), bandKey: items[weekPeak].bandKey },
    ...groups.map((g) => {
      const p = items[g.peak];
      const pm = dayPlusMinus(g, r);
      return { key: g.day, label: g.label, sub: `${shown(p.score)}${pm ? ` ±${pm}` : ''}`, bandKey: p.bandKey };
    }),
  ]);
  const hint = 'Drag across the chart to read any hour. Tap a day above to zoom in.';
  if (fsZoom === 'all') {
    $('fs-title').textContent = 'Next 7 days';
    $('fs-sub').textContent = `Peak ${shown(items[weekPeak].score)} (${items[weekPeak].bandLabel}) ${items[weekPeak].longLabel}`;
    fsShow(() => renderChart($('fs-chart'), $('fs-readout'), items, { fixedTip: true, placeholder: hint }));
    return;
  }
  const g = groups.find((x) => x.day === fsZoom);
  const sel = items.slice(g.first, g.last + 1);
  const p = items[g.peak];
  const rg = g.peak !== 0 ? (r.days || []).find((d) => d.day === g.day)?.range : null;
  $('fs-title').textContent = g.label === 'Today' ? 'Today' : timeFmt(p.t, tz, { weekday: 'long', month: 'short', day: 'numeric' });
  $('fs-sub').textContent = `Peak ${shown(p.score)} (${p.bandLabel}) ${g.peak === 0 ? 'right now' : `at ${timeFmt(p.t, tz, { hour: 'numeric' })}`}${rg ? ` · likely ${shown(rg.lo)}–${shown(rg.hi)}` : ''}`;
  fsShow(() => renderChart($('fs-chart'), $('fs-readout'), sel, { fixedTip: true, placeholder: hint }), g.peak - g.first);
}

function renderFsHistory() {
  const r = state.report;
  const tz = r.location.timeZone;
  const days = historyDays;
  if (!days.length) { closeFullscreen(); return; }
  const hasHours = (d) => (d.entry.hourly || []).length > 0;
  if (fsZoom !== 'all' && !days.some((d) => d.entry.day === fsZoom && hasHours(d))) fsZoom = 'all';
  const worst = days.reduce((a, b) => (b.peak > a.peak ? b : a), days[0]);
  fsChips([
    { key: 'all', label: `${days.length} days`, sub: String(shown(worst.peak)), bandKey: worst.bandKey },
    ...days.map((d) => ({ key: d.entry.day, label: d.label, sub: String(shown(d.peak)), bandKey: d.bandKey, disabled: !hasHours(d) })),
  ]);
  if (fsZoom === 'all') {
    $('fs-title').textContent = `Past ${days.length} days`;
    $('fs-sub').textContent = `Worst ${shown(worst.peak)} (${worst.bandLabel}) ${worst.longLabel}`;
    fsShow(() => renderRangeChart($('fs-chart'), $('fs-readout'), days, {
      fixedTip: true, placeholder: 'Drag across the chart to read any day. Tap a day above to see its hours.',
    }));
    return;
  }
  const d = days.find((x) => x.entry.day === fsZoom);
  const e = d.entry;
  const items = e.hourly.map((x) => {
    const band = BANDS.find((b) => b.key === x.b) || BANDS[0];
    return {
      t: x.t, day: e.day, dayLabel: d.label, isNow: false, score: x.s, bandKey: band.key, bandLabel: band.label, floor: null,
      longLabel: timeFmt(x.t, tz, { weekday: 'short', hour: 'numeric' }),
      hourLabel: timeFmt(x.t, tz, { hour: 'numeric' }).replace(/\s?([AP])M/i, (_, a) => a.toLowerCase()),
      top: (x.top || []).map(([k, pts]) => ({ key: k, label: FACTOR_LABELS[k] || k, points: pts })),
    };
  });
  const peakIdx = items.reduce((a, it, i) => (it.score > items[a].score ? i : a), 0);
  $('fs-title').textContent = timeFmt(Date.parse(`${e.day}T12:00:00Z`), 'UTC', { weekday: 'long', month: 'short', day: 'numeric' });
  $('fs-sub').textContent = `Peak ${shown(e.peak.score)} (${d.bandLabel}) at ${d.peakAt} · low ${shown(e.low.score)} at ${d.lowAt}`;
  fsShow(() => renderChart($('fs-chart'), $('fs-readout'), items, { fixedTip: true, placeholder: 'Drag across the chart to read any hour.' }), peakIdx);
}

/**
 * Redraw the full-screen chart at its real size when that size changes
 * (rotation, Android hiding its bars), keeping what you had picked.
 * Without this the browser would just stretch the old drawing.
 */
const fsResize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
  if (!fsOpen || !fsApi || !fsDraw) return;
  const host = $('fs-chart');
  const w = Math.max(280, host.clientWidth), hgt = host.clientHeight;
  if (Math.abs(w - fsApi.size.w) < 2 && Math.abs(hgt - fsApi.size.h) < 2) return;
  const keep = fsApi.current();
  fsApi = fsDraw();
  if (keep >= 0) fsApi.show(keep);
}) : null;

function openFullscreen(mode, opener) {
  if (fsOpen) return;
  if (mode === 'outlook' ? !lastChartItems : !historyDays.length) return;
  fsOpen = true;
  fsMode = mode;
  fsZoom = 'all';
  fsOpener = opener || null;
  const fs = $('fs');
  fs.hidden = false;
  document.body.classList.add('fs-open');
  const legend = $('fs-legend');
  legend.textContent = '';
  BANDS.forEach((b, i) => legend.append(h('li', { class: `band-${b.key}` }, h('span', { class: 'swatch' }), `${b.label} ${bandRange(i)}`)));
  history.pushState({ wiFullscreen: true }, '');
  // Hide the phone's browser bars where the browser allows it (Android); iPhone keeps the overlay.
  if (fs.requestFullscreen && !document.fullscreenElement) fs.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  renderFullscreen();
  if (mode === 'history') $('fs-zoom').scrollLeft = $('fs-zoom').scrollWidth; // most recent days in view
  fsResize?.observe($('fs-chart'));
  $('fs-close').focus();
}

function closeFullscreen({ fromHistory = false } = {}) {
  if (!fsOpen) return;
  fsOpen = false;
  fsResize?.unobserve($('fs-chart'));
  $('fs').hidden = true;
  document.body.classList.remove('fs-open');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (!fromHistory && history.state?.wiFullscreen) history.back();
  fsOpener?.focus();
}

/** Say which factors the forecast doesn't reach later in the week (they count as 0 there). */
function renderOutlookNote(items, tz) {
  const note = $('outlook-note');
  const last = items.length - 1;
  const parts = [];
  for (const f of IMPACT_FACTORS) {
    if (!items[last].missing?.includes(f.key)) continue;
    let i = last; // start of the run of hours, ending the week, where this factor has no forecast
    while (i > 1 && items[i - 1].missing?.includes(f.key)) i--;
    parts.push({ i, text: `${lowerFirst(f.label.replace(/ \(.*\)$/, ''))} after ${timeFmt(items[i].t, tz, { weekday: 'short', hour: 'numeric' })}` });
  }
  parts.sort((a, b) => a.i - b.i);
  note.textContent = parts.length ? `Not forecast this far ahead, so counted as 0: ${parts.map((p) => p.text).join('; ')}.` : '';
  note.hidden = !parts.length;
}

/* ------------------------------------------------------------------ */
/* History: past days' peaks and lows                                  */
/* ------------------------------------------------------------------ */
const HISTORY_KEEP_DAYS = 120;
let historyApi = null;
let historyDays = [];
let historyOpen = null;

/** Merge freshly rebuilt days into the ones saved on this phone, so history grows past the 30-day window. */
function mergeHistory(r) {
  const key = `wi-history-v1:${r.location.lat.toFixed(1)},${r.location.lon.toFixed(1)}`;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(key) || '{}'); } catch { /* corrupt: start over */ }
  for (const d of r.history || []) saved[d.day] = d;
  const keep = Object.keys(saved).sort().slice(-HISTORY_KEEP_DAYS);
  const merged = Object.fromEntries(keep.map((k) => [k, saved[k]]));
  try { localStorage.setItem(key, JSON.stringify(merged)); } catch { /* full: show without saving */ }
  return keep.map((k) => merged[k]);
}

function renderHistory(r) {
  const tz = r.location.timeZone;
  const all = mergeHistory(r);
  const card = $('history');
  if (!all.length) { card.hidden = true; return; }
  card.hidden = false;
  const fmtDay = (d, opts) => timeFmt(Date.parse(`${d}T12:00:00Z`), 'UTC', opts);
  const shown30 = all.slice(-30);
  historyDays = shown30.map((d) => {
    const band = BANDS.find((b) => b.key === d.peak.band) || BANDS[0];
    return {
      entry: d, label: fmtDay(d.day, { month: 'short', day: 'numeric' }), showLabel: false,
      longLabel: fmtDay(d.day, { weekday: 'short', month: 'short', day: 'numeric' }),
      peak: d.peak.score, low: d.low.score, bandKey: band.key, bandLabel: band.label,
      peakAt: timeFmt(d.peak.t, tz, { hour: 'numeric' }), lowAt: timeFmt(d.low.t, tz, { hour: 'numeric' }),
      top: (d.peak.factors || []).filter((f) => !f.missing && f.points > 0.05).sort((a, b) => b.points - a.points).slice(0, 3),
    };
  });
  // label every 7th day counting back from the most recent
  historyDays.forEach((d, i) => { d.showLabel = (historyDays.length - 1 - i) % 7 === 0; });
  const worst = historyDays.reduce((a, b) => (b.peak > a.peak ? b : a), historyDays[0]);
  $('history-title').textContent = `Past ${historyDays.length} days`;
  $('history-sub').textContent = `Worst ${shown(worst.peak)} (${worst.bandLabel}) ${worst.longLabel}`;
  historyApi = renderRangeChart($('history-chart'), $('history-tip'), historyDays, {
    onSelect: (i) => { historyOpen = historyDays[i].entry.day; renderHistoryDetail(historyDays[i], tz); },
  });
  if (fsOpen && fsMode === 'history') renderFullscreen();
  const openIdx = historyDays.findIndex((d) => d.entry.day === historyOpen);
  if (openIdx >= 0) { historyApi.select(openIdx); renderHistoryDetail(historyDays[openIdx], tz); }
  else $('history-detail').hidden = true;

  const tb = $('history-table').querySelector('tbody');
  tb.textContent = '';
  for (const d of [...all].reverse()) {
    const band = BANDS.find((b) => b.key === d.peak.band) || BANDS[0];
    tb.append(h('tr', {}, h('td', {}, fmtDay(d.day, { weekday: 'short', month: 'short', day: 'numeric' })),
      h('td', {}, `${fmt(d.peak.score, 1)} ${band.label}, ${timeFmt(d.peak.t, tz, { hour: 'numeric' })}`),
      h('td', {}, `${fmt(d.low.score, 1)}, ${timeFmt(d.low.t, tz, { hour: 'numeric' })}`)));
  }
}

function renderHistoryDetail(d, tz) {
  const panel = $('history-detail');
  panel.textContent = '';
  const e = d.entry;
  const close = h('button', { type: 'button', class: 'day-close', 'aria-label': 'Close' }, '×');
  close.addEventListener('click', () => {
    historyOpen = null; panel.hidden = true; if (historyApi) historyApi.hide();
    $('history-chart').querySelectorAll('.hbar.active').forEach((b) => b.classList.remove('active'));
  });
  const lowBand = BANDS.find((b) => b.key === e.low.band) || BANDS[0];
  panel.append(h('div', { class: 'day-head' },
    h('div', {},
      h('div', { class: 'day-title' }, `${d.longLabel}: ${shown(e.peak.score)} `,
        h('span', { class: `band-label band-${d.bandKey}` }, h('span', { class: 'swatch' }), h('span', { class: 'txt' }, d.bandLabel))),
      h('div', { class: 'muted' }, `Peak ${shown(e.peak.score)} at ${d.peakAt} · low ${shown(e.low.score)} (${lowBand.label}) at ${d.lowAt}`)),
    close));
  const split = BANDS.filter((b) => e.counts?.[b.key]).reverse().map((b) => `${b.label} ${e.counts[b.key]} h`).join(' · ');
  if (split) panel.append(h('p', { class: 'day-split' }, `${split}.`));
  appendBreakdown(panel, { factors: e.peak.factors, raw: e.peak.raw ?? e.peak.score, floor: null, heading: `Why ${shown(e.peak.score)} at ${d.peakAt}` });
  panel.hidden = false;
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
  const m = r.impact.factors.filter((f) => f.missing && !f.combo);
  if (m.length) {
    miss.append(h('p', {}, h('strong', {}, 'Missing right now: '), m.map((f) => f.label).join(', '), '. These count as 0 until data returns.'));
  } else {
    miss.append(h('p', {}, 'All 13 Impact factors have data.'));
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
    btn.querySelector('.tap-hint').textContent = open ? 'Tap to hide' : (btnId === 'anomaly-toggle' && state.report?.anomaly?.climoPeriod ? `vs ${state.report.anomaly.climoPeriod} at ${state.report.anomaly.localHour}:00 · tap for breakdown` : 'Tap for breakdown');
  });
}

function wirePullToRefresh() {
  const ptr = $('ptr');
  const text = ptr.querySelector('.ptr-text');
  const THRESHOLD = 70;
  let startY = null, dist = 0;
  window.addEventListener('touchstart', (e) => {
    if (window.scrollY > 0 || state.loading || fsOpen || e.touches.length !== 1) { startY = null; return; }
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

/* ------------------------------------------------------------------ */
/* App version                                                         */
/* ------------------------------------------------------------------ */
let updateNoteText = '';
let updateNoteUntil = 0;
/** "Updated to version N" for the first 20 s after a new version first runs on this phone. */
function updateNote() {
  return Date.now() < updateNoteUntil ? updateNoteText : '';
}

function initVersion() {
  const released = new Date(`${RELEASED}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  $('app-version').textContent = `Version ${APP_VERSION} · released ${released}`;
  let previous = null;
  try { previous = localStorage.getItem(LS_VERSION); localStorage.setItem(LS_VERSION, String(APP_VERSION)); } catch { /* private mode */ }
  if (previous && Number(previous) !== APP_VERSION) {
    updateNoteText = `App updated to version ${APP_VERSION} (was ${previous}).`;
    updateNoteUntil = Date.now() + 20e3;
  }
}

function wireFullscreen() {
  $('outlook-expand').addEventListener('click', (e) => openFullscreen('outlook', e.currentTarget));
  $('history-expand').addEventListener('click', (e) => openFullscreen('history', e.currentTarget));
  $('fs-close').addEventListener('click', () => closeFullscreen());
  window.addEventListener('popstate', () => closeFullscreen({ fromHistory: true })); // phone back button
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fsOpen) closeFullscreen(); });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && fsOpen) closeFullscreen(); });
  // Rotating the phone re-lays out the chart for the new shape.
  // Rotation resizes the chart area; the ResizeObserver in the full-screen code redraws it.
}

function init() {
  initVersion();
  renderLegend();
  wireFullscreen();
  wireToggle('impact-toggle', 'impact-detail');
  wireToggle('anomaly-toggle', 'anomaly-detail');
  wirePullToRefresh();
  $('refresh').addEventListener('click', () => refresh());
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#chart') && !e.target.closest('#days') && !e.target.closest('#day-detail') && chartApi) chartApi.hide();
    if (!e.target.closest('#history-chart') && historyApi) historyApi.hide();
  });
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (lastChartItems) drawChart(lastChartItems);
      if (historyDays.length && state.report && !fsOpen) renderHistory(state.report);
    }, 150);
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
    showBanner([updateNote(), navigator.onLine === false ? `Offline — showing the last result, from ${agoText(cached.generatedAt)}.` : ''].filter(Boolean).join(' '));
    setStatus(`Updating… (showing ${agoText(cached.generatedAt)})`);
  }
  refresh();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // When a new version of the app takes over this page, reload once so the
    // update shows on this open rather than the next. Skipped on the very
    // first install, when there was no older version to replace.
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js')
      .then((reg) => { swRegistration = reg; })
      .catch(() => { /* app still works online */ });
  }
}

// Home-screen apps resumed from the background don't reload, so ask for a
// newer version whenever the app comes back into view (at most every 5 min).
let swRegistration = null;
let lastUpdateCheck = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !swRegistration) return;
  if (Date.now() - lastUpdateCheck < 5 * 60e3) return;
  lastUpdateCheck = Date.now();
  swRegistration.update().catch(() => { /* offline: try next time */ });
});

init();

// Exposed for debugging in the browser console.
window.__wi = { state, refresh, render, localParts };
