// zigsniff RF view V5. Storyboard and visual rules: docs/rf-view-storyboard.md.
// Data: host/sdrweb.py (SSE /events, GET /api/state, POST /api/config and /api/iq). No dependencies.
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const css = getComputedStyle(document.documentElement);
const C = Object.fromEntries(['bg', 'panel', 'line', 'line-2', 'text', 'muted', 'dim', 'zb', 'wifi', 'ble', 'lo', 'mk', 'peak', 'min']
  .map((k) => [k, css.getPropertyValue(`--${k}`).trim()]));
const MONO = css.getPropertyValue('--mono').trim();
const rgba = (hex, a) => `rgba(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',')},${a})`;

// ---------------------------------------------------------------- channel plans
const ALL = [
  ...Array.from({ length: 16 }, (_, i) => ({ proto: 'zb', ch: 11 + i, f: 2405 + 5 * i, w: 2 })),
  ...[1, 5, 6, 9, 11, 13].map((ch) => ({ proto: 'wifi', ch, f: 2407 + 5 * ch, w: 20 })),
  // BLE RF index k -> channel number: 37/38/39 advertising at k = 0/12/39, data channels in between
  ...Array.from({ length: 40 }, (_, k) => ({ proto: 'ble', ch: k === 0 ? 37 : k === 12 ? 38 : k === 39 ? 39 : k < 12 ? k - 1 : k - 2, f: 2402 + 2 * k, w: 2 })),
].map((c) => ({ ...c, id: `${c.proto}${c.ch}` }));
const NAME = { zb: 'Zigbee', wifi: 'Wi-Fi', ble: 'BLE' };
const LANES = ['wifi', 'zb', 'ble'];   // plan lanes, top to bottom
const ORDER = ['zb', 'ble', 'wifi'];   // activity table groups
const WF_ROWS = 512;

const S = {
  state: null, last: null, status: {}, lastErr: null, tuneTo: null,
  n: 0, center: 0, span: 0, lo: 0, d: 1, t0: 0,
  cur: null, avg: null, peak: null, min: null, avgN: 1, ref: 80, range: 60, needAuto: true,
  paused: false, dirty: true, vLo: 0, vHi: 1, geo: null, hover: null, hoverCh: null, drag: null,
  mk: [null, null], sel: null, cs: new Map(), thr: 10, layers: {}, rowEls: new Map(),
  frames: 0, fps: 0, rows: 0, rowRate: 0, iq: null, iqBusy: false, lut: null,
};

function visibleChannels(p) {
  if (!$(`l-${p}`).checked) return [];
  let list = ALL.filter((c) => c.proto === p);
  if (p === 'wifi') { const set = $('l-wifi-plan').value === 'eu' ? [1, 5, 9, 13] : [1, 6, 11]; list = list.filter((c) => set.includes(c.ch)); }
  if (p === 'ble' && $('l-ble-plan').value === 'adv') list = list.filter((c) => c.ch >= 37);
  return list.sort((a, b) => a.ch - b.ch);
}
function refreshLayers() {
  for (const p of LANES) S.layers[p] = visibleChannels(p);
  if (S.sel && !LANES.some((p) => S.layers[p].some((c) => c.id === S.sel))) S.sel = null;
  buildTable(); S.dirty = true;
}

// ---------------------------------------------------------------- palettes
const PAL = {
  sdr: ['#000000', '#000c3a', '#0029a8', '#0080ff', '#00e0ff', '#40ff80', '#ffff00', '#ff8000', '#ff0000'],
  turbo: ['#30123b', '#4662d7', '#36aaf9', '#1ae4b6', '#72fe5e', '#c8ef34', '#faba39', '#f66b19', '#ca2a04', '#7a0403'],
  inferno: ['#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4'],
  gray: ['#000000', '#ffffff'],
};
function buildLut(name) {
  const st = PAL[name].map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (st.length - 1), k = Math.min(Math.floor(t), st.length - 2), u = t - k;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = st[k][c] + (st[k + 1][c] - st[k][c]) * u;
  }
  return lut;
}
S.lut = buildLut('sdr');

// ---------------------------------------------------------------- data in
const wf = document.createElement('canvas'), xwf = wf.getContext('2d');

function retuned(center, span, n) {
  const sameSpan = span === S.span && n === S.n, dc = center - S.center;
  Object.assign(S, { center, span, n, lo: center - span / 2, d: span / n, avg: null, peak: null, min: null, t0: performance.now() });
  S.cs.clear();
  wf.width = n; wf.height = WF_ROWS; xwf.fillStyle = C.bg; xwf.fillRect(0, 0, n, WF_ROWS);
  if (sameSpan) { S.vLo += dc; S.vHi += dc; clampView(); } else { S.vLo = S.lo; S.vHi = S.lo + span; }
  renderTuner(); renderReadouts();
}

function onSpec(d) {
  const raw = Uint8Array.from(atob(d.bins), (c) => c.charCodeAt(0));
  const db = Float32Array.from(raw, (c) => c / 2);   // codes are 20·log10(|X|²), so dB = code / 2
  if (raw.length !== S.n || d.center !== S.center || d.fs / 1e6 !== S.span) retuned(d.center, d.fs / 1e6, raw.length);
  S.last = d; $('empty').hidden = true;
  if (S.paused) return;
  S.frames++; S.cur = db;
  if (S.needAuto) { S.needAuto = false; autoRange(); }
  const a = 1 - 1 / S.avgN;
  if (!S.avg || !a) S.avg = db.slice(); else for (let i = 0; i < db.length; i++) S.avg[i] = a * S.avg[i] + (1 - a) * db[i];
  if (!S.peak) S.peak = db.slice(); else for (let i = 0; i < db.length; i++) if (db[i] > S.peak[i]) S.peak[i] = db[i];
  if (!S.min) S.min = db.slice(); else for (let i = 0; i < db.length; i++) if (db[i] < S.min[i]) S.min[i] = db[i];
  pushRow(db); S.rows++;
  measure(db);
  S.dirty = true;
}

