// 7-day Impact outlook: one thin column per hour (168 + now), coloured by band,
// on a y-axis that is at least 0–100 and grows automatically when any hour
// exceeds 100. Day dividers and names along the bottom; drag (or hover, or use
// the arrow keys) to move a crosshair and read any hour.

const SVG = 'http://www.w3.org/2000/svg';

/** Smallest "nice" number ≥ x from 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000, 1200, … */
export function niceCeil(x) {
  if (x <= 100) return 100;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8];
  let mag = Math.pow(10, Math.floor(Math.log10(x)));
  for (;;) {
    for (const s of steps) if (s * mag >= x - 1e-9) return s * mag;
    mag *= 10;
  }
}

/** Y-axis max for a set of scores: 100, or the next nice number above the peak plus a little headroom. */
export function chartMax(scores) {
  const peak = Math.max(0, ...scores.filter(Number.isFinite));
  return peak <= 100 ? 100 : niceCeil(peak * 1.06);
}

function el(name, attrs = {}) {
  const n = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

function niceStep(yMax) {
  const raw = (yMax - 100) / 3;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const s of [1, 2, 2.5, 5, 10]) if (s * mag >= raw) return s * mag;
  return 10 * mag;
}

/**
 * @param {HTMLElement} host
 * @param {HTMLElement} tip
 * @param {{longLabel:string, score:number, bandKey:string, bandLabel:string, top:Array,
 *          floor:object|null, isNow:boolean, day:string, dayLabel:string}[]} items
 * @returns {{yMax:number, show:(i:number)=>void, hide:()=>void}}
 */
