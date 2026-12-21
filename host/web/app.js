// zigsniff RF view: renders esp-sdr spectra (via host/sdrweb.py SSE) as spectrum + waterfall,
// Zigbee channel energy and raw I/Q bursts. No dependencies.
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const ZB = Array.from({ length: 16 }, (_, i) => ({ ch: 11 + i, f: 2405 + 5 * i, w: 2 }));
const WIFI = Array.from({ length: 13 }, (_, i) => ({ ch: i + 1, f: 2412 + 5 * i, w: 20 }));
const BLE = [{ ch: 37, f: 2402, w: 2 }, { ch: 38, f: 2426, w: 2 }, { ch: 39, f: 2480, w: 2 }];
const WF_ROWS = 600;
const HIT_DB = 10; // channel peak this far above its own noise baseline counts as a burst

const S = {
  state: null, n: 0, center: 2440, span: 80, cur: null, avg: null, peak: null,
  paused: false, needAuto: null, dbMin: 0, dbMax: 120, alpha: 0, lut: null, dirty: true, hover: null,
  zb: ZB.map(() => ({ val: -Infinity, base: null, hits: [] })), iq: null, iqBusy: false,
  uiFrames: 0, uiFps: 0, last: null, status: {},
};

// ---------------------------------------------------------------- palettes
const PALETTES = {
  aurora: ['#03050c', '#0b1440', '#1d3a8a', '#0e7490', '#14b8a6', '#a3e635', '#fde047', '#ffffff'],
  inferno: ['#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4'],
  gray: ['#000000', '#ffffff'],
};
function buildLut(name) {
  const stops = PALETTES[name].map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (stops.length - 1), k = Math.min(Math.floor(t), stops.length - 2), u = t - k;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = stops[k][c] + (stops[k + 1][c] - stops[k][c]) * u;
  }
  return lut;
}
S.lut = buildLut('aurora');

// ---------------------------------------------------------------- canvases
const cSpec = $('c-spec'), cWf = $('c-wf'), cOv = $('c-ov'), plot = $('plot');
const xSpec = cSpec.getContext('2d'), xOv = cOv.getContext('2d');
const xWf = cWf.getContext('2d', { willReadFrequently: false });
function fit(c) {
  const dpr = window.devicePixelRatio || 1, r = c.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  return dpr;
}
new ResizeObserver(() => { fit(cSpec); fit(cOv); S.dirty = true; }).observe(plot);

const lo = () => S.center - S.span / 2;
const xOf = (f, W) => ((f - lo()) / S.span) * W;
const fOf = (x, W) => lo() + (x / W) * S.span;

function resetSpectrum(n) {
  S.n = n; S.avg = null; S.peak = null;
  cWf.width = n; cWf.height = WF_ROWS;
  xWf.fillStyle = '#03050c'; xWf.fillRect(0, 0, n, WF_ROWS);
  S.zb.forEach((z) => { z.base = null; z.hits = []; });
}

// ---------------------------------------------------------------- data in
function onSpec(d) {
  const raw = Uint8Array.from(atob(d.bins), (c) => c.charCodeAt(0));
  const db = Float32Array.from(raw, (c) => c / 2); // codes are 20·log10(|X|²) → dB = code/2
  const span = d.fs / 1e6;
  if (raw.length !== S.n || d.center !== S.center || span !== S.span) {
    S.center = d.center; S.span = span; resetSpectrum(raw.length); updateReadout(); S.needAuto = S.needAuto ?? true;
  }
  S.last = d; S.uiFrames++;
  if (S.paused) return;
  S.cur = db;
  if (S.needAuto) { S.needAuto = false; autoRange(); }
  if (!S.avg || S.alpha === 0) S.avg = db.slice();
  else for (let i = 0; i < db.length; i++) S.avg[i] = S.alpha * S.avg[i] + (1 - S.alpha) * db[i];
  if (!S.peak) S.peak = db.slice();
  else for (let i = 0; i < db.length; i++) if (db[i] > S.peak[i]) S.peak[i] = db[i];
  pushWaterfall(db);
  updateZigbee(db);
  S.dirty = true;
}