function pushRow(db) {
  const n = db.length, bot = S.ref - S.range;
  xwf.drawImage(wf, 0, 0, n, WF_ROWS - 1, 0, 1, n, WF_ROWS - 1);
  const row = xwf.createImageData(n, 1);
  for (let i = 0; i < n; i++) {
    const k = Math.round(clamp((db[i] - bot) / S.range, 0, 1) * 255) * 3;
    row.data[i * 4] = S.lut[k]; row.data[i * 4 + 1] = S.lut[k + 1]; row.data[i * 4 + 2] = S.lut[k + 2]; row.data[i * 4 + 3] = 255;
  }
  xwf.putImageData(row, 0, 0);
}

function chan(id) {
  let s = S.cs.get(id);
  if (!s) S.cs.set(id, s = { level: NaN, floor: null, above: false, lastEdge: -1e9, edges: [], all: [], hit: [], sec: 0, hist: new Array(60).fill(0) });
  return s;
}
// Per channel: strongest bin, a noise floor that follows dips at once and rises slowly, and
// "bursts" = rising edges above floor + threshold. Sampled at <=25 spectra/s: an activity index, not packets.
function measure(db) {
  const now = performance.now(), n = db.length;
  for (const c of ALL) {
    const s = chan(c.id);
    const i0 = Math.ceil((c.f - c.w / 2 - S.lo) / S.d - 0.5), i1 = Math.floor((c.f + c.w / 2 - S.lo) / S.d - 0.5);
    if (i0 < 0 || i1 >= n || i1 < i0) { s.level = NaN; continue; }
    let m = -Infinity;
    for (let i = i0; i <= i1; i++) if (db[i] > m) m = db[i];
    s.level = m;
    s.floor = s.floor === null || m < s.floor ? m : s.floor + 0.01 * (m - s.floor);
    const above = m > s.floor + S.thr;
    if (above && !s.above) { s.edges.push(now); s.sec++; s.lastEdge = now; }
    s.above = above;
    s.all.push(now); if (above) s.hit.push(now);
    for (const arr of [s.edges, s.all, s.hit]) while (arr.length && arr[0] < now - 5000) arr.shift();
  }
}

// ---------------------------------------------------------------- geometry
const cv = $('c-main'), g = cv.getContext('2d'), plot = $('plot');
function geo() {
  const dpr = window.devicePixelRatio || 1, r = cv.getBoundingClientRect();
  const W = Math.max(1, Math.round(r.width * dpr)), H = Math.max(1, Math.round(r.height * dpr));
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const G = 58 * dpr, PW = W - G;
  const lanes = LANES.filter((p) => S.layers[p].length), laneH = 17 * dpr;
  const planH = lanes.length ? lanes.length * laneH + 2 * dpr : 0;
  const specH = Math.round((H - planH) * (+$('i-split').value / 100));
  return { dpr, W, H, G, PW, lanes, laneH, sTop: 22 * dpr, sBot: specH - 20 * dpr, specH, planTop: specH, wfTop: specH + planH, wfH: H - specH - planH };
}
const X = (f) => ((f - S.vLo) / (S.vHi - S.vLo)) * S.geo.PW;
const F = (x) => S.vLo + (x / S.geo.PW) * (S.vHi - S.vLo);
const binOf = (f) => clamp(Math.round((f - S.lo) / S.d - 0.5), 0, S.n - 1);
const levelAt = (f, arr = S.avg) => (arr ? arr[binOf(f)] : NaN);
function clampView() {
  const minW = Math.max(8 * S.d, 0.5), w = clamp(S.vHi - S.vLo, minW, S.span);
  S.vLo = clamp(S.vLo, S.lo, S.lo + S.span - w); S.vHi = S.vLo + w;
}
const fullView = () => S.vHi - S.vLo >= S.span - 1e-9;
function niceStep(w) { return [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50].find((s) => s >= w / 10) || 100; }
function channelAt(p, f) { return S.layers[p].find((c) => Math.abs(f - c.f) <= c.w / 2); }
function laneAt(y) {
  const G_ = S.geo; if (!G_ || y < G_.planTop || y >= G_.wfTop) return null;
  return G_.lanes[Math.floor((y - G_.planTop - G_.dpr) / G_.laneH)] || null;
}