export function renderChart(host, tip, items, opts = {}) {
  // opts.fixedTip: the readout sits in its own panel (full screen) instead of floating over the chart.
  // opts.placeholder: text for that panel when no hour is picked.
  const fixedTip = !!opts.fixedTip;
  host.textContent = '';
  const setPlaceholder = () => {
    tip.className = 'chart-readout';
    tip.textContent = '';
    const hint = document.createElement('div');
    hint.className = 'ro-hint';
    hint.textContent = opts.placeholder || '';
    tip.append(hint);
  };
  if (fixedTip) { setPlaceholder(); tip.hidden = false; } else tip.hidden = true;
  const W = Math.max(280, host.clientWidth || 340);
  const H = host.clientHeight || 220;
  const m = { l: 34, r: 6, t: 10, b: 24 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const yMax = chartMax(items.flatMap((d) => [d.score, d.hi ?? 0]));
  const y = (v) => m.t + ph - (Math.max(0, v) / yMax) * ph;
  const base = m.t + ph;
  const n = items.length;
  const slot = pw / n;
  const xOf = (i) => m.l + i * slot;

  const peak = items.reduce((a, d, i) => (d.score > items[a].score ? i : a), 0);
  const svg = el('svg', {
    viewBox: `0 0 ${W} ${H}`, role: 'group', tabindex: '0',
    'aria-label': `Impact Score for each hour of the next 7 days, axis 0 to ${yMax}. Peak ${Math.floor(items[peak].score)} ${items[peak].longLabel}. Use the arrow keys to read each hour.`,
  });
  // Hazard-stripe fill for the open-ended top tier (Apocalyptic).
  const defs = el('defs');
  const pat = el('pattern', { id: 'wi-hazard', patternUnits: 'userSpaceOnUse', width: 8, height: 8, patternTransform: 'rotate(45)' });
  pat.append(el('rect', { class: 'stripe-bg', width: 8, height: 8 }), el('rect', { class: 'stripe-fg', width: 3, height: 8 }));
  defs.append(pat);
  svg.append(defs);

  // Gridlines: band boundaries, plus nice steps above 100 when the axis grows.
  const ticks = [0, 20, 40, 70, 100];
  if (yMax > 100) {
    const step = niceStep(yMax);
    for (let v = 100 + step; v < yMax - 0.6 * step; v += step) ticks.push(Math.round(v));
    ticks.push(yMax);
  }
  let lastLabelY = Infinity;
  for (const v of ticks) {
    const yy = Math.round(y(v)) + 0.5;
    svg.append(el('line', { class: 'grid', x1: m.l, x2: W - m.r, y1: yy, y2: yy }));
    if (lastLabelY - yy >= 12 || v === 0) {
      const t = el('text', { class: 'axis-label', x: m.l - 6, y: yy + 4, 'text-anchor': 'end' });
      t.textContent = String(v);
      svg.append(t);
      lastLabelY = yy;
    }
  }

  // A week: one column per hour, touching (slightly overlapped so no seams show).
  // A day or less (zoomed in): separate bars with rounded tops and a 2px gap.
  const dense = n > 48;
  const bw = dense ? slot : Math.max(3, Math.min(24, slot - 2));
  items.forEach((d, i) => {
    const top = Math.min(base - 1.5, y(d.score));
    if (dense) {
      svg.append(el('rect', {
        class: `col band-${d.bandKey}`, x: xOf(i).toFixed(2), y: top.toFixed(2),
        width: (slot + (i < n - 1 ? 0.6 : 0)).toFixed(2), height: (base - top).toFixed(2),
      }));
    } else {
      const x = xOf(i) + (slot - bw) / 2, r = Math.min(4, base - top, bw / 2);
      svg.append(el('path', {
        class: `col band-${d.bandKey}`,
        d: `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${base}Z`,
      }));
    }
  });

  // Uncertainty, read bottom to top on every column: solid colour up to the
  // likely low, faded colour from there to the score, grey from the score up to
  // the likely high. A cased line marks the low, so it stands out on any colour.
  let maybe = '', above = '', low = '', high = '', prev = -2;
  items.forEach((d, i) => {
    if (d.lo == null || d.hi == null) return;
    const x = dense ? xOf(i) : xOf(i) + (slot - bw) / 2;
    const w = dense ? slot + (i < n - 1 ? 0.6 : 0) : bw;
    const yTop = Math.min(base - 1.5, y(d.score));
    const yLo = Math.min(base - 1, y(d.lo)), yHi = y(d.hi);
    const box = (y1, y2, r = 0) => (r > 0.5
      ? `M${x.toFixed(2)},${y2.toFixed(2)}V${(y1 + r).toFixed(2)}q0,${-r.toFixed(2)} ${r.toFixed(2)},${-r.toFixed(2)}h${(w - 2 * r).toFixed(2)}q${r.toFixed(2)},0 ${r.toFixed(2)},${r.toFixed(2)}V${y2.toFixed(2)}Z`
      : `M${x.toFixed(2)},${y1.toFixed(2)}h${w.toFixed(2)}V${y2.toFixed(2)}h${-w.toFixed(2)}Z`);
    if (yLo > yTop) maybe += box(yTop, yLo, dense ? 0 : Math.min(4, bw / 2, yLo - yTop));
    if (yHi < yTop) above += box(yHi, yTop);
    // a week: one continuous stepped line; zoomed in: a cap on each bar
    const join = dense && prev === i - 1;
    low += join ? `V${yLo.toFixed(2)}h${slot.toFixed(2)}` : `M${x.toFixed(2)},${yLo.toFixed(2)}h${(dense ? slot : w).toFixed(2)}`;
    high += join ? `V${yHi.toFixed(2)}h${slot.toFixed(2)}` : `M${x.toFixed(2)},${yHi.toFixed(2)}h${(dense ? slot : w).toFixed(2)}`;
    prev = i;
  });
  if (low) {
    svg.append(
      el('path', { class: 'range-above', d: above }),
      el('path', { class: 'range-maybe', d: maybe }),
      el('path', { class: 'range-high', d: high }),
      el('path', { class: 'range-low-case', d: low }),
      el('path', { class: 'range-low', d: low }),
    );
  }

  // Zoomed in (≤ 48 h): hour labels, with the day's name where a new day starts.
  // A week: day dividers and day names.
  if (!dense) {
    const every = slot >= 30 ? 1 : slot >= 15 ? 2 : 3;
    const dayStarts = items.map((d, i) => (i > 0 && d.day !== items[i - 1].day ? i : -1)).filter((i) => i > 0);
    const nearDayStart = (i) => dayStarts.some((b) => b !== i && Math.abs(b - i) < every);
    items.forEach((d, i) => {
      const newDay = dayStarts.includes(i);
      if (!d.isNow && !newDay && (i % every !== 0 || nearDayStart(i))) return; // day names win over hour labels
      const t = el('text', { class: d.isNow || newDay ? 'now-label' : 'axis-label', x: xOf(i) + slot / 2, y: H - 6, 'text-anchor': 'middle' });
      t.textContent = d.isNow ? 'Now' : newDay ? d.dayLabel : d.hourLabel || '';
      svg.append(t);
    });
  }
  let start = 0;
  const label = (from, to) => {
    const width = (to - from) * slot;
    if (!dense || width < 22) return;
    const t = el('text', { class: items[from].isNow ? 'now-label' : 'axis-label', x: xOf(from) + width / 2, y: H - 6, 'text-anchor': 'middle' });
    t.textContent = items[from].dayLabel;
    svg.append(t);
  };
  for (let i = 1; i <= n; i++) {
    if (i === n || items[i].day !== items[i - 1].day) {
      label(start, i);
      if (i < n) {
        const x = Math.round(xOf(i)) + 0.5;
        svg.append(el('line', { class: 'day-sep', x1: x, x2: x, y1: m.t, y2: base + 4 }));
      }
      start = i;
    }
  }

  // Crosshair, marker and tooltip.
  const cross = el('line', { class: 'crosshair', y1: m.t, y2: base, visibility: 'hidden' });
  const dot = el('circle', { class: 'cross-dot', r: 5, visibility: 'hidden' });
  // On the picked hour: a bracket from the likely low to the likely high.
  const bracketCase = el('path', { class: 'bracket-case', visibility: 'hidden' });
  const bracket = el('path', { class: 'bracket', visibility: 'hidden' });
  svg.append(cross, bracketCase, bracket, dot);
  let current = -1;

  const show = (i) => {
    i = Math.max(0, Math.min(n - 1, i));
    current = i;
    const d = items[i];
    const cx = xOf(i) + slot / 2;
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', cx); dot.setAttribute('cy', y(d.score)); dot.setAttribute('visibility', 'visible');
    dot.setAttribute('class', `cross-dot band-${d.bandKey}`);
    const ranged = d.lo != null && d.hi != null;
    for (const b of [bracketCase, bracket]) {
      if (ranged) b.setAttribute('d', `M${cx - 6},${y(d.hi)}h12M${cx},${y(d.hi)}V${y(d.lo)}M${cx - 6},${y(d.lo)}h12`);
      b.setAttribute('visibility', ranged ? 'visible' : 'hidden');
    }

    tip.textContent = '';
    tip.className = `${fixedTip ? 'chart-readout' : 'chart-tip'} band-${d.bandKey}`;
    // Fixed readout: score on the left, factors on the right, so its height never
    // changes from hour to hour (a changing height would resize the chart).
    const main = fixedTip ? document.createElement('div') : tip;
    const side = fixedTip ? document.createElement('div') : tip;
    if (fixedTip) { main.className = 'ro-main'; side.className = 'ro-factors'; tip.append(main, side); }
    const line = (parent, cls, text) => { const e = document.createElement('div'); e.className = cls; e.textContent = text; parent.append(e); return e; };
    const val = line(main, 'tip-val', `${Math.floor(d.score)}`);
    if (fixedTip) { // the hour sits beside the number, so it is never cut off
      const when = document.createElement('span'); when.className = 'ro-when'; when.textContent = ` ${d.longLabel}`;
      val.append(when);
    }
    const head = document.createElement('div');
    const key = document.createElement('span');
    key.className = 'tip-key';
    head.append(key, document.createTextNode(fixedTip ? d.bandLabel : `${d.bandLabel} · ${d.longLabel}`));
    main.append(head);
    if (d.lo != null && d.hi != null) line(main, 'tip-sub', `Likely ${Math.floor(d.lo)}–${Math.floor(d.hi)}`);
    if (d.floor) line(main, 'tip-sub', `Raised by ${d.floor.event}`);
    for (const f of d.top.slice(0, 3)) {
      if (!fixedTip) { line(side, 'tip-sub', `${f.label}: ${f.points.toFixed(1)}`); continue; }
      // name may be shortened to fit; the points always show
      const row = line(side, 'tip-sub ro-f', '');
      const name = document.createElement('span'); name.className = 'ro-name'; name.textContent = f.label;
      const pts = document.createElement('span'); pts.className = 'ro-pts'; pts.textContent = f.points.toFixed(1);
      row.append(name, pts);
    }
    if (fixedTip && !d.top.length) line(side, 'tip-sub', 'No factor above its onset');
    tip.hidden = false;
    if (fixedTip) return;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const left = Math.max(0, Math.min(W - tw, cx - tw / 2));
    tip.style.left = `${left + host.offsetLeft}px`;
    tip.style.top = `${Math.max(-th - 4, y(d.score) - th - 12) + host.offsetTop}px`;
  };
  const hide = () => {
    current = -1;
    if (fixedTip) setPlaceholder(); else tip.hidden = true;
    for (const e of [cross, dot, bracket, bracketCase]) e.setAttribute('visibility', 'hidden');
  };

  const indexAt = (clientX) => {
    const r = svg.getBoundingClientRect();
    const x = ((clientX - r.left) / r.width) * W;
    return Math.floor((x - m.l) / slot);
  };
  svg.addEventListener('pointerdown', (e) => show(indexAt(e.clientX)));
  svg.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) show(indexAt(e.clientX));
  });
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hide(); });
  svg.addEventListener('focus', () => show(current >= 0 ? current : 0));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, PageDown: 24, PageUp: -24 }[e.key];
    if (step) { show((current < 0 ? 0 : current) + step); e.preventDefault(); }
    else if (e.key === 'Home') { show(0); e.preventDefault(); }
    else if (e.key === 'End') { show(n - 1); e.preventDefault(); }
    else if (e.key === 'Escape') hide();
  });

  host.append(svg);
  return { yMax, show, hide, current: () => current, size: { w: W, h: H }, plot: { l: m.l, w: pw, W } };
}