function pushWaterfall(db) {
  const n = db.length;
  xWf.drawImage(cWf, 0, 0, n, WF_ROWS - 1, 0, 1, n, WF_ROWS - 1);
  const row = xWf.createImageData(n, 1), range = S.dbMax - S.dbMin || 1;
  for (let i = 0; i < n; i++) {
    const k = Math.round(clamp((db[i] - S.dbMin) / range, 0, 1) * 255) * 3;
    row.data.set([S.lut[k], S.lut[k + 1], S.lut[k + 2], 255], i * 4);
  }
  xWf.putImageData(row, 0, 0);
}

function updateZigbee(db) {
  const now = performance.now(), n = db.length;
  ZB.forEach((c, j) => {
    const z = S.zb[j];
    const i0 = Math.ceil(((c.f - 1 - lo()) / S.span) * n), i1 = Math.floor(((c.f + 1 - lo()) / S.span) * n);
    if (i1 < 0 || i0 >= n) { z.val = -Infinity; return; }
    let m = -Infinity;
    for (let i = Math.max(0, i0); i <= Math.min(n - 1, i1); i++) m = Math.max(m, db[i]);
    z.val = m;
    // Per-channel noise baseline: follows dips at once, rises slowly — robust against filter roll-off.
    z.base = z.base === null || m < z.base ? m : z.base + 0.01 * (m - z.base);
    if (m > z.base + HIT_DB) z.hits.push(now);
    while (z.hits.length && now - z.hits[0] > 5000) z.hits.shift();
  });
}

// ---------------------------------------------------------------- render
function drawBands(ctx, W, H, dpr, labels) {
  const groups = [[$('ov-wifi').checked, WIFI, '249,168,212'], [$('ov-zb').checked, ZB, '94,234,212'], [$('ov-ble').checked, BLE, '252,211,77']];
  ctx.font = `${10 * dpr}px ui-monospace, monospace`;
  ctx.textAlign = 'center';
  for (const [on, list, rgb] of groups) {
    if (!on) continue;
    for (const b of list) {
      const x0 = xOf(b.f - b.w / 2, W), x1 = xOf(b.f + b.w / 2, W);
      if (x1 < 0 || x0 > W) continue;
      const wide = b.w > 5;
      if (wide && ![1, 6, 11].includes(b.ch)) continue; // Wi-Fi: only the non-overlapping channels
      ctx.fillStyle = `rgba(${rgb},${wide ? 0.04 : 0.09})`;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), H);
      if (wide) {
        ctx.strokeStyle = `rgba(${rgb},0.35)`; ctx.setLineDash([4 * dpr, 4 * dpr]);
        ctx.strokeRect(x0, 0.5, x1 - x0, H - 1); ctx.setLineDash([]);
      }
      if (labels) {
        ctx.fillStyle = `rgba(${rgb},0.9)`;
        ctx.fillText(wide ? `Wi-Fi ${b.ch}` : b.ch > 36 ? `BLE ${b.ch}` : String(b.ch), (x0 + x1) / 2, (wide ? 26 : 12) * dpr);
      }
    }
  }
}

function niceStep(span) { return span > 60 ? 10 : span > 30 ? 5 : span > 12 ? 2 : 1; }