// ---------------------------------------------------------------- drawing
function draw() {
  const Gm = (S.geo = geo()), { dpr, W, H, PW, sTop, sBot, planTop, wfTop, wfH, lanes, laneH } = Gm;
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  if (!S.n) return;
  const now = performance.now(), bot = S.ref - S.range;
  const Y = (v) => sBot - ((v - bot) / S.range) * (sBot - sTop);
  const focus = (c) => c.id === S.sel || c.id === S.hoverCh;
  g.save(); g.beginPath(); g.rect(0, 0, PW, H); g.clip();
  g.lineWidth = 1; g.font = `${11 * dpr}px ${MONO}`; g.textBaseline = 'alphabetic';

  // channel tints in the spectrum
  for (const p of LANES) for (const c of S.layers[p]) {
    const x0 = X(c.f - c.w / 2), x1 = X(c.f + c.w / 2);
    if (x1 < 0 || x0 > PW) continue;
    g.fillStyle = rgba(C[p], focus(c) ? 0.18 : p === 'wifi' ? 0.035 : 0.07);
    g.fillRect(x0, sTop, x1 - x0, sBot - sTop);
  }
  // grid
  const dbStep = S.range > 80 ? 20 : S.range > 30 ? 10 : 5;
  g.strokeStyle = 'rgba(255,255,255,0.07)';
  for (let v = Math.ceil(bot / dbStep) * dbStep; v <= S.ref; v += dbStep) {
    const y = Math.round(Y(v)) + 0.5; g.beginPath(); g.moveTo(0, y); g.lineTo(PW, y); g.stroke();
  }
  const fs = niceStep(S.vHi - S.vLo), dec = fs < 1 ? 1 : 0;
  g.textAlign = 'center'; g.fillStyle = C.muted;
  for (let k = Math.ceil(S.vLo / fs); k * fs <= S.vHi; k++) {
    const f = k * fs, x = Math.round(X(f)) + 0.5;
    g.beginPath(); g.moveTo(x, sTop); g.lineTo(x, sBot); g.stroke();
    if (x > 20 * dpr && x < PW - 20 * dpr) g.fillText(f.toFixed(dec), x, sBot + 14 * dpr);
  }
  g.strokeStyle = C['line-2']; g.strokeRect(0.5, sTop + 0.5, PW - 1, sBot - sTop);

  // traces
  const i0 = Math.max(0, Math.floor((S.vLo - S.lo) / S.d) - 1), i1 = Math.min(S.n - 1, Math.ceil((S.vHi - S.lo) / S.d) + 1);
  const bx = (i) => X(S.lo + (i + 0.5) * S.d);
  const path = (arr) => { g.beginPath(); for (let i = i0; i <= i1; i++) { const x = bx(i), y = Y(arr[i]); i === i0 ? g.moveTo(x, y) : g.lineTo(x, y); } };
  g.save(); g.beginPath(); g.rect(0, sTop, PW, sBot - sTop); g.clip();
  g.setLineDash([4 * dpr, 3 * dpr]); g.lineWidth = dpr;
  if ($('t-min').checked && S.min) { path(S.min); g.strokeStyle = C.min; g.stroke(); }
  if ($('t-peak').checked && S.peak) { path(S.peak); g.strokeStyle = C.peak; g.stroke(); }
  g.setLineDash([]);
  if (S.avg) {
    path(S.avg); g.lineTo(bx(i1), sBot); g.lineTo(bx(i0), sBot); g.closePath(); g.fillStyle = rgba(C.text, 0.07); g.fill();
    path(S.avg); g.strokeStyle = C.text; g.lineWidth = 1.25 * dpr; g.lineJoin = 'round'; g.stroke();
  }
  g.restore();

  // LO
  const xlo = Math.round(X(S.center)) + 0.5;
  g.strokeStyle = C.lo; g.lineWidth = dpr;
  g.beginPath(); g.moveTo(xlo, sTop); g.lineTo(xlo, sBot); g.stroke();
  g.fillStyle = C.lo; g.textAlign = 'center'; g.fillText('LO', xlo, sTop - 6 * dpr);

  // markers
  S.mk.forEach((f, k) => {
    if (f == null) return;
    const x = Math.round(X(f)) + 0.5, v = levelAt(f);
    if (x < 0 || x > PW || !Number.isFinite(v)) return;
    const y = clamp(Y(v), sTop, sBot);
    g.strokeStyle = rgba(C.mk, 0.5); g.setLineDash([2 * dpr, 2 * dpr]);
    g.beginPath(); g.moveTo(x, sTop); g.lineTo(x, sBot); g.stroke(); g.setLineDash([]);
    g.fillStyle = C.mk; g.beginPath(); g.moveTo(x, y); g.lineTo(x - 5 * dpr, y - 8 * dpr); g.lineTo(x + 5 * dpr, y - 8 * dpr); g.closePath(); g.fill();
    g.fillText(`M${k + 1}`, x, y - 11 * dpr);
  });

  // channel plan lanes
  g.textBaseline = 'middle';
  lanes.forEach((p, li) => {
    const y0 = planTop + dpr + li * laneH;
    g.fillStyle = C.panel; g.fillRect(0, y0, PW, laneH);
    for (const c of S.layers[p]) {
      const x0 = X(c.f - c.w / 2), x1 = X(c.f + c.w / 2);
      if (x1 < 0 || x0 > PW) continue;
      const s = S.cs.get(c.id), hot = s && (s.above || now - s.lastEdge < 400);
      g.fillStyle = rgba(C[p], hot ? 0.9 : focus(c) ? 0.45 : 0.22);
      g.fillRect(x0 + 0.5 * dpr, y0 + 2 * dpr, Math.max(dpr, x1 - x0 - dpr), laneH - 4 * dpr);
      if (focus(c)) { g.strokeStyle = C[p]; g.strokeRect(Math.round(x0) + 0.5, y0 + 1.5 * dpr, Math.round(x1 - x0) - 1, laneH - 3 * dpr); }
      const t = String(c.ch);
      if (x0 >= 0 && x1 <= PW && g.measureText(t).width + 4 * dpr < x1 - x0) { g.fillStyle = hot ? C.bg : C.text; g.fillText(t, (x0 + x1) / 2, y0 + laneH / 2 + 0.5 * dpr); }   // no half-clipped labels
    }
  });

  // waterfall
  g.imageSmoothingEnabled = (S.vHi - S.vLo) / S.d > PW;   // blocky bins once zoomed past one bin per pixel
  g.drawImage(wf, (S.vLo - S.lo) / S.d, 0, (S.vHi - S.vLo) / S.d, WF_ROWS, 0, wfTop, PW, wfH);
  for (const p of LANES) for (const c of S.layers[p]) {
    if (!focus(c) && !$('l-wf').checked) continue;
    g.strokeStyle = rgba(C[p], focus(c) ? 0.95 : 0.16);
    for (const f of [c.f - c.w / 2, c.f + c.w / 2]) { const x = Math.round(X(f)) + 0.5; g.beginPath(); g.moveTo(x, wfTop); g.lineTo(x, H); g.stroke(); }
  }
  g.strokeStyle = rgba(C.lo, 0.6); g.setLineDash([4 * dpr, 4 * dpr]);
  g.beginPath(); g.moveTo(xlo, wfTop); g.lineTo(xlo, H); g.stroke(); g.setLineDash([]);

  // crosshair
  if (S.hover && S.hover.x <= PW) {
    const x = Math.round(S.hover.x) + 0.5;
    g.strokeStyle = 'rgba(255,255,255,0.4)'; g.beginPath(); g.moveTo(x, sTop); g.lineTo(x, H); g.stroke();
    const v = levelAt(F(S.hover.x));
    if (Number.isFinite(v)) { g.fillStyle = C.text; g.beginPath(); g.arc(x, clamp(Y(v), sTop, sBot), 2.5 * dpr, 0, 7); g.fill(); }
  }
  g.restore();

  // right gutter: dB scale, lane names, time scale
  const gx = PW + 6 * dpr;
  g.fillStyle = C.panel; g.fillRect(PW, 0, W - PW, H);
  g.strokeStyle = C.line; g.beginPath(); g.moveTo(PW + 0.5, 0); g.lineTo(PW + 0.5, H); g.stroke();
  g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillStyle = C.muted;
  for (let v = Math.ceil(bot / dbStep) * dbStep; v <= S.ref; v += dbStep) g.fillText(String(v), gx, Y(v));
  g.fillText('dB', gx, 9 * dpr);
  g.fillText('MHz', gx, sBot + 10 * dpr);
  lanes.forEach((p, li) => { g.fillStyle = C[p]; g.fillText(NAME[p], gx, planTop + dpr + li * laneH + laneH / 2); });
  if (S.rowRate > 0) {
    const pxs = S.rowRate * (wfH / WF_ROWS), T = [1, 2, 5, 10, 20, 30, 60, 120].find((t) => t * pxs >= 40 * dpr) || 120;
    g.fillStyle = C.muted;
    for (let t = T; t * pxs < wfH - 6 * dpr; t += T) {
      const y = Math.round(wfTop + t * pxs) + 0.5;
      g.strokeStyle = C['line-2']; g.beginPath(); g.moveTo(PW, y); g.lineTo(PW + 4 * dpr, y); g.stroke();
      g.fillText(`${t} s`, gx, y);
    }
  }
  g.strokeStyle = C.line;
  for (const y of [planTop, wfTop]) { g.beginPath(); g.moveTo(0, Math.round(y) + 0.5); g.lineTo(W, Math.round(y) + 0.5); g.stroke(); }
}