/**
 * Past days: one floating bar per day from its low to its peak, coloured by the
 * peak's band. Tap (or arrow keys) to pick a day; onSelect(i) is called with it.
 * @param {{label:string, longLabel:string, peak:number, low:number, bandKey:string, bandLabel:string, peakAt:string, lowAt:string}[]} days
 */
export function renderRangeChart(host, tip, days, { onSelect, fixedTip = false, placeholder = '' } = {}) {
  host.textContent = '';
  const setPlaceholder = () => {
    tip.className = 'chart-readout';
    tip.textContent = '';
    const hint = document.createElement('div');
    hint.className = 'ro-hint';
    hint.textContent = placeholder;
    tip.append(hint);
  };
  if (fixedTip) { setPlaceholder(); tip.hidden = false; } else tip.hidden = true;
  const W = Math.max(280, host.clientWidth || 340);
  const H = host.clientHeight || 180;
  const m = { l: 34, r: 6, t: 10, b: 24 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const yMax = chartMax(days.map((d) => d.peak));
  const y = (v) => m.t + ph - (Math.max(0, v) / yMax) * ph;
  const n = days.length;
  const slot = pw / Math.max(n, 1);
  const bw = Math.max(3, Math.min(24, slot - 2));
  const xOf = (i) => m.l + i * slot;

  const svg = el('svg', {
    viewBox: `0 0 ${W} ${H}`, role: 'group', tabindex: '0',
    'aria-label': `Daily low to peak Impact Score for the past ${n} days, with a line at each day's average, axis 0 to ${yMax}. Use the arrow keys to pick a day.`,
  });
  const defs = el('defs');
  const pat = el('pattern', { id: 'wi-hazard-h', patternUnits: 'userSpaceOnUse', width: 8, height: 8, patternTransform: 'rotate(45)' });
  pat.append(el('rect', { class: 'stripe-bg', width: 8, height: 8 }), el('rect', { class: 'stripe-fg', width: 3, height: 8 }));
  defs.append(pat);
  svg.append(defs);

  const ticks = [0, 20, 40, 70, 100];
  if (yMax > 100) {
    const step = niceStep(yMax);
    for (let v = 100 + step; v < yMax - 0.6 * step; v += step) ticks.push(Math.round(v));
    ticks.push(yMax);
  }
  let lastLabelY = Infinity;
  for (const v of ticks) {
    const yy = Math.round(y(v)) + 0.5;
    svg.append(el('line', { class: 'grid', x1: m.l, x2: W - m.r, y1: yy, y2: yy }));
    if (lastLabelY - yy >= 12 || v === 0) {
      const t = el('text', { class: 'axis-label', x: m.l - 6, y: yy + 4, 'text-anchor': 'end' });
      t.textContent = String(v);
      svg.append(t);
      lastLabelY = yy;
    }
  }

  // Many days (pinched out over months): touching columns instead of separate rounded bars.
  const thin = slot < 6;
  const w = thin ? slot + 0.3 : bw;
  // Date labels: a week apart for a month or so; month starts for longer; years for very long spans.
  const labelAt = (d, i) => {
    if (n <= 45) return (n - 1 - i) % 7 === 0 ? d.label : null;
    if (!d.day.endsWith('-01')) return null;
    if (slot * 30 >= 30) return d.monthLabel;
    return d.day.endsWith('-01-01') ? d.day.slice(0, 4) : null;
  };
  const bars = days.map((d, i) => {
    const x = thin ? xOf(i) : xOf(i) + (slot - bw) / 2;
    const top = y(d.peak);
    const bottom = Math.max(top + (thin ? 1.5 : 3), y(d.low));
    const r = thin ? 0 : Math.min(3, bw / 2);
    const bar = el('rect', { class: `hbar band-${d.bandKey}`, x: x.toFixed(2), y: top.toFixed(2), width: w.toFixed(2), height: (bottom - top).toFixed(2), rx: r, ry: r });
    svg.append(bar);
    // the day average: a short line across the bar
    if (d.avg != null && !thin) {
      const ya = Math.min(bottom, Math.max(top, y(d.avg))).toFixed(2);
      svg.append(el('line', { class: 'avg-tick', x1: (x - 1.5).toFixed(2), x2: (x + w + 1.5).toFixed(2), y1: ya, y2: ya }));
    }
    const text = labelAt(d, i);
    if (text) {
      const t = el('text', { class: 'axis-label', x: xOf(i) + slot / 2, y: H - 6, 'text-anchor': 'middle' });
      t.textContent = text;
      svg.append(t);
    }
    return bar;
  });

  let current = -1;
  const show = (i, select = true) => {
    i = Math.max(0, Math.min(n - 1, i));
    current = i;
    bars.forEach((b, j) => b.classList.toggle('active', j === i));
    const d = days[i];
    tip.textContent = '';
    tip.className = `${fixedTip ? 'chart-readout' : 'chart-tip'} band-${d.bandKey}`;
    const main = fixedTip ? document.createElement('div') : tip;
    const side = fixedTip ? document.createElement('div') : tip;
    if (fixedTip) { main.className = 'ro-main'; side.className = 'ro-factors'; tip.append(main, side); }
    const v = document.createElement('div');
    v.className = 'tip-val';
    v.textContent = `${Math.floor(d.peak)}`;
    const head = document.createElement('div');
    const key = document.createElement('span');
    key.className = 'tip-key';
    head.append(key, document.createTextNode(`${d.bandLabel} · ${fixedTip ? d.label : d.longLabel}`)); // short date where space is tight
    const sub = document.createElement('div');
    sub.className = 'tip-sub';
    sub.textContent = `Peak ${d.peakAt}${d.avg != null ? ` · avg ${Math.floor(d.avg + 1e-9)}` : ''} · low ${Math.floor(d.low)} at ${d.lowAt}`;
    main.append(v, head, sub);
    if (fixedTip) {
      // why the day peaked: its peak hour's biggest factors (name may shorten; points always show)
      for (const f of (d.top || []).slice(0, 3)) {
        const row = document.createElement('div'); row.className = 'tip-sub ro-f';
        const nm = document.createElement('span'); nm.className = 'ro-name'; nm.textContent = f.label;
        const pt = document.createElement('span'); pt.className = 'ro-pts'; pt.textContent = f.points.toFixed(1);
        row.append(nm, pt); side.append(row);
      }
    }
    tip.hidden = false;
    if (fixedTip) { if (select && onSelect) onSelect(i); return; }
    const cx = xOf(i) + slot / 2;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    tip.style.left = `${Math.max(0, Math.min(W - tw, cx - tw / 2)) + host.offsetLeft}px`;
    tip.style.top = `${Math.max(-th - 4, y(d.peak) - th - 12) + host.offsetTop}px`;
    if (select && onSelect) onSelect(i);
  };
  const hide = () => {
    if (fixedTip) { current = -1; bars.forEach((b) => b.classList.remove('active')); setPlaceholder(); } else tip.hidden = true;
  };
  const indexAt = (clientX) => {
    const r = svg.getBoundingClientRect();
    return Math.floor((((clientX - r.left) / r.width) * W - m.l) / slot);
  };
  svg.addEventListener('pointerdown', (e) => show(indexAt(e.clientX)));
  // In full screen, dragging reads one day after another.
  svg.addEventListener('pointermove', (e) => {
    if (fixedTip && (e.buttons || e.pressure > 0)) { const i = indexAt(e.clientX); if (i !== current) show(i); }
  });
  svg.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (step) { show((current < 0 ? n - 1 : current) + step); e.preventDefault(); }
    else if (e.key === 'Home') { show(0); e.preventDefault(); }
    else if (e.key === 'End') { show(n - 1); e.preventDefault(); }
  });
  host.append(svg);
  return { yMax, show, hide, select: (i) => show(i, false), current: () => current, size: { w: W, h: H }, plot: { l: m.l, w: pw, W } };
}
