// 24-hour Impact outlook: one bar per hour, coloured by band, on a y-axis
// that is at least 0–100 and grows automatically when any hour exceeds 100.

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

function barPath(x, yTop, w, base) {
  const h = base - yTop;
  const r = Math.min(4, h, w / 2);
  return `M${x},${base}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${base}Z`;
}

/**
 * @param {HTMLElement} host
 * @param {HTMLElement} tip
 * @param {{label:string, longLabel:string, score:number, bandKey:string, bandLabel:string, top:Array, floor:object|null, isNow:boolean}[]} items
 */
export function renderChart(host, tip, items) {
  host.textContent = '';
  tip.hidden = true;
  const W = Math.max(280, host.clientWidth || 340);
  const H = host.clientHeight || 220;
  const m = { l: 34, r: 6, t: 10, b: 24 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const yMax = chartMax(items.map((d) => d.score));
  const y = (v) => m.t + ph - (v / yMax) * ph;
  const base = m.t + ph;

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': `Impact Score for the next 24 hours, axis 0 to ${yMax}` });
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
  const n = items.length;
  const slot = pw / n;
  const bw = Math.max(3, Math.min(24, slot - 2));
  const bars = [];
  items.forEach((d, i) => {
    const x = m.l + i * slot + (slot - bw) / 2;
    const top = Math.min(base - 2, y(Math.max(0, d.score)));
    const p = el('path', { class: `bar band-${d.bandKey}`, d: barPath(x, top, bw, base) });
    svg.append(p);
    bars.push(p);
    if (d.isNow || i % 3 === 0) {
      const t = el('text', { class: d.isNow ? 'now-label' : 'axis-label', x: m.l + i * slot + slot / 2, y: H - 6, 'text-anchor': 'middle' });
      t.textContent = d.label;
      svg.append(t);
    }
  });

  // Hit targets: the whole column, taller and wider than the bar.
  const show = (i) => {
    const d = items[i];
    bars.forEach((b, j) => b.classList.toggle('dim', j !== i));
    tip.textContent = '';
    tip.className = `chart-tip band-${d.bandKey}`;
    const v = document.createElement('div');
    v.className = 'tip-val';
    v.textContent = `${Math.floor(d.score)}`;
    const head = document.createElement('div');
    const key = document.createElement('span');
    key.className = 'tip-key';
    head.append(key, document.createTextNode(`${d.bandLabel} · ${d.longLabel}`));
    tip.append(v, head);
    if (d.floor) {
      const f = document.createElement('div');
      f.className = 'tip-sub';
      f.textContent = `Raised by ${d.floor.event}`;
      tip.append(f);
    }
    for (const f of d.top.slice(0, 3)) {
      const r = document.createElement('div');
      r.className = 'tip-sub';
      r.textContent = `${f.label}: ${f.points.toFixed(1)}`;
      tip.append(r);
    }
    tip.hidden = false;
    const cx = m.l + i * slot + slot / 2;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const left = Math.max(0, Math.min(W - tw, cx - tw / 2));
    const barTop = y(Math.max(0, d.score));
    tip.style.left = `${left + host.offsetLeft}px`;
    tip.style.top = `${Math.max(-th - 4, barTop - th - 10) + host.offsetTop}px`;
  };
  const hide = () => {
    tip.hidden = true;
    bars.forEach((b) => b.classList.remove('dim'));
  };
  items.forEach((d, i) => {
    const r = el('rect', {
      class: 'hit', x: m.l + i * slot, y: 0, width: slot, height: H, tabindex: '0', role: 'img',
      'aria-label': `${d.longLabel}: ${Math.floor(d.score)}, ${d.bandLabel}`,
    });
    r.addEventListener('pointerenter', () => show(i));
    r.addEventListener('pointerdown', () => show(i));
    r.addEventListener('focus', () => show(i));
    r.addEventListener('blur', hide);
    svg.append(r);
  });
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hide(); });
  host.append(svg);
  return { yMax, hide };
}

function niceStep(yMax) {
  const raw = (yMax - 100) / 3;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const s of [1, 2, 2.5, 5, 10]) if (s * mag >= raw) return s * mag;
  return 10 * mag;
}