function updateTip() {
  const tip = $('tip'), Gm = S.geo, h = S.hover;
  if (!h || !S.n || !Gm || h.x > Gm.PW) { tip.hidden = true; return; }
  const f = F(h.x), off = f - S.center;
  const lines = [`${f.toFixed(3)} MHz   LO ${off >= 0 ? '+' : '−'}${Math.abs(off).toFixed(3)}`];
  if (h.y < Gm.planTop) {
    const v = levelAt(f), pk = levelAt(f, S.peak);
    lines.push(`${v.toFixed(1)} dB` + ($('t-peak').checked && Number.isFinite(pk) ? `   peak ${pk.toFixed(1)} dB` : ''));
  } else if (h.y >= Gm.wfTop && S.rowRate > 0) {
    lines.push(`${(((h.y - Gm.wfTop) / Gm.wfH) * WF_ROWS / S.rowRate).toFixed(1)} s ago`);
  }
  for (const p of LANES) { const c = channelAt(p, f); if (c) lines.push(`${NAME[p]} ch ${c.ch}, ${c.f} MHz`); }
  tip.textContent = lines.join('\n'); tip.hidden = false;
  const x = h.x / Gm.dpr, y = h.y / Gm.dpr, r = plot.getBoundingClientRect();
  tip.style.left = `${x + 14 + tip.offsetWidth > r.width ? x - 14 - tip.offsetWidth : x + 14}px`;
  tip.style.top = `${y + 14 + tip.offsetHeight > r.height ? y - 14 - tip.offsetHeight : y + 14}px`;
}

function frame() {
  if (S.dirty) { S.dirty = false; draw(); updateTip(); }
  requestAnimationFrame(frame);
}
new ResizeObserver(() => { S.dirty = true; }).observe(plot);

// ---------------------------------------------------------------- plot interaction
const pos = (e) => { const r = plot.getBoundingClientRect(), dpr = window.devicePixelRatio || 1; return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr }; };
plot.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !S.n) return;
  try { plot.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  S.drag = { x0: pos(e).x, vLo: S.vLo, vHi: S.vHi, moved: false };
});
plot.addEventListener('pointermove', (e) => {
  const p = pos(e);
  S.hover = p;
  const lane = laneAt(p.y);
  S.hoverCh = lane && S.geo && p.x <= S.geo.PW ? channelAt(lane, F(p.x))?.id ?? null : null;
  if (S.drag) {
    const dx = p.x - S.drag.x0;
    if (Math.abs(dx) > 4 * (window.devicePixelRatio || 1)) S.drag.moved = true;
    if (S.drag.moved) {
      const df = -(dx / S.geo.PW) * (S.drag.vHi - S.drag.vLo);
      S.vLo = S.drag.vLo + df; S.vHi = S.drag.vHi + df; clampView(); plot.classList.add('dragging'); renderReadouts();
    }
  }
  S.dirty = true;
});
plot.addEventListener('pointerup', (e) => {
  const d = S.drag; S.drag = null; plot.classList.remove('dragging');
  if (!d || d.moved || !S.geo) return;
  const p = pos(e); if (p.x > S.geo.PW) return;
  const lane = laneAt(p.y);
  if (lane) { const c = channelAt(lane, F(p.x)); if (c) select(c.id, true); return; }
  S.mk[e.shiftKey ? 1 : 0] = F(p.x); renderMarkers(); S.dirty = true;
});
plot.addEventListener('pointerleave', () => { S.hover = null; S.hoverCh = null; S.dirty = true; });
plot.addEventListener('dblclick', (e) => {
  if (!S.geo) return;
  const p = pos(e); if (p.x > S.geo.PW) return;
  const lane = laneAt(p.y), c = lane && channelAt(lane, F(p.x));
  tune(c ? c.f : F(p.x));
});
plot.addEventListener('wheel', (e) => {
  if (!S.geo || !S.n) return;
  e.preventDefault();
  const p = pos(e), up = e.deltaY < 0;
  if (p.x > S.geo.PW) {   // over the scale: reference level, Shift: range
    if (p.y < S.geo.planTop) { if (e.shiftKey) S.range = clamp(S.range + (up ? -5 : 5), 10, 150); else S.ref += up ? 5 : -5; syncRange(); }
    return;
  }
  const fc = F(p.x), w = S.vHi - S.vLo, nw = clamp(w * (up ? 0.8 : 1.25), Math.max(8 * S.d, 0.5), S.span);
  S.vLo = fc - ((fc - S.vLo) * nw) / w; S.vHi = S.vLo + nw; clampView(); renderReadouts(); S.dirty = true;
}, { passive: false });

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea, button, .tuner') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if (k === ' ') togglePause();
  else if (k === 'ArrowLeft' || k === 'ArrowRight') tune(curFreq() + (k === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1));
  else if (k === 'z' || k === 'Z') showFull();
  else if (k === 'p' || k === 'P') peakSearch();
  else if (k === 'Escape') { S.mk = [null, null]; renderMarkers(); S.dirty = true; }
  else return;
  e.preventDefault();
});