function drawSpectrum() {
  const dpr = fit(cSpec), W = cSpec.width, H = cSpec.height, ctx = xSpec;
  ctx.clearRect(0, 0, W, H);
  const range = S.dbMax - S.dbMin || 1, y = (v) => H - ((v - S.dbMin) / range) * H;
  // grid
  ctx.font = `${10 * dpr}px ui-monospace, monospace`; ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255,255,255,0.06)'; ctx.fillStyle = 'rgba(147,160,196,0.8)'; ctx.textAlign = 'left';
  for (let v = Math.ceil(S.dbMin / 10) * 10 + 10; v <= S.dbMax; v += 10) { // skip floor: clashes with freq labels
    const yy = Math.round(y(v)) + 0.5; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(W, yy); ctx.stroke();
    ctx.fillText(`${v}`, 4 * dpr, yy - 3 * dpr);
  }
  const step = niceStep(S.span);
  ctx.textAlign = 'center';
  for (let f = Math.ceil(lo() / step) * step; f <= lo() + S.span; f += step) {
    const xx = Math.round(xOf(f, W)) + 0.5; ctx.beginPath(); ctx.moveTo(xx, 0); ctx.lineTo(xx, H); ctx.stroke();
    ctx.fillText(`${f}`, xx, H - 4 * dpr);
  }
  drawBands(ctx, W, H, dpr, true);
  const tr = S.alpha ? S.avg : S.cur;
  if (!tr) return;
  const n = tr.length, px = (i) => (i / (n - 1)) * W;
  // filled trace
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, 'rgba(167,139,250,0.45)'); g.addColorStop(1, 'rgba(94,234,212,0.02)');
  ctx.beginPath(); ctx.moveTo(0, H);
  for (let i = 0; i < n; i++) ctx.lineTo(px(i), y(tr[i]));
  ctx.lineTo(W, H); ctx.closePath(); ctx.fillStyle = g; ctx.fill();
  ctx.beginPath();
  for (let i = 0; i < n; i++) i ? ctx.lineTo(px(i), y(tr[i])) : ctx.moveTo(0, y(tr[0]));
  ctx.strokeStyle = '#5eead4'; ctx.lineWidth = 1.4 * dpr; ctx.shadowColor = 'rgba(94,234,212,0.6)'; ctx.shadowBlur = 8 * dpr;
  ctx.stroke(); ctx.shadowBlur = 0;
  if ($('ov-peak').checked && S.peak) {
    ctx.beginPath();
    for (let i = 0; i < n; i++) i ? ctx.lineTo(px(i), y(S.peak[i])) : ctx.moveTo(0, y(S.peak[0]));
    ctx.strokeStyle = 'rgba(244,114,182,0.7)'; ctx.lineWidth = 1 * dpr; ctx.setLineDash([3 * dpr, 3 * dpr]); ctx.stroke(); ctx.setLineDash([]);
  }
}

function drawOverlay() {
  const dpr = fit(cOv), W = cOv.width, H = cOv.height, ctx = xOv;
  ctx.clearRect(0, 0, W, H);
  const top = cSpec.getBoundingClientRect().height * dpr; // waterfall region only; spectrum draws its own
  ctx.save(); ctx.translate(0, top); drawBands(ctx, W, H - top, dpr, false); ctx.restore();
  const tip = $('tip');
  if (!S.hover || !S.n) { tip.hidden = true; return; }
  const x = S.hover.x * dpr;
  ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, H); ctx.stroke();
  const f = fOf(x, W), tr = S.alpha ? S.avg : S.cur;
  const i = clamp(Math.round(((f - lo()) / S.span) * (S.n - 1)), 0, S.n - 1);
  const zb = ZB.find((c) => Math.abs(f - c.f) <= 1), wifi = WIFI.filter((c) => Math.abs(f - c.f) <= 10).map((c) => c.ch);
  tip.textContent = `${f.toFixed(2)} MHz` + (tr ? ` · ${tr[i].toFixed(1)} dB` : '') +
    (zb ? ` · Zigbee ${zb.ch}` : '') + (wifi.length ? ` · Wi-Fi ${wifi.join('/')}` : '');
  tip.style.left = `${S.hover.x}px`; tip.style.top = `${S.hover.y}px`; tip.hidden = false;
}

function drawZbMeter() {
  const now = performance.now(), range = S.dbMax - S.dbMin || 1;
  ZB.forEach((c, j) => {
    const z = S.zb[j], li = meterCells[j];
    const visible = isFinite(z.val);
    li.classList.toggle('off', !visible);
    li.classList.toggle('hot', z.hits.length > 0 && now - z.hits[z.hits.length - 1] < 1000);
    li.querySelector('.bar').style.height = visible ? `${clamp((z.val - S.dbMin) / range, 0, 1) * 100}%` : '0';
    li.querySelector('span').textContent = visible ? `${(z.hits.length / 5).toFixed(1)}/s` : '—';
  });
}

function frame() {
  if (S.dirty) { drawSpectrum(); drawOverlay(); drawZbMeter(); S.dirty = false; }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
setInterval(() => { S.uiFps = S.uiFrames; S.uiFrames = 0; renderStats(); }, 1000);

// ---------------------------------------------------------------- Zigbee meter DOM
const meterCells = ZB.map((c) => {
  const li = document.createElement('li');
  li.innerHTML = `<div class="bar"></div><b>${c.ch}</b><span>—</span>`;
  li.title = `Zigbee channel ${c.ch} · ${c.f} MHz`;
  $('zb-meter').append(li);
  return li;
});

// ---------------------------------------------------------------- server I/O
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 5000);
}
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

let pending = {}, pendingTimer = 0;
function sendConfig(part) {
  Object.assign(pending, part);
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(async () => {
    const body = pending; pending = {};
    setPill('warn', 'applying…');
    try { applyState(await post('/api/config', body)); } catch (e) { toast(e.message); loadState(); }
  }, 220);
}

async function loadState() {
  try { applyState(await (await fetch('/api/state')).json()); } catch (e) { /* SSE status will report */ }
}

function applyState(st) {
  S.state = st;
  const { cfg, dev, range } = st;
  for (const el of [$('i-freq'), $('i-freq-r')]) { el.min = range[0]; el.max = range[1]; }
  if (document.activeElement !== $('i-freq')) $('i-freq').value = cfg.freq;
  $('i-freq-r').value = cfg.freq;
  $(cfg.detector ? 'd-peak' : 'd-mean').checked = true;
  if (dev && dev.specinfo) {
    const sel = $('i-prof');
    if (sel.options.length !== dev.specinfo.profiles.length) {
      sel.replaceChildren(...dev.specinfo.profiles.map((p, i) =>
        new Option(`${p[0] / 1e6} MS/s · ${p[2]} bins${(p[5] ?? dev.specinfo.continuous) ? ' · continuous' : ' · snapshot'}`, i)));
    }
    sel.value = cfg.profile;
  }
  const lim = dev && dev.limits;
  if (lim) {
    const g = $('i-gain');
    if (lim.gain) { [g.min, g.max, g.step] = lim.gain; }
    $('i-agc').checked = cfg.gain === null; g.disabled = cfg.gain === null;
    if (cfg.gain !== null) g.value = cfg.gain;
    $('o-gain').textContent = cfg.gain === null ? 'hardware AGC' : `PHY gain index ${cfg.gain} (not dB)`;
    const b = $('i-bw');
    if (lim.bandwidth) { [b.min, b.max, b.step] = lim.bandwidth; $('i-bw-wide').disabled = false; }
    else $('i-bw-wide').disabled = true;
    $('i-bw-wide').checked = !cfg.bandwidth; b.disabled = !cfg.bandwidth || !lim.bandwidth;
    if (cfg.bandwidth) b.value = cfg.bandwidth;
    $('o-bw').textContent = cfg.bandwidth ? `≈ ${cfg.bandwidth} MHz` : 'widest';
    const rs = $('i-iqrate');
    if (!rs.options.length && lim.rates) {
      const codes = Object.entries(st.rate_codes).filter(([, hz]) => lim.rates.includes(hz)).sort((a, b) => b[1] - a[1]);
      rs.replaceChildren(...codes.map(([code, hz]) => new Option(`${hz / 1e6} MS/s`, code)));
    }
  }
  if (st.status) onStatus(st.status);
}