function showFull() { S.vLo = S.lo; S.vHi = S.lo + S.span; renderReadouts(); S.dirty = true; }
function peakSearch() {
  if (!S.avg) return;
  let bi = -1, bv = -Infinity;
  for (let i = Math.max(0, Math.ceil((S.vLo - S.lo) / S.d)); i < Math.min(S.n, Math.floor((S.vHi - S.lo) / S.d)); i++) if (S.avg[i] > bv) { bv = S.avg[i]; bi = i; }
  if (bi >= 0) { S.mk[0] = S.lo + (bi + 0.5) * S.d; renderMarkers(); S.dirty = true; }
}
function togglePause() {
  S.paused = !S.paused;
  $('b-run').setAttribute('aria-pressed', S.paused); $('b-run').textContent = S.paused ? 'Resume' : 'Pause';
}
function select(id, scroll) {
  S.sel = S.sel === id ? null : id;
  for (const [rid, r] of S.rowEls) r.tr.classList.toggle('sel', rid === S.sel);
  if (scroll && S.sel) S.rowEls.get(S.sel)?.tr.scrollIntoView({ block: 'nearest' });
  S.dirty = true;
}

// ---------------------------------------------------------------- side panels (DOM)
function renderMarkers() {
  const [a, b] = S.mk, lv = (f) => (f == null ? NaN : levelAt(f)), fmt = (v, dp) => (Number.isFinite(v) ? v.toFixed(dp) : '–');
  $('m1-f').textContent = a == null ? '–' : a.toFixed(3); $('m1-l').textContent = fmt(lv(a), 1);
  $('m2-f').textContent = b == null ? '–' : b.toFixed(3); $('m2-l').textContent = fmt(lv(b), 1);
  const both = a != null && b != null;
  $('md-f').textContent = both ? `${b - a >= 0 ? '+' : ''}${(b - a).toFixed(3)}` : '–';
  const dl = both ? lv(b) - lv(a) : NaN;
  $('md-l').textContent = Number.isFinite(dl) ? `${dl >= 0 ? '+' : ''}${dl.toFixed(1)}` : '–';
}

function buildTable() {
  const tb = $('act-body'); tb.replaceChildren(); S.rowEls.clear();
  for (const p of ORDER) {
    if (!S.layers[p].length) continue;
    const gr = document.createElement('tr'), gd = document.createElement('td'), key = document.createElement('i');
    gr.className = 'grp'; gd.colSpan = 8; key.className = `key k-${p}`; gd.append(key, NAME[p]); gr.append(gd); tb.append(gr);
    for (const c of S.layers[p]) {
      const tr = document.createElement('tr'); tr.className = 'ch'; tr.tabIndex = 0;
      tr.setAttribute('aria-label', `${NAME[p]} channel ${c.ch}, ${c.f} MHz`);
      const cells = [0, 1, 2, 3, 4, 5, 6].map(() => tr.appendChild(document.createElement('td')));
      cells[0].textContent = c.ch; cells[1].textContent = c.f; cells[5].className = 'b';
      const sp = tr.appendChild(document.createElement('td')), cvs = sp.appendChild(document.createElement('canvas'));
      sp.className = 'spark';
      tr.addEventListener('click', () => select(c.id, false));
      tr.addEventListener('dblclick', () => tune(c.f));
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); tune(c.f); } });
      tr.addEventListener('mouseenter', () => { S.hoverCh = c.id; S.dirty = true; });
      tr.addEventListener('mouseleave', () => { S.hoverCh = null; S.dirty = true; });
      tb.append(tr); S.rowEls.set(c.id, { tr, cells, cvs, c });
    }
  }
  updateTable(true);
}

function updateTable(sparks) {
  const el = clamp((performance.now() - S.t0) / 1000, 1, 5);
  for (const [id, r] of S.rowEls) {
    const s = S.cs.get(id), ok = s && Number.isFinite(s.level), [, , lvl, fl, snr, b, busy] = r.cells;
    r.tr.classList.toggle('out', !ok); r.tr.classList.toggle('sel', id === S.sel);
    r.tr.title = ok ? '' : 'Outside the received span';
    if (!ok) { for (const td of [lvl, fl, snr, b, busy]) td.textContent = '–'; r.tr.classList.remove('hot'); }
    else {
      const bps = s.edges.length / el;
      lvl.textContent = s.level.toFixed(1); fl.textContent = s.floor.toFixed(1); snr.textContent = (s.level - s.floor).toFixed(1);
      b.textContent = bps.toFixed(1); busy.textContent = `${Math.round((100 * s.hit.length) / Math.max(1, s.all.length))} %`;
      r.tr.classList.toggle('hot', bps > 0);
    }
    if (sparks) spark(r.cvs, s && s.hist, r.c.proto);
  }
}
function spark(c, hist, p) {
  const dpr = window.devicePixelRatio || 1, w = Math.round(64 * dpr), h = Math.round(14 * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const x = c.getContext('2d'); x.clearRect(0, 0, w, h);
  x.fillStyle = 'rgba(255,255,255,0.06)'; x.fillRect(0, h - dpr, w, dpr);
  if (!hist) return;
  x.fillStyle = C[p];
  const bw = w / hist.length, top = Math.log2(21);   // log scale, 20 bursts/s fills the cell
  hist.forEach((v, i) => { if (v > 0) { const bh = Math.max(dpr, (Math.min(1, Math.log2(1 + v) / top)) * h); x.fillRect(i * bw, h - bh, Math.max(1, bw - 0.5), bh); } });
}

function renderReadouts() {
  const cfg = S.state && S.state.cfg, d = S.last;
  $('r-span').textContent = S.n ? `${S.span} MHz` : '–';
  $('r-rbw').textContent = S.n ? `${(S.d * 1000).toFixed(1)} kHz` : '–';
  $('r-rate').textContent = d ? `${d.fs / 1e6} MS/s` : '–';
  $('r-fft').textContent = S.n || '–';
  $('r-gain').textContent = cfg ? (cfg.gain === null ? `AGC${d ? ` ${d.gain}` : ''}` : `idx ${cfg.gain}`) : '–';
  $('r-det').textContent = cfg ? (cfg.detector ? 'Peak' : 'Avg') : '–';
  $('b-zoom').textContent = !S.n || fullView() ? 'View: full' : `View: ${(S.vHi - S.vLo).toFixed(1)} MHz`;
}

function renderStats() {
  const s = S.status.stats || {}, d = S.last || {}, dev = S.state && S.state.dev;
  const items = [
    ['Device', dev && dev.info ? dev.info.split(' ')[0] : '–'], ['Frames', d.fps != null ? `${d.fps} /s` : '–'],
    ['Merged', d.merged ?? '–'], ['FFT', s.ffts_per_s != null ? `${s.ffts_per_s} /s` : '–'],
    ['Coverage', s.coverage != null ? `${s.coverage} %` : '–'], ['CPU', s.load0 != null ? `${s.load0} %` : '–'],
    ['Lost', d.drops ?? '–'], ['Screen', `${S.fps} /s`],
  ];
  $('stats').replaceChildren(...items.map(([k, v]) => {
    const div = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k; dd.textContent = v; div.append(dt, dd); return div;
  }));
}

setInterval(() => { updateTable(false); renderMarkers(); }, 250);
setInterval(() => {
  S.fps = S.frames; S.frames = 0;
  S.rowRate = S.rowRate ? 0.7 * S.rowRate + 0.3 * S.rows : S.rows; S.rows = 0;
  if (!S.paused) for (const s of S.cs.values()) { s.hist.push(s.sec); s.hist.shift(); s.sec = 0; }
  updateTable(true); renderStats(); renderReadouts();
}, 1000);

// ---------------------------------------------------------------- tuner
const tunerEl = $('tuner');
const curFreq = () => S.tuneTo ?? (S.state && S.state.cfg ? S.state.cfg.freq : S.center || 2440);
for (const step of [1000, 100, 10, 1]) {
  const s = tunerEl.appendChild(document.createElement('span'));
  s.tabIndex = 0; s.setAttribute('role', 'spinbutton'); s.setAttribute('aria-label', `Center frequency, ${step} MHz digit`);
  s.title = 'Wheel, arrow keys or click upper / lower half';
  s.addEventListener('wheel', (e) => { e.preventDefault(); tune(curFreq() + (e.deltaY < 0 ? step : -step)); }, { passive: false });
  s.addEventListener('click', (e) => { const r = s.getBoundingClientRect(); tune(curFreq() + (e.clientY < r.top + r.height / 2 ? step : -step)); });
  s.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); tune(curFreq() + (e.key === 'ArrowUp' ? step : -step)); }
    else if (e.key === 'ArrowLeft') s.previousElementSibling?.focus();
    else if (e.key === 'ArrowRight') s.nextElementSibling?.focus();
  });
}
function renderTuner() {
  const f = curFreq(), t = String(f).padStart(4, ' ');
  [...tunerEl.children].forEach((s, i) => { s.textContent = t[i]; s.setAttribute('aria-valuenow', f); });
}
function tune(f) {
  const [a, b] = S.state ? S.state.range : [1950, 2850];
  f = clamp(Math.round(f), a, b);
  S.tuneTo = f; renderTuner();
  if (document.activeElement !== $('i-freq')) $('i-freq').value = f;
  send({ freq: f });
}

// ---------------------------------------------------------------- server
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 6000);
}
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
let pending = {}, pendingTimer = 0;
function send(part) {
  Object.assign(pending, part);
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(async () => {
    const body = pending; pending = {};
    try { applyState(await post('/api/config', body)); }
    catch (e) { toast(`Not applied: ${e.message}`); S.tuneTo = null; loadState(); }
  }, 150);
}
async function loadState() {
  try { applyState(await (await fetch('/api/state')).json()); } catch { /* the status stream reports it */ }
}