function setPill(kind, text) {
  $('pill').className = `pill ${kind}`; $('pill-text').textContent = text;
}
function onStatus(s) {
  S.status = s;
  if (s.state === 'streaming') {
    const id = S.state && S.state.dev && S.state.dev.info ? S.state.dev.info.split(' ')[0] : 'esp-sdr';
    setPill(s.error ? 'warn' : 'ok', s.error ? s.error : `streaming · ${id}`);
    if (!S.state || !S.state.dev || !S.state.dev.info) loadState();
  } else if (s.state === 'error') setPill('err', s.error || 'error');
  else setPill('warn', 'connecting…');
  renderStats();
}

function renderStats() {
  const s = S.status.stats || {}, d = S.last || {};
  const items = [
    ['View', `${S.uiFps} fps`], ['Merged', d.merged ?? '—'], ['Device frames/s', d.fps ?? '—'],
    ['FFT/s', s.ffts_per_s ?? '—'], ['Coverage', s.coverage != null ? `${s.coverage}%` : '—'],
    ['CPU', s.load0 != null ? `${s.load0}%` : '—'], ['Drops', d.drops ?? '—'], ['Gain code', d.gain ?? '—'],
    ['Detector', d.detector ? 'peak' : 'mean'],
  ];
  $('stats').replaceChildren(...items.map(([k, v]) => {
    const div = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k; dd.textContent = v; div.append(dt, dd); return div;
  }));
}

function updateReadout() {
  $('r-center').value = S.center.toFixed(1);
  $('r-span').value = `${S.span} MHz`;
}

const es = new EventSource('/events');
es.addEventListener('spec', (e) => onSpec(JSON.parse(e.data)));
es.addEventListener('status', (e) => onStatus(JSON.parse(e.data)));
es.onerror = () => setPill('err', 'bridge offline — retrying');

// ---------------------------------------------------------------- controls
function tune(f) {
  const [a, b] = S.state ? S.state.range : [1950, 2850];
  f = clamp(Math.round(f), a, b);
  $('i-freq').value = $('i-freq-r').value = f;
  sendConfig({ freq: f });
}
$('i-freq').addEventListener('change', (e) => tune(+e.target.value));
$('i-freq-r').addEventListener('input', (e) => { $('i-freq').value = e.target.value; });
$('i-freq-r').addEventListener('change', (e) => tune(+e.target.value));
document.querySelectorAll('[data-freq]').forEach((b) => b.addEventListener('click', () => tune(+b.dataset.freq)));
for (const c of ZB) $('i-zbch').append(new Option(`ch ${c.ch} · ${c.f} MHz`, c.f));
$('i-zbch').addEventListener('change', (e) => { if (e.target.value) tune(+e.target.value); e.target.value = ''; });
$('i-prof').addEventListener('change', (e) => sendConfig({ profile: +e.target.value }));
document.querySelectorAll('input[name=det]').forEach((r) => r.addEventListener('change', () => sendConfig({ detector: +r.value })));
$('i-agc').addEventListener('change', (e) => {
  $('i-gain').disabled = e.target.checked;
  sendConfig({ gain: e.target.checked ? null : +$('i-gain').value });
});
$('i-gain').addEventListener('change', (e) => sendConfig({ gain: +e.target.value }));
$('i-gain').addEventListener('input', (e) => { $('o-gain').textContent = `PHY gain index ${e.target.value} (not dB)`; });
$('i-bw-wide').addEventListener('change', (e) => {
  $('i-bw').disabled = e.target.checked;
  sendConfig({ bandwidth: e.target.checked ? 0 : +$('i-bw').value });
});
$('i-bw').addEventListener('change', (e) => sendConfig({ bandwidth: +e.target.value }));
$('i-bw').addEventListener('input', (e) => { $('o-bw').textContent = `≈ ${e.target.value} MHz`; });