function applyState(st) {
  S.state = st;
  const { cfg, dev, range } = st;
  if (S.tuneTo === cfg.freq) S.tuneTo = null;
  const fi = $('i-freq'); fi.min = range[0]; fi.max = range[1];
  if (document.activeElement !== fi) fi.value = curFreq();
  renderTuner();
  $(cfg.detector ? 'd-peak' : 'd-mean').checked = true;
  if (dev && dev.specinfo) {
    const sel = $('i-prof'), P = dev.specinfo.profiles;
    if (sel.options.length !== P.length) {
      sel.replaceChildren(...P.map((p, i) => new Option(
        `${p[0] / 1e6} MS/s, ${p[2]} bins${(p[5] ?? dev.specinfo.continuous) ? '' : ', gaps'}`, i)));
    }
    sel.value = cfg.profile;
  }
  const lim = dev && dev.limits;
  if (lim) {
    const gn = $('i-gain'), bw = $('i-bw');
    if (lim.gain) [gn.min, gn.max, gn.step] = lim.gain;
    $('i-agc').checked = cfg.gain === null; gn.disabled = cfg.gain === null;
    if (cfg.gain !== null) gn.value = cfg.gain;
    $('o-gain').textContent = cfg.gain === null ? 'auto' : String(cfg.gain);
    if (lim.bandwidth) [bw.min, bw.max, bw.step] = lim.bandwidth;
    $('i-bw-wide').disabled = !lim.bandwidth;
    $('i-bw-wide').checked = !cfg.bandwidth; bw.disabled = !cfg.bandwidth || !lim.bandwidth;
    if (cfg.bandwidth) bw.value = cfg.bandwidth;
    $('o-bw').textContent = cfg.bandwidth ? `${cfg.bandwidth}` : 'max';
    const rs = $('i-iqrate');
    if (!rs.options.length && lim.rates) {
      const codes = Object.entries(st.rate_codes).filter(([, hz]) => lim.rates.includes(hz)).sort((x, y) => y[1] - x[1]);
      rs.replaceChildren(...codes.map(([code, hz]) => new Option(`${hz / 1e6} MS/s`, code)));
    }
  }
  renderReadouts();
  if (st.status) onStatus(st.status);
}

function setState(kind, text, detail = '') {
  const el = $('state'); el.className = `state ${kind}`; $('state-text').textContent = text; el.title = detail;
}
function onStatus(s) {
  S.status = s;
  const fresh = s.error && s.error !== S.lastErr; S.lastErr = s.error;   // status repeats with every stats record
  if (s.state === 'streaming') {
    const id = S.state && S.state.dev && S.state.dev.info ? S.state.dev.info.split(' ')[0] : null;
    setState(s.error ? '' : 'ok', s.error ? 'Receiver fault' : 'Streaming', s.error || (id ? `Spectra from ${id}` : ''));
    if (fresh) toast(s.error);
    if (!id) loadState();
  } else if (s.state === 'error') {
    setState('bad', 'No receiver', s.error || '');
    if (fresh) toast(`${s.error}. Retrying every 2 s.`);
  } else setState('', 'Connecting');
}

const es = new EventSource('/events');
es.addEventListener('spec', (e) => onSpec(JSON.parse(e.data)));
es.addEventListener('status', (e) => onStatus(JSON.parse(e.data)));
es.onerror = () => setState('bad', 'Bridge offline', 'Start it with ./start.sh --raw. Retrying.');

// ---------------------------------------------------------------- controls
$('f-side').addEventListener('submit', (e) => e.preventDefault());   // Enter in a field must not reload
$('i-freq').addEventListener('change', (e) => tune(+e.target.value));
$('i-prof').addEventListener('change', (e) => send({ profile: +e.target.value }));
document.querySelectorAll('input[name=det]').forEach((r) => r.addEventListener('change', () => send({ detector: +r.value })));
$('i-agc').addEventListener('change', (e) => { $('i-gain').disabled = e.target.checked; send({ gain: e.target.checked ? null : +$('i-gain').value }); });
$('i-gain').addEventListener('input', (e) => { $('o-gain').textContent = e.target.value; });
$('i-gain').addEventListener('change', (e) => send({ gain: +e.target.value }));
$('i-bw-wide').addEventListener('change', (e) => { $('i-bw').disabled = e.target.checked; send({ bandwidth: e.target.checked ? 0 : +$('i-bw').value }); });
$('i-bw').addEventListener('input', (e) => { $('o-bw').textContent = e.target.value; });
$('i-bw').addEventListener('change', (e) => send({ bandwidth: +e.target.value }));

function autoRange() {
  if (!S.cur) return;
  const s = Float32Array.from(S.cur).sort();
  const hi = Math.ceil((s[s.length - 1] + 10) / 5) * 5, lo = Math.floor((s[Math.floor(s.length * 0.05)] - 5) / 5) * 5;
  S.ref = hi; S.range = clamp(hi - lo, 10, 150); syncRange();
}
function syncRange() { $('i-ref').value = S.ref; $('i-range').value = S.range; S.dirty = true; }
$('b-auto').addEventListener('click', autoRange);
$('i-ref').addEventListener('change', (e) => { S.ref = +e.target.value; S.dirty = true; });
$('i-range').addEventListener('change', (e) => { S.range = clamp(+e.target.value, 10, 150); syncRange(); });
$('i-avg').addEventListener('change', (e) => { S.avgN = +e.target.value; S.avg = null; });
$('b-holds').addEventListener('click', () => { S.peak = S.min = null; S.dirty = true; });
$('i-pal').addEventListener('change', (e) => { S.lut = buildLut(e.target.value); });
for (const id of ['t-peak', 't-min', 'l-wf', 'i-split']) $(id).addEventListener('input', () => { S.dirty = true; });
for (const id of ['l-zb', 'l-wifi', 'l-ble', 'l-wifi-plan', 'l-ble-plan']) $(id).addEventListener('change', refreshLayers);
$('i-thr').addEventListener('change', (e) => { S.thr = clamp(+e.target.value, 3, 40); e.target.value = S.thr; });
$('b-run').addEventListener('click', togglePause);
$('b-zoom').addEventListener('click', showFull);
$('b-peak').addEventListener('click', peakSearch);
$('b-mclear').addEventListener('click', () => { S.mk = [null, null]; renderMarkers(); S.dirty = true; });

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('b-snap').addEventListener('click', () => cv.toBlob((b) => download(b, `rf_${S.center}MHz_${stamp()}.png`)));