$('i-dbmin').addEventListener('change', (e) => { S.dbMin = +e.target.value; S.dirty = true; });
$('i-dbmax').addEventListener('change', (e) => { S.dbMax = +e.target.value; S.dirty = true; });
$('b-auto').addEventListener('click', autoRange);
function autoRange() {
  const tr = S.cur; if (!tr) return;
  const s = Float32Array.from(tr).sort();
  S.dbMin = Math.floor((s[Math.floor(s.length * 0.05)] - 5) / 5) * 5;
  S.dbMax = Math.ceil((s[s.length - 1] + 10) / 5) * 5;
  $('i-dbmin').value = S.dbMin; $('i-dbmax').value = S.dbMax; S.dirty = true;
}
$('i-pal').addEventListener('change', (e) => { S.lut = buildLut(e.target.value); });
$('i-avg').addEventListener('input', (e) => { S.alpha = +e.target.value; S.avg = null; });
$('b-clear').addEventListener('click', () => { S.peak = null; S.dirty = true; });
for (const id of ['ov-zb', 'ov-wifi', 'ov-ble', 'ov-peak']) $(id).addEventListener('change', () => { S.dirty = true; });

function togglePause() {
  S.paused = !S.paused;
  $('b-pause').setAttribute('aria-pressed', S.paused); $('b-pause').textContent = S.paused ? 'Resume' : 'Pause';
}
$('b-pause').addEventListener('click', togglePause);

plot.addEventListener('pointermove', (e) => {
  const r = plot.getBoundingClientRect(); S.hover = { x: e.clientX - r.left, y: e.clientY - r.top }; S.dirty = true;
});
plot.addEventListener('pointerleave', () => { S.hover = null; S.dirty = true; });
plot.addEventListener('dblclick', (e) => {
  const r = plot.getBoundingClientRect(); tune(fOf(e.clientX - r.left, r.width));
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea, button')) return;
  if (e.key === ' ') { e.preventDefault(); togglePause(); }
  if (document.activeElement === plot && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    tune(+$('i-freq').value + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1));
  }
});

$('b-snap').addEventListener('click', () => {
  const out = document.createElement('canvas'); out.width = cOv.width; out.height = cOv.height;
  const o = out.getContext('2d'); o.fillStyle = '#03050c'; o.fillRect(0, 0, out.width, out.height);
  o.drawImage(cSpec, 0, 0);
  o.drawImage(cWf, 0, cSpec.height, out.width, out.height - cSpec.height);
  o.drawImage(cOv, 0, 0);
  out.toBlob((b) => download(b, `spectrum_${S.center}MHz_${stamp()}.png`));
});
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- I/Q
async function captureIq() {
  if (S.iqBusy) return;
  S.iqBusy = true; $('b-iq').disabled = true;
  try {
    const r = await post('/api/iq', { samples: +$('i-iqn').value, rate: +$('i-iqrate').value || 0 });
    const raw = Int8Array.from(atob(r.iq), (c) => (c.charCodeAt(0) << 24) >> 24);
    const iq = new Int8Array(raw.length); // wire is (I, -Q): negate Q to get standard (I, Q)
    for (let k = 0; k < raw.length; k += 2) { iq[k] = raw[k]; iq[k + 1] = clamp(-raw[k + 1], -128, 127); }
    S.iq = { ...r, data: iq };
    drawIq(); $('b-iqsave').disabled = false;
  } catch (e) { toast(`I/Q: ${e.message}`); }
  finally { S.iqBusy = false; $('b-iq').disabled = false; }
}
$('b-iq').addEventListener('click', captureIq);
let iqTimer = 0;
$('i-iqauto').addEventListener('change', (e) => {
  clearInterval(iqTimer); if (e.target.checked) { captureIq(); iqTimer = setInterval(captureIq, 2000); }
});
$('b-iqsave').addEventListener('click', () => {
  const q = S.iq; if (!q) return;
  download(new Blob([q.data]), `iq_${q.freq}MHz_${q.fs / 1e6}Msps_${stamp()}.cs8`);
});

function drawIq() {
  const { data, samples, fs, us } = S.iq;
  // time domain: min/max envelope per pixel column
  const ct = $('c-time'), dpr = fit(ct), W = ct.width, H = ct.height, t = ct.getContext('2d');
  t.clearRect(0, 0, W, H);
  t.strokeStyle = 'rgba(255,255,255,0.08)'; t.beginPath(); t.moveTo(0, H / 2); t.lineTo(W, H / 2); t.stroke();
  const yv = (v) => H / 2 - (v / 128) * (H / 2 - 4);
  for (const [off, col] of [[0, 'rgba(94,234,212,0.85)'], [1, 'rgba(244,114,182,0.75)']]) {
    t.fillStyle = col;
    for (let x = 0; x < W; x++) {
      const a = Math.floor((x / W) * samples), b = Math.max(a + 1, Math.floor(((x + 1) / W) * samples));
      let mn = 127, mx = -128;
      for (let k = a; k < b && k < samples; k++) { const v = data[2 * k + off]; if (v < mn) mn = v; if (v > mx) mx = v; }
      t.fillRect(x, yv(mx), 1, Math.max(1, yv(mn) - yv(mx)));
    }
  }
  t.font = `${10 * dpr}px ui-monospace, monospace`; t.fillStyle = 'rgba(147,160,196,0.9)';
  t.fillText(`I`, 6 * dpr, 14 * dpr); t.fillStyle = 'rgba(244,114,182,0.9)'; t.fillText('Q', 18 * dpr, 14 * dpr);
  t.fillStyle = 'rgba(147,160,196,0.9)'; t.textAlign = 'right';
  t.fillText(`${((samples / fs) * 1e6).toFixed(1)} µs`, W - 6 * dpr, H - 6 * dpr); t.textAlign = 'left';
  // constellation
  const cc = $('c-const'); fit(cc);
  const C = cc.getContext('2d'), w = cc.width, h = cc.height, s = Math.min(w, h) / 2 - 6;
  C.clearRect(0, 0, w, h);
  C.strokeStyle = 'rgba(255,255,255,0.1)';
  C.beginPath(); C.arc(w / 2, h / 2, s, 0, 2 * Math.PI); C.moveTo(0, h / 2); C.lineTo(w, h / 2); C.moveTo(w / 2, 0); C.lineTo(w / 2, h); C.stroke();
  C.fillStyle = 'rgba(167,139,250,0.35)';
  for (let k = 0; k < samples; k++) C.fillRect(w / 2 + (data[2 * k] / 128) * s, h / 2 - (data[2 * k + 1] / 128) * s, 1.5, 1.5);
  // stats
  let si = 0, sq = 0, p = 0, clip = 0, mi = 0, mq = 0;
  for (let k = 0; k < samples; k++) {
    const i = data[2 * k], q = data[2 * k + 1];
    mi += i; mq += q; p += i * i + q * q; si = Math.max(si, Math.abs(i)); sq = Math.max(sq, Math.abs(q));
    if (i >= 127 || i <= -128 || q >= 127 || q <= -127) clip++;
  }
  const rms = Math.sqrt(p / samples);
  const rows = [['Samples', samples], ['Rate', `${fs / 1e6} MS/s`], ['Capture', `${us} µs`],
    ['RMS', `${rms.toFixed(1)} (${(20 * Math.log10(rms / 127 || 1e-9)).toFixed(1)} dBFS)`],
    ['Peak I/Q', `${si} / ${sq}`], ['DC I/Q', `${(mi / samples).toFixed(1)} / ${(mq / samples).toFixed(1)}`],
    ['Clipped', `${((clip / samples) * 100).toFixed(2)}%`]];
  $('iq-stats').replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; return [dt, dd];
  }));
}

loadState();