// ---------------------------------------------------------------- I/Q
async function capture() {
  if (S.iqBusy) return;
  S.iqBusy = true; $('b-iq').disabled = true;
  try {
    const r = await post('/api/iq', { samples: +$('i-iqn').value, rate: +$('i-iqrate').value || 0 });
    const raw = Int8Array.from(atob(r.iq), (c) => (c.charCodeAt(0) << 24) >> 24);
    const iq = new Int8Array(raw.length);   // the wire carries (I, -Q): flip Q back
    for (let k = 0; k < raw.length; k += 2) { iq[k] = raw[k]; iq[k + 1] = clamp(-raw[k + 1], -128, 127); }
    S.iq = { ...r, data: iq };
    $('iq').hidden = false; $('b-iqsave').disabled = false;
    requestAnimationFrame(drawIq);   // after the panel has its size
  } catch (e) { toast(`Capture failed: ${e.message}`); }
  finally { S.iqBusy = false; $('b-iq').disabled = false; }
}
$('b-iq').addEventListener('click', capture);
let iqTimer = 0;
$('i-iqauto').addEventListener('change', (e) => { clearInterval(iqTimer); if (e.target.checked) { capture(); iqTimer = setInterval(capture, 2000); } });
$('b-iqsave').addEventListener('click', () => { const q = S.iq; if (q) download(new Blob([q.data]), `iq_${q.freq}MHz_${q.fs / 1e6}Msps_${stamp()}.cs8`); });
$('b-iqclose').addEventListener('click', () => { $('iq').hidden = true; $('i-iqauto').checked = false; clearInterval(iqTimer); });

function fitCanvas(c) {
  const dpr = window.devicePixelRatio || 1, r = c.getBoundingClientRect();
  c.width = Math.max(1, Math.round(r.width * dpr)); c.height = Math.max(1, Math.round(r.height * dpr));
  return dpr;
}
function drawIq() {
  if (!S.iq) return;
  const { data, samples, fs, us, freq } = S.iq;
  $('iq-meta').textContent = `${freq} MHz, ${fs / 1e6} MS/s, ${samples} samples, ${us} µs`;
  const ct = $('c-time'), dpr = fitCanvas(ct), W = ct.width, H = ct.height, t = ct.getContext('2d');
  t.fillStyle = C.bg; t.fillRect(0, 0, W, H);
  const lane = (H - 26 * dpr) / 2;   // I upper lane, Q lower lane: overlaid, one hides the other
  for (const [off, col, name] of [[0, C.text, 'I'], [1, C.wifi, 'Q']]) {
    const mid = 18 * dpr + lane * (off + 0.5), yv = (v) => mid - (v / 128) * (lane / 2 - 2 * dpr);
    t.strokeStyle = 'rgba(255,255,255,0.08)'; t.beginPath(); t.moveTo(0, Math.round(mid) + 0.5); t.lineTo(W, Math.round(mid) + 0.5); t.stroke();
    t.fillStyle = col;
    for (let x = 0; x < W; x++) {   // min/max envelope per pixel column
      const a = Math.floor((x / W) * samples), b = Math.max(a + 1, Math.floor(((x + 1) / W) * samples));
      let mn = 127, mx = -128;
      for (let k = a; k < b && k < samples; k++) { const v = data[2 * k + off]; if (v < mn) mn = v; if (v > mx) mx = v; }
      t.fillRect(x, yv(mx), 1, Math.max(1, yv(mn) - yv(mx)));
    }
    t.font = `${11 * dpr}px ${MONO}`; t.textBaseline = 'top'; t.fillText(name, 6 * dpr + off * 14 * dpr, 4 * dpr);
  }
  t.fillStyle = C.muted; t.textAlign = 'right'; t.fillText(`${((samples / fs) * 1e6).toFixed(1)} µs`, W - 6 * dpr, 4 * dpr); t.textAlign = 'left';

  const cc = $('c-const'); fitCanvas(cc);
  const x = cc.getContext('2d'), w = cc.width, h = cc.height, r = Math.min(w, h) / 2 - 6;
  x.fillStyle = C.bg; x.fillRect(0, 0, w, h);
  x.strokeStyle = 'rgba(255,255,255,0.12)';
  x.beginPath(); x.arc(w / 2, h / 2, r, 0, 2 * Math.PI); x.moveTo(w / 2 - r, h / 2); x.lineTo(w / 2 + r, h / 2); x.moveTo(w / 2, h / 2 - r); x.lineTo(w / 2, h / 2 + r); x.stroke();
  x.fillStyle = rgba(C.wifi, 0.35);
  for (let k = 0; k < samples; k++) x.fillRect(w / 2 + (data[2 * k] / 128) * r, h / 2 - (data[2 * k + 1] / 128) * r, 1.5, 1.5);

  let p = 0, si = 0, sq = 0, clip = 0, mi = 0, mq = 0;
  for (let k = 0; k < samples; k++) {
    const i = data[2 * k], q = data[2 * k + 1];
    mi += i; mq += q; p += i * i + q * q; si = Math.max(si, Math.abs(i)); sq = Math.max(sq, Math.abs(q));
    if (i >= 127 || i <= -128 || q >= 127 || q <= -127) clip++;
  }
  const rms = Math.sqrt(p / samples);
  const rows = [['RMS', `${(20 * Math.log10(rms / 127 || 1e-9)).toFixed(1)} dBFS`], ['Peak I / Q', `${si} / ${sq}`],
    ['DC I / Q', `${(mi / samples).toFixed(1)} / ${(mq / samples).toFixed(1)}`], ['Clipped', `${((clip / samples) * 100).toFixed(2)} %`],
    ['Samples', samples], ['Duration', `${us} µs`]];
  $('iq-stats').replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; return [dt, dd];
  }));
}
new ResizeObserver(() => { if (!$('iq').hidden) drawIq(); }).observe($('iq'));

// ---------------------------------------------------------------- start
refreshLayers(); renderTuner(); renderMarkers(); renderStats();
requestAnimationFrame(frame);
loadState();
