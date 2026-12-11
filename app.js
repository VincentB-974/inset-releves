/* INSET Relevés — V1
 * Application web installable (PWA), 100 % hors ligne.
 * Plans PDF -> points de relevé (photo orientée, photos depuis le centre, vidéo) -> export ZIP + PDF annoté.
 */
'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

const COLORS = { navy: '#1F3864', blue: '#2E75B6', orange: '#ED7D31', violet: '#5F497A' };
// Couleurs de l'interface : thème commun des outils INSET (jaune INSET, encre noire, ivoire)
const UI = { ink: '#111111', yellow: '#FFE500', gray: '#5F5E5A', paper: '#FBFAF6' };
const TYPES = {
  oriented: { label: 'Photo orientée', short: 'Orientée', color: COLORS.blue, ic: '📷' },
  center: { label: 'Photos depuis le centre', short: 'Centre', color: COLORS.violet, ic: '📸' },
  video: { label: 'Vidéo', short: 'Vidéo', color: COLORS.orange, ic: '🎥' },
};

/* Appli Android (APK fabriquée avec Capacitor) : partage et retour passent par les modules natifs. */
const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const NativePlugins = NATIVE ? window.Capacitor.Plugins : {};

/* ---------- Utilitaires ---------- */
const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
}
const svgNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}) {
  const el = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const norm = (a) => ((a % 360) + 360) % 360;
const pad = (n, l = 3) => String(n).padStart(l, '0');
const safe = (t) => (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[\\/:*?"<>|#%&{}$!'@+`=]/g, '').replace(/\s+/g, '_').replace(/_+/g, '_').slice(0, 60) || 'Sans_nom';
const fmtDate = (t) => new Date(t).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ---------- Base de données locale (IndexedDB) ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('inset-releves', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('projects', { keyPath: 'id' });
        d.createObjectStore('files', { keyPath: 'id' });
        d.createObjectStore('levels', { keyPath: 'id' }).createIndex('projectId', 'projectId');
        d.createObjectStore('points', { keyPath: 'id' }).createIndex('levelId', 'levelId');
        d.createObjectStore('media', { keyPath: 'id' }).createIndex('pointId', 'pointId');
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  req(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode);
      const q = fn(t.objectStore(store));
      t.oncomplete = () => res(q ? q.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('Transaction annulée'));
    });
  },
  put(st, v) { return this.req(st, 'readwrite', (o) => o.put(v)).then(() => v); },
  get(st, id) { return this.req(st, 'readonly', (o) => o.get(id)); },
  all(st) { return this.req(st, 'readonly', (o) => o.getAll()); },
  by(st, idx, val) { return this.req(st, 'readonly', (o) => o.index(idx).getAll(val)); },
  del(st, id) { return this.req(st, 'readwrite', (o) => o.delete(id)); },
};

async function deletePoint(pt) {
  for (const m of await DB.by('media', 'pointId', pt.id)) await DB.del('media', m.id);
  await DB.del('points', pt.id);
}
async function deleteLevel(lv) {
  for (const p of await DB.by('points', 'levelId', lv.id)) await deletePoint(p);
  await DB.del('levels', lv.id);
  const others = (await DB.all('levels')).filter((l) => l.fileId === lv.fileId);
  if (!others.length) await DB.del('files', lv.fileId);
}
async function deleteProject(pr) {
  for (const l of await DB.by('levels', 'projectId', pr.id)) await deleteLevel(l);
  await DB.del('projects', pr.id);
}
async function nextNumber(projectId) {
  const pr = await DB.get('projects', projectId);
  pr.counter = (pr.counter || 0) + 1;
  await DB.put('projects', pr);
  return pr.counter;
}

/* ---------- PDF ---------- */
const pdfCache = new Map();
async function getPdf(fileId) {
  if (!pdfCache.has(fileId)) {
    const f = await DB.get('files', fileId);
    pdfCache.set(fileId, pdfjsLib.getDocument({ data: new Uint8Array(f.data.slice(0)) }).promise);
  }
  return pdfCache.get(fileId);
}

/** Extrait les textes du plan (noms de pièces) avec leur position, en coordonnées du plan (échelle 1). */
async function extractLabels(page) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    const str = (it.str || '').trim();
    if (!str) continue;
    const [a, b, c, d, e, f] = it.transform;
    const len = Math.hypot(a, b) || 1;
    const p0 = vp.convertToViewportPoint(e, f);
    const p1 = vp.convertToViewportPoint(e + (a / len) * it.width, f + (b / len) * it.width);
    const hgt = Math.hypot(c, d) || 8;
    items.push({ text: str, x0: p0[0], y0: p0[1], x1: p1[0], y1: p1[1], h: hgt });
  }
  // Fusion des morceaux d'une même ligne ("CHAMBRE" + "12")
  items.sort((p, q) => p.y0 - q.y0 || p.x0 - q.x0);
  const merged = [];
  for (const it of items) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.y0 - it.y0) < last.h * 0.5 && it.x0 - last.x1 < last.h * 1.2 && it.x0 >= last.x0) {
      last.text += ' ' + it.text; last.x1 = Math.max(last.x1, it.x1); last.y1 = it.y1;
    } else merged.push({ ...it });
  }
  const lab = merged.map((m) => ({ text: cleanLabel(m.text), x: (m.x0 + m.x1) / 2, y: (m.y0 + m.y1) / 2 - m.h * 0.35, h: m.h }))
    .filter((m) => isRoomName(m.text));
  // Noms sur deux lignes ("SALLE DE" / "REUNION") : on propose aussi la version assemblée
  const extra = [];
  for (const a of lab) for (const b of lab) {
    const dy = b.y - a.y;
    if (a !== b && dy > a.h * 0.7 && dy < a.h * 1.9 && Math.abs(b.x - a.x) < a.h * 4 && Math.abs(b.h - a.h) < a.h * 0.3)
      extra.push({ text: a.text + ' ' + b.text, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, h: a.h, merged: true });
  }
  return [...extra, ...lab];
}
function cleanLabel(t) {
  return t.replace(/\s+/g, ' ')
    .replace(/(^|\s)(SU|SHAB|S|Surf\.?|Surface)\s*(?:[:=]\s*|(?=\d))/gi, '$1')
    .replace(/\d+[.,]?\d*\s*m(²|2)\b/gi, '')
    .replace(/\bHSP\s*[:=]?\s*\d+[.,]?\d*\s*m?\b/gi, '')
    .replace(/\s+/g, ' ').trim();
}
function isRoomName(t) {
  if (t.length < 2 || t.length > 45) return false;
  const letters = (t.match(/[A-Za-zÀ-ÿ]/g) || []).length;
  if (letters < 2) return false;
  if (/^(\d+[.,]?\d*\s*(m|cm|mm|ml|%)?\s*)+$/i.test(t)) return false;
  if (/^(N|NGF|PH|PB|RDC)?\s*[+-]?\d/.test(t) && letters < 4) return false;
  return true;
}
function nearestRooms(level, x, y, max = 6) {
  const labels = level.labels || [];
  const diag = Math.hypot(level.w, level.h);
  const seen = new Set();
  return labels
    .map((l) => ({ ...l, d: Math.hypot(l.x - x, l.y - y) - (l.merged ? l.h * 2 : 0) }))
    .filter((l) => l.d < diag * 0.25)
    .sort((a, b) => a.d - b.d)
    .filter((l) => { const k = l.text.toUpperCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, max);
}

async function importPdf(projectId, file) {
  toast('Import du plan…', 8000);
  const data = await file.arrayBuffer();
  const fileRec = await DB.put('files', { id: uid(), name: file.name, data });
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(data.slice(0)) }).promise;
  const base = file.name.replace(/\.pdf$/i, '');
  const existing = await DB.by('levels', 'projectId', projectId);
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    let labels = [];
    try { labels = await extractLabels(page); } catch (e) { console.warn(e); }
    await DB.put('levels', {
      id: uid(), projectId, fileId: fileRec.id, page: i,
      name: doc.numPages > 1 ? `${base} — page ${i}` : base,
      order: existing.length + i, w: vp.width, h: vp.height, labels, northOffset: null, createdAt: Date.now(),
    });
  }
  toast(doc.numPages > 1 ? `${doc.numPages} plans importés` : 'Plan importé');
}

/* ---------- Boussole ---------- */
const Compass = {
  active: false, heading: null, vx: 0, vy: 0, subs: new Set(), handler: null, evt: null,
  async start() {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') throw new Error('Accès à la boussole refusé');
    }
    this.handler = (e) => {
      let hd = null;
      if (typeof e.webkitCompassHeading === 'number') hd = e.webkitCompassHeading;
      else if (e.absolute && e.alpha != null) hd = 360 - e.alpha;
      if (hd == null) return;
      const so = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
      hd = norm(hd + so);
      const r = (hd * Math.PI) / 180;
      if (this.heading == null) { this.vx = Math.sin(r); this.vy = Math.cos(r); }
      else { this.vx += (Math.sin(r) - this.vx) * 0.25; this.vy += (Math.cos(r) - this.vy) * 0.25; }
      this.heading = norm((Math.atan2(this.vx, this.vy) * 180) / Math.PI);
      this.subs.forEach((f) => f(this.heading));
    };
    this.evt = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(this.evt, this.handler);
    this.active = true;
    setTimeout(() => { if (this.active && this.heading == null) toast('Aucune boussole détectée sur cet appareil'); }, 2500);
  },
  stop() {
    if (this.handler) window.removeEventListener(this.evt, this.handler);
    this.active = false; this.heading = null;
    this.subs.forEach((f) => f(null));
  },
};
/** Direction sur le plan (degrés, 0 = haut du plan, sens horaire) correspondant au cap actuel. */
function headingToPlan(level) {
  if (Compass.heading == null || level.northOffset == null) return null;
  return norm(Compass.heading + level.northOffset);
}

/* ---------- Appareil photo ---------- */
let photoCb = null, videoCb = null;
$('#camPhoto').addEventListener('change', (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (f && photoCb) photoCb(f);
});
$('#camVideo').addEventListener('change', (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (f && videoCb) videoCb({ blob: f, type: f.type, headings: [] });
});
function takePhoto(cb) { photoCb = cb; $('#camPhoto').click(); }

async function makeThumb(blob, max = 1600) {
  let src;
  try { src = await createImageBitmap(blob); } catch {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(blob); });
  }
  const w = src.width, hh = src.height, k = Math.min(1, max / Math.max(w, hh));
  const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(hh * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.82));
}
async function savePhoto(pt, file) {
  let thumb = null;
  try { thumb = await makeThumb(file); } catch (e) { console.warn('Miniature impossible', e); }
  await DB.put('media', {
    id: uid(), pointId: pt.id, kind: 'photo', blob: file, thumb, type: file.type || 'image/jpeg',
    name: file.name, heading: Compass.heading, createdAt: Date.now(),
  });
}
async function saveVideo(pt, v, level) {
  await DB.put('media', {
    id: uid(), pointId: pt.id, kind: 'video', blob: v.blob, type: v.type || 'video/mp4',
    headings: (v.headings || []).map((x) => ({ t: x.t, cap: x.h, plan: level.northOffset == null ? null : norm(x.h + level.northOffset) })),
    createdAt: Date.now(),
  });
}

/* Enregistreur vidéo intégré : la boussole est enregistrée pendant le film */
const Recorder = {
  stream: null, rec: null, chunks: [], log: [], t0: 0, timer: null, onDone: null, level: null,
  async open(level, onDone) {
    this.onDone = onDone; this.level = level;
    const R = $('#recorder'); R.hidden = false;
    $('#recInfo').textContent = 'Préparation de la caméra…';
    $('#recBtn').classList.remove('recording');
    const canRec = typeof MediaRecorder !== 'undefined' && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;
    $('#recBtn').hidden = !canRec;
    if (!canRec) { $('#recInfo').textContent = 'Enregistrement intégré indisponible : utilisez la caméra système'; return; }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: true })
        .catch(() => navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }));
      $('#recPreview').srcObject = this.stream;
      $('#recInfo').textContent = Compass.active ? 'Prêt — la boussole sera enregistrée' : 'Prêt (boussole inactive)';
    } catch (e) {
      $('#recBtn').hidden = true;
      $('#recInfo').textContent = 'Caméra inaccessible : utilisez la caméra système';
    }
  },
  toggle() {
    if (this.rec && this.rec.state === 'recording') { this.rec.stop(); return; }
    const mime = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m));
    this.rec = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.chunks = []; this.log = []; this.t0 = Date.now();
    this.rec.ondataavailable = (e) => e.data && e.data.size && this.chunks.push(e.data);
    this.rec.onstop = () => {
      clearInterval(this.timer);
      const type = this.rec.mimeType || mime || 'video/mp4';
      const blob = new Blob(this.chunks, { type });
      const cb = this.onDone, log = this.log;
      this.close();
      cb && cb({ blob, type, headings: log });
    };
    this.rec.start(1000);
    $('#recBtn').classList.add('recording');
    this.timer = setInterval(() => {
      const t = Date.now() - this.t0;
      if (Compass.heading != null) this.log.push({ t, h: Math.round(Compass.heading) });
      const sec = Math.floor(t / 1000);
      $('#recInfo').textContent = `● ${Math.floor(sec / 60)}:${pad(sec % 60, 2)}` + (Compass.heading != null ? `  —  cap ${Math.round(Compass.heading)}°` : '');
    }, 500);
  },
  close() {
    clearInterval(this.timer);
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null; this.rec = null;
    $('#recPreview').srcObject = null;
    $('#recorder').hidden = true;
  },
};
$('#recBtn').addEventListener('click', () => Recorder.toggle());
$('#recCancel').addEventListener('click', () => { if (Recorder.rec) Recorder.rec.onstop = null; Recorder.close(); });
$('#recSystem').addEventListener('click', () => {
  const cb = Recorder.onDone; Recorder.close();
  videoCb = cb; $('#camVideo').click();
});

/* ---------- Feuille du bas ---------- */
let sheetOnClose = null;
function openSheet(content, { modal = true, onClose } = {}) {
  const sh = $('#sheet');
  sh.replaceChildren(h('div', { class: 'grab' }), content);
  sh.hidden = false; sh.classList.toggle('nomodal', !modal);
  $('#sheetBackdrop').hidden = !modal;
  sheetOnClose = onClose || null;
}
function closeSheet() {
  $('#sheet').hidden = true; $('#sheetBackdrop').hidden = true;
  const f = sheetOnClose; sheetOnClose = null; f && f();
}
$('#sheetBackdrop').addEventListener('click', closeSheet);

function lightbox(m) {
  const lb = $('#lightbox');
  const url = URL.createObjectURL(m.kind === 'video' ? m.blob : m.thumb || m.blob);
  lb.replaceChildren(m.kind === 'video' ? h('video', { src: url, controls: true, autoplay: true, playsinline: true }) : h('img', { src: url }));
  lb.hidden = false;
  lb.onclick = (e) => { if (e.target === lb || m.kind !== 'video') { lb.hidden = true; lb.replaceChildren(); URL.revokeObjectURL(url); } };
}

/* ---------- Cadran d'orientation ---------- */
function makeDial(initial, onChange, screenRot = 0) {
  let angle = initial == null ? 0 : initial; // angle sur le plan
  let touched = false;
  const svg = s('svg', { viewBox: '-100 -100 200 200', class: 'dial' });
  svg.append(s('circle', { r: 92, fill: UI.paper, stroke: UI.ink, 'stroke-width': 3 }));
  for (let i = 0; i < 360; i += 30) {
    const r = (i * Math.PI) / 180;
    svg.append(s('line', { x1: Math.sin(r) * 80, y1: -Math.cos(r) * 80, x2: Math.sin(r) * 90, y2: -Math.cos(r) * 90, stroke: UI.ink, 'stroke-width': i % 90 ? 2 : 4 }));
  }
  const t = s('text', { x: 0, y: -62, 'text-anchor': 'middle', 'font-size': 15, fill: UI.gray, 'font-weight': 700, stroke: '#fff', 'stroke-width': 4, 'paint-order': 'stroke' });
  t.textContent = 'haut du plan';
  const g = s('g');
  g.append(s('line', { x1: 0, y1: 10, x2: 0, y2: -70, stroke: UI.ink, 'stroke-width': 10, 'stroke-linecap': 'round' }));
  g.append(s('path', { d: 'M -18 -52 L 0 -86 L 18 -52 Z', fill: UI.ink }));
  g.append(s('circle', { r: 13, fill: UI.yellow, stroke: UI.ink, 'stroke-width': 3 }));
  svg.append(g);
  const dg = s('g'); dg.append(t); svg.append(dg);
  const set = (a, fromUser) => {
    angle = norm(a);
    g.setAttribute('transform', `rotate(${angle + screenRot})`);
    dg.setAttribute('transform', `rotate(${screenRot})`);
    onChange(angle, fromUser);
  };
  const fromEvent = (e) => {
    const r = svg.getBoundingClientRect();
    const x = e.clientX - (r.left + r.width / 2), y = e.clientY - (r.top + r.height / 2);
    set((Math.atan2(x, -y) * 180) / Math.PI - screenRot, true);
  };
  svg.addEventListener('pointerdown', (e) => { touched = true; svg.setPointerCapture(e.pointerId); fromEvent(e); });
  svg.addEventListener('pointermove', (e) => { if (e.buttons || e.pressure) fromEvent(e); });
  set(angle, false);
  return { el: svg, set: (a) => set(a, false), get: () => angle, get touched() { return touched; } };
}

/* ========================================================================
 * ÉCRANS
 * ===================================================================== */
const app = { project: null, level: null, cleanup: null };

function setBar(sub, onBack, actions = []) {
  $('#subtitle').textContent = sub || '';
  const b = $('#backBtn'); b.hidden = !onBack; b.onclick = onBack;
  $('#barActions').replaceChildren(...actions);
}
function leave() { if (app.cleanup) { app.cleanup(); app.cleanup = null; } closeSheet(); }

/* --- Accueil : liste des affaires --- */
async function showHome() {
  leave();
  setBar('Relevés photo sur plan — v1.5.0', null);
  const projects = (await DB.all('projects')).sort((a, b) => b.createdAt - a.createdAt);
  const list = h('div', { class: 'wrap' }, h('h2', {}, 'Affaires'));
  if (!projects.length) list.append(h('div', { class: 'empty' }, h('div', { style: 'font-size:46px' }, '📐'), h('p', {}, 'Aucune affaire pour l’instant.'), h('p', { class: 'muted' }, 'Créez une affaire, importez le plan PDF de l’architecte, puis touchez les pièces pour faire vos photos.')));
  for (const p of projects) {
    const lv = await DB.by('levels', 'projectId', p.id);
    list.append(h('div', { class: 'card tap', onclick: () => showProject(p.id) },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, p.name), h('div', { class: 'meta' }, `${lv.length} plan${lv.length > 1 ? 's' : ''} · ${p.counter || 0} point${(p.counter || 0) > 1 ? 's' : ''} · créée le ${fmtDate(p.createdAt)}`)),
      h('div', { class: 'chev' }, '›')));
  }
  const fab = h('div', { class: 'fab-row' },
    h('button', { class: 'btn navy', onclick: pickBackup }, 'Ouvrir une affaire'),
    h('button', { class: 'btn primary', onclick: newProject }, '+ Nouvelle affaire'));
  $('#screen').replaceChildren(list, fab);
}
function newProject() {
  const field = h('input', { placeholder: 'Ex. 2525-EHP EHPAD Viaduc', enterkeyhint: 'done' });
  const go = async () => {
    const name = field.value.trim(); if (!name) return field.focus();
    const p = await DB.put('projects', { id: uid(), name, createdAt: Date.now(), counter: 0 });
    closeSheet(); showProject(p.id);
  };
  field.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Nouvelle affaire'),
    h('div', { class: 'field' }, h('label', {}, 'Nom de l’affaire'), field),
    h('button', { class: 'btn primary block', onclick: go }, 'Créer')));
  setTimeout(() => field.focus(), 200);
}

/* --- Affaire : liste des niveaux --- */
async function showProject(id) {
  leave();
  const p = await DB.get('projects', id); if (!p) return showHome();
  app.project = p;
  setBar(p.name, showHome, [h('button', { class: 'bar-btn', onclick: () => projectMenu(p) }, '⋯')]);
  const levels = (await DB.by('levels', 'projectId', id)).sort((a, b) => a.order - b.order);
  const wrap = h('div', { class: 'wrap' }, h('h2', {}, 'Plans / niveaux'));
  if (!levels.length) wrap.append(h('div', { class: 'empty' }, h('div', { style: 'font-size:46px' }, '📄'), h('p', {}, 'Importez le plan PDF de l’architecte.'), h('p', { class: 'muted' }, 'Un PDF de plusieurs pages crée un plan par page. Vous pourrez renommer chaque niveau.')));
  for (const l of levels) {
    const pts = await DB.by('points', 'levelId', l.id);
    wrap.append(h('div', { class: 'card tap', onclick: () => showPlan(l.id) },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, l.name),
        h('div', { class: 'meta' }, `${pts.length} point${pts.length > 1 ? 's' : ''} · ${l.labels.length} noms de pièces détectés · ${l.northOffset == null ? 'orientation non calée' : 'orientation calée'}`)),
      h('button', { class: 'btn ghost small', onclick: (e) => { e.stopPropagation(); levelMenu(l); } }, 'Modifier')));
  }
  const fab = h('div', { class: 'fab-row' },
    h('button', { class: 'btn navy', onclick: () => pickPdf(id) }, '+ Plan PDF'),
    h('button', { class: 'btn', onclick: () => saveBackup(p), disabled: !levels.length }, 'Sauvegarder'),
    h('button', { class: 'btn primary', onclick: () => exportProject(p), disabled: !levels.length }, 'Exporter'));
  $('#screen').replaceChildren(wrap, fab);
}
function pickPdf(projectId) {
  const inp = $('#pdfInput');
  inp.onchange = async () => {
    const f = inp.files[0]; inp.value = '';
    if (!f) return;
    try { await importPdf(projectId, f); } catch (e) { console.error(e); toast('Import impossible : ' + e.message, 5000); }
    showProject(projectId);
  };
  inp.click();
}
function levelMenu(l) {
  const field = h('input', { value: l.name });
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Niveau'),
    h('div', { class: 'field' }, h('label', {}, 'Nom du niveau'), field),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: async () => { l.name = field.value.trim() || l.name; await DB.put('levels', l); closeSheet(); showProject(l.projectId); } }, 'Enregistrer'),
      h('button', { class: 'btn danger', onclick: async () => { if (!confirm(`Supprimer « ${l.name} » et toutes ses photos ?`)) return; await deleteLevel(l); closeSheet(); showProject(l.projectId); } }, 'Supprimer'))));
}
function projectMenu(p) {
  const field = h('input', { value: p.name });
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Affaire'),
    h('div', { class: 'field' }, h('label', {}, 'Nom de l’affaire'), field),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: async () => { p.name = field.value.trim() || p.name; await DB.put('projects', p); closeSheet(); showProject(p.id); } }, 'Enregistrer'),
      h('button', { class: 'btn danger', onclick: async () => { if (!confirm(`Supprimer l’affaire « ${p.name} » et toutes ses photos ? Pensez à exporter avant.`)) return; await deleteProject(p); closeSheet(); showHome(); } }, 'Supprimer'))));
}

/* --- Plan : navigation, points, prise de vue --- */
async function showPlan(levelId) {
  leave();
  const level = await DB.get('levels', levelId);
  app.level = level;
  const project = await DB.get('projects', level.projectId);
  app.project = project;
  setBar(`${project.name} — ${level.name}`, () => showProject(project.id));

  const canvas = h('canvas');
  const overlay = s('svg', { id: 'overlay' });
  const stage = h('div', { id: 'stage' }, canvas, overlay);
  const loading = h('div', { id: 'loading' }, 'Chargement du plan…');
  const hud = h('div', { id: 'hud' });
  const hint = h('div', { id: 'hint' }, 'Touchez la pièce où vous êtes');
  const viewport = h('div', { id: 'viewport' }, stage, loading, hud, hint);
  const btnCal = h('button', { class: 'tool' }, h('span', { class: 'ic' }, '🧭'), 'Caler le plan');
  const btnCompass = h('button', { class: 'tool' }, h('span', { class: 'ic' }, '📡'), 'Boussole');
  const btnFollow = h('button', { class: 'tool' }, h('span', { class: 'ic' }, '🔄'), 'Plan orienté');
  const btnFit = h('button', { class: 'tool' }, h('span', { class: 'ic' }, '⤢'), 'Recentrer');
  const btnList = h('button', { class: 'tool' }, h('span', { class: 'ic' }, '☰'), 'Points');
  const tools = h('div', { id: 'planTools' }, btnCal, btnCompass, btnFollow, btnFit, btnList);
  $('#screen').replaceChildren(h('div', { id: 'planWrap' }, viewport, tools));

  // Rendu du PDF
  const doc = await getPdf(level.fileId);
  const page = await doc.getPage(level.page);
  const base = page.getViewport({ scale: 1 });
  let k = Math.min(4096 / base.width, 4096 / base.height, 4);
  k = Math.min(k, Math.sqrt(15e6 / (base.width * base.height)));
  const vpR = page.getViewport({ scale: k });
  canvas.width = Math.floor(vpR.width); canvas.height = Math.floor(vpR.height);
  canvas.style.width = canvas.width + 'px'; canvas.style.height = canvas.height + 'px';
  overlay.setAttribute('width', canvas.width); overlay.setAttribute('height', canvas.height);
  overlay.setAttribute('viewBox', `0 0 ${canvas.width} ${canvas.height}`);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vpR }).promise;
  loading.remove();

  // État de la vue : écran = T + R(rot) * z * plan(px rendus)
  const V = { x: 0, y: 0, z: 1, rot: 0 };
  let points = await DB.by('points', 'levelId', level.id);
  let pending = null; // point en cours de création {x,y,dir,type}
  let mode = 'normal'; // 'normal' | 'wall'
  let wallPts = [];
  let follow = false;

  const apply = () => {
    const r = (V.rot * Math.PI) / 180, c = Math.cos(r) * V.z, sn = Math.sin(r) * V.z;
    stage.style.transform = `matrix(${c},${sn},${-sn},${c},${V.x},${V.y})`;
    drawOverlay();
  };
  const toPlan = (sx, sy) => {
    const rect = viewport.getBoundingClientRect();
    const x = sx - rect.left - V.x, y = sy - rect.top - V.y;
    const r = (-V.rot * Math.PI) / 180;
    return { x: (x * Math.cos(r) - y * Math.sin(r)) / V.z, y: (x * Math.sin(r) + y * Math.cos(r)) / V.z };
  };
  const fit = () => {
    const vw = viewport.clientWidth, vh = viewport.clientHeight;
    V.rot = 0; V.z = Math.min(vw / canvas.width, vh / canvas.height) * 0.96;
    V.x = (vw - canvas.width * V.z) / 2; V.y = (vh - canvas.height * V.z) / 2;
    apply();
  };
  const rotateAroundCenter = (newRot) => {
    const vw = viewport.clientWidth, vh = viewport.clientHeight, rect = viewport.getBoundingClientRect();
    const c = toPlan(rect.left + vw / 2, rect.top + vh / 2);
    V.rot = newRot;
    const r = (V.rot * Math.PI) / 180;
    V.x = vw / 2 - V.z * (c.x * Math.cos(r) - c.y * Math.sin(r));
    V.y = vh / 2 - V.z * (c.x * Math.sin(r) + c.y * Math.cos(r));
    apply();
  };

  // Marqueurs
  function marker(g, x, y, num, color, dir, highlight) {
    const z = V.z, R = 15 / z;
    if (dir != null) {
      const a = (dir * Math.PI) / 180, L = 58 / z;
      const tx = x + Math.sin(a) * L, ty = y - Math.cos(a) * L;
      g.append(s('line', { x1: x, y1: y, x2: tx, y2: ty, stroke: color, 'stroke-width': 5 / z, 'stroke-linecap': 'round' }));
      const hx = Math.sin(a), hy = -Math.cos(a), px = -hy, py = hx, hs = 13 / z;
      g.append(s('path', { d: `M ${tx + hx * hs * 0.6} ${ty + hy * hs * 0.6} L ${tx - hx * hs + px * hs * 0.7} ${ty - hy * hs + py * hs * 0.7} L ${tx - hx * hs - px * hs * 0.7} ${ty - hy * hs - py * hs * 0.7} Z`, fill: color }));
    }
    g.append(s('circle', { cx: x, cy: y, r: R, fill: color, stroke: highlight ? UI.yellow : '#fff', 'stroke-width': (highlight ? 6 : 3) / z }));
    if (num != null) {
      const t = s('text', { x, y: y + 5 / z, 'text-anchor': 'middle', 'font-size': 14 / z, 'font-weight': 700, fill: '#fff', 'font-family': 'Calibri, Carlito, sans-serif', transform: `rotate(${-V.rot} ${x} ${y})` });
      t.textContent = num; g.append(t);
    }
  }
  function drawOverlay() {
    const g = s('g');
    for (const p of points) marker(g, p.x * k, p.y * k, p.num, TYPES[p.type].color, p.type === 'oriented' ? p.dir : (p.type === 'video' ? p.dir : null), pending && pending.id === p.id);
    if (pending && !pending.id) marker(g, pending.x * k, pending.y * k, '+', pending.type ? TYPES[pending.type].color : UI.ink, pending.type === 'oriented' ? pending.dir : null, true);
    // Cap actuel
    const pd = headingToPlan(level);
    if (pd != null && pending && pending.type === 'oriented' && pending.followCompass) { /* déjà affiché par la flèche */ }
    if (mode === 'wall') {
      wallPts.forEach((w, i) => g.append(s('circle', { cx: w.x * k, cy: w.y * k, r: 9 / V.z, fill: COLORS.orange, stroke: '#fff', 'stroke-width': 3 / V.z })));
      if (wallPts.length === 2) g.append(s('line', { x1: wallPts[0].x * k, y1: wallPts[0].y * k, x2: wallPts[1].x * k, y2: wallPts[1].y * k, stroke: COLORS.orange, 'stroke-width': 4 / V.z }));
    }
    overlay.replaceChildren(g);
  }
  function updateHud() {
    const items = [];
    if (Compass.active) {
      items.push(h('div', { class: 'pill' }, Compass.heading == null ? 'Boussole : recherche…' : `Cap ${Math.round(Compass.heading)}°`));
      items.push(h('div', { class: 'pill ' + (level.northOffset == null ? 'warn' : 'ok') }, level.northOffset == null ? 'Plan non calé' : 'Plan calé'));
    }
    hud.replaceChildren(...items);
    btnCompass.classList.toggle('on', Compass.active);
    btnFollow.classList.toggle('on', follow);
  }
  const setHint = (t) => { hint.hidden = !t; hint.textContent = t || ''; };

  // Gestes : glisser, pincer, toucher
  const ptrs = new Map();
  let gest = null, tapStart = null;
  viewport.addEventListener('pointerdown', (e) => {
    viewport.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 1) tapStart = { x: e.clientX, y: e.clientY, t: Date.now() };
    else tapStart = null;
    startGesture();
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (tapStart && Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) > 10) tapStart = null;
    moveGesture();
  });
  const end = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (tapStart && ptrs.size === 0 && Date.now() - tapStart.t < 600) onTap(e.clientX, e.clientY);
    tapStart = null;
    startGesture();
  };
  viewport.addEventListener('pointerup', end);
  viewport.addEventListener('pointercancel', end);
  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const f = Math.exp(-e.deltaY * 0.0015);
    zoomAt(e.clientX, e.clientY, f);
  }, { passive: false });
  function startGesture() {
    const pts = [...ptrs.values()];
    if (!pts.length) { gest = null; return; }
    const mid = pts.length > 1 ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : pts[0];
    gest = { n: pts.length, mid, d: pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0, plan: toPlan(mid.x, mid.y), z: V.z };
  }
  function moveGesture() {
    if (!gest) return;
    const pts = [...ptrs.values()];
    const rect = viewport.getBoundingClientRect();
    const mid = pts.length > 1 ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : pts[0];
    if (gest.n > 1 && pts.length > 1) {
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      V.z = Math.max(0.05, Math.min(8, gest.z * (d / gest.d)));
    }
    const r = (V.rot * Math.PI) / 180;
    V.x = mid.x - rect.left - V.z * (gest.plan.x * Math.cos(r) - gest.plan.y * Math.sin(r));
    V.y = mid.y - rect.top - V.z * (gest.plan.x * Math.sin(r) + gest.plan.y * Math.cos(r));
    apply();
  }
  function zoomAt(cx, cy, f) {
    const p = toPlan(cx, cy), rect = viewport.getBoundingClientRect();
    V.z = Math.max(0.05, Math.min(8, V.z * f));
    const r = (V.rot * Math.PI) / 180;
    V.x = cx - rect.left - V.z * (p.x * Math.cos(r) - p.y * Math.sin(r));
    V.y = cy - rect.top - V.z * (p.x * Math.sin(r) + p.y * Math.cos(r));
    apply();
  }

  function onTap(cx, cy) {
    const p = toPlan(cx, cy);
    const bx = p.x / k, by = p.y / k; // coordonnées plan échelle 1
    if (bx < 0 || by < 0 || bx > level.w || by > level.h) return;
    if (mode === 'wall') return wallTap(bx, by);
    // Point existant touché ?
    let hit = null, best = 26 / V.z / k;
    for (const pt of points) { const d = Math.hypot(pt.x - bx, pt.y - by); if (d < best) { best = d; hit = pt; } }
    if (hit) return openPoint(hit);
    newPoint(bx, by);
  }

  /* -- Création d'un point -- */
  function roomField(x, y, initial) {
    const cands = nearestRooms(level, x, y);
    const input = h('input', { value: initial != null ? initial : (cands[0] ? cands[0].text : ''), placeholder: 'Nom de la pièce' });
    const chips = h('div', { class: 'chips' });
    const paint = () => chips.replaceChildren(...cands.map((c) => h('button', { class: 'chip' + (c.text === input.value ? ' on' : ''), onclick: () => { input.value = c.text; input.dispatchEvent(new Event('change')); paint(); } }, c.text)));
    paint();
    input.addEventListener('input', paint);
    return { el: h('div', { class: 'field' }, h('label', {}, cands.length ? 'Pièce (détectée sur le plan)' : 'Pièce'), input, cands.length ? chips : h('div', { class: 'muted', style: 'margin-top:6px' }, 'Aucun nom de pièce lisible à proximité sur le PDF.')), input };
  }

  function newPoint(x, y) {
    pending = { x, y, type: null, dir: 0 };
    drawOverlay(); setHint('');
    const room = roomField(x, y);
    const choose = (type) => {
      pending.type = type; pending.room = room.input.value.trim();
      if (type === 'oriented') return orientStep();
      if (type === 'center') return startCapture('center');
      if (type === 'video') return startCapture('video');
    };
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, 'Nouveau relevé'),
      room.el,
      h('div', { class: 'choices' },
        h('button', { class: 'choice oriented', onclick: () => choose('oriented') }, h('span', { class: 'ic' }, TYPES.oriented.ic), h('span', {}, h('b', {}, 'Photo orientée'), h('small', {}, 'Vous indiquez la direction de la prise de vue'))),
        h('button', { class: 'choice center', onclick: () => choose('center') }, h('span', { class: 'ic' }, TYPES.center.ic), h('span', {}, h('b', {}, 'Photos depuis le centre'), h('small', {}, 'Dans l’axe ou au centre de la pièce, plusieurs clichés'))),
        h('button', { class: 'choice video', onclick: () => choose('video') }, h('span', { class: 'ic' }, TYPES.video.ic), h('span', {}, h('b', {}, 'Vidéo'), h('small', {}, 'La boussole est enregistrée pendant le film'))))
    ), { onClose: () => { if (pending && !pending.id) { pending = null; drawOverlay(); setHint('Touchez la pièce où vous êtes'); } } });
  }

  function orientStep() {
    const auto = headingToPlan(level);
    pending.dir = auto != null ? auto : 0;
    let followCompass = auto != null;
    const deg = h('div', { class: 'deg' });
    const info = h('div', { class: 'muted' });
    const dial = makeDial(pending.dir, (a, fromUser) => {
      if (fromUser) followCompass = false;
      pending.dir = a; deg.textContent = Math.round(a) + '°';
      info.textContent = followCompass ? 'Suit la boussole — touchez le cadran pour corriger' : 'Réglage manuel';
      drawOverlay();
    }, V.rot);
    const sub = (hd) => { if (followCompass && hd != null) { const a = headingToPlan(level); if (a != null) dial.set(a); } };
    Compass.subs.add(sub);
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, 'Direction de la photo'),
      h('div', { class: 'sheet-sub' }, (pending.room || 'Pièce sans nom') + ' — tournez la flèche vers ce que vous photographiez'),
      h('div', { class: 'dial-wrap' }, dial.el, h('div', { class: 'dial-info' }, deg, info,
        auto == null ? h('div', { class: 'muted', style: 'margin-top:8px' }, Compass.active ? 'Calez le plan pour que la boussole propose la direction.' : 'Activez la boussole et calez le plan pour une direction automatique.') : null)),
      h('button', { class: 'btn primary block', onclick: () => { Compass.subs.delete(sub); startCapture('oriented'); } }, '📷 Prendre la photo')
    ), { modal: false, onClose: () => { Compass.subs.delete(sub); if (pending && !pending.id) { pending = null; drawOverlay(); } } });
  }

  async function createPoint() {
    const num = await nextNumber(project.id);
    const pt = { id: uid(), levelId: level.id, projectId: project.id, num, x: pending.x, y: pending.y, type: pending.type, dir: pending.type === 'center' ? null : pending.dir, room: pending.room || '', note: '', createdAt: Date.now() };
    if (pt.type === 'video') pt.dir = headingToPlan(level);
    await DB.put('points', pt);
    points.push(pt);
    return pt;
  }

  // Le clic sur l'appareil photo doit se faire immédiatement (contrainte iPad) : le point est créé au retour.
  function startCapture(type) {
    const draft = { ...pending };
    if (type === 'video') {
      sheetOnClose = null; closeSheet();
      Recorder.open(level, async (v) => {
        pending = draft;
        const pt = await createPoint();
        await saveVideo(pt, v, level);
        pending = null; drawOverlay(); toast(`Point ${pt.num} : vidéo enregistrée`);
        openPoint(pt);
      });
      return;
    }
    takePhoto(async (file) => {
      pending = draft;
      const pt = await createPoint();
      await savePhoto(pt, file);
      pending = null; drawOverlay();
      if (type === 'center') multiShot(pt, 1); else { toast(`Point ${pt.num} : photo enregistrée`); openPoint(pt); }
    });
  }
  function multiShot(pt, count) {
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, `Point ${pt.num} — ${count} photo${count > 1 ? 's' : ''}`),
      h('div', { class: 'sheet-sub' }, (pt.room || 'Pièce sans nom') + ' · photos depuis le centre'),
      h('div', { class: 'row' },
        h('button', { class: 'btn violet', onclick: () => takePhoto(async (f) => { await savePhoto(pt, f); multiShot(pt, count + 1); }) }, '📸 Photo suivante'),
        h('button', { class: 'btn ghost', onclick: () => openPoint(pt) }, 'Terminer'))));
  }

  /* -- Fiche d'un point existant -- */
  async function openPoint(pt) {
    pending = { id: pt.id }; drawOverlay();
    const media = (await DB.by('media', 'pointId', pt.id)).sort((a, b) => a.createdAt - b.createdAt);
    const room = roomField(pt.x, pt.y, pt.room);
    room.input.addEventListener('change', async () => { pt.room = room.input.value.trim(); await DB.put('points', pt); });
    room.input.addEventListener('blur', async () => { pt.room = room.input.value.trim(); await DB.put('points', pt); });
    const note = h('textarea', { placeholder: 'Observations, réseaux visibles, hauteurs, équipements…' }, pt.note || '');
    let nt; note.addEventListener('input', () => { clearTimeout(nt); nt = setTimeout(async () => { pt.note = note.value; await DB.put('points', pt); }, 400); });
    const thumbs = h('div', { class: 'thumbs' });
    for (const m of media) {
      const del = h('button', { class: 'del', onclick: async (e) => { e.stopPropagation(); if (!confirm('Supprimer ce média ?')) return; await DB.del('media', m.id); openPoint(pt); } }, '×');
      thumbs.append(h('button', { class: 'thumb', onclick: () => lightbox(m) },
        m.kind === 'video' ? h('div', { class: 'vid' }, '▶') : h('img', { src: URL.createObjectURL(m.thumb || m.blob) }), del));
    }
    const actions = h('div', { class: 'row', style: 'margin-bottom:10px' });
    if (pt.type !== 'video') actions.append(h('button', { class: 'btn ' + (pt.type === 'center' ? 'violet' : ''), onclick: () => takePhoto(async (f) => { await savePhoto(pt, f); openPoint(pt); }) }, '📷 Ajouter une photo'));
    if (pt.type === 'video') actions.append(h('button', { class: 'btn primary', onclick: () => { sheetOnClose = null; closeSheet(); Recorder.open(level, async (v) => { await saveVideo(pt, v, level); openPoint(pt); }); } }, '🎥 Autre vidéo'));
    if (pt.type === 'oriented') actions.append(h('button', { class: 'btn ghost', onclick: () => editDir(pt) }, '🧭 Direction'));
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, `Point ${pt.num} — ${TYPES[pt.type].label}`),
      h('div', { class: 'sheet-sub' }, `${fmtDate(pt.createdAt)}${pt.dir != null && pt.type === 'oriented' ? ` · direction ${Math.round(pt.dir)}° sur le plan` : ''}`),
      room.el,
      media.length ? thumbs : h('p', { class: 'muted' }, 'Aucun média.'),
      actions,
      h('div', { class: 'field' }, h('label', {}, 'Note'), note),
      h('div', { class: 'row' },
        h('button', { class: 'btn navy', onclick: () => closeSheet() }, 'Fermer'),
        h('button', { class: 'btn danger', onclick: async () => { if (!confirm(`Supprimer le point ${pt.num} et ses médias ?`)) return; await deletePoint(pt); points = points.filter((p) => p.id !== pt.id); closeSheet(); drawOverlay(); } }, 'Supprimer'))
    ), { onClose: () => { pending = null; drawOverlay(); } });
  }
  function editDir(pt) {
    const deg = h('div', { class: 'deg' });
    const dial = makeDial(pt.dir || 0, (a) => { pt.dir = a; deg.textContent = Math.round(a) + '°'; drawOverlay(); }, V.rot);
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, `Direction du point ${pt.num}`),
      h('div', { class: 'dial-wrap' }, dial.el, h('div', { class: 'dial-info' }, deg)),
      h('button', { class: 'btn primary block', onclick: async () => { await DB.put('points', pt); openPoint(pt); } }, 'Valider')), { modal: false });
  }

  /* -- Calage de l'orientation -- */
  function calibrate() {
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, 'Caler l’orientation du plan'),
      h('div', { class: 'sheet-sub' }, 'À faire une fois par niveau. La boussole pourra ensuite proposer la direction de chaque photo.'),
      h('div', { class: 'choices' },
        h('button', { class: 'choice oriented', onclick: wallStart }, h('span', { class: 'ic' }, '🧱'), h('span', {}, h('b', {}, 'Caler sur un mur (recommandé)'), h('small', {}, 'Visez le long d’un mur avec la caméra, puis touchez ce mur sur le plan'))),
        h('button', { class: 'choice center', onclick: northStart }, h('span', { class: 'ic' }, '⬆️'), h('span', {}, h('b', {}, 'Indiquer le nord du plan'), h('small', {}, 'Si le nord figure sur le PDF')))),
      level.northOffset != null ? h('button', { class: 'btn danger block', style: 'margin-top:12px', onclick: async () => { level.northOffset = null; await DB.put('levels', level); closeSheet(); updateHud(); toast('Calage supprimé'); } }, 'Supprimer le calage') : null));
  }
  async function wallStart() {
    if (!Compass.active) { try { await Compass.start(); } catch (e) { return toast(e.message); } updateHud(); }
    closeSheet(); mode = 'wall'; wallPts = []; drawOverlay();
    setHint('Tenez la tablette debout, caméra dirigée le long d’un mur. Touchez ce mur sur le plan : 1) près de vous');
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Calage sur un mur'),
      h('div', { class: 'sheet-sub' }, 'Gardez la caméra alignée avec le mur pendant les deux touches.'),
      h('button', { class: 'btn ghost block', onclick: () => closeSheet() }, 'Annuler')), { modal: false, onClose: () => { mode = 'normal'; wallPts = []; drawOverlay(); setHint('Touchez la pièce où vous êtes'); } });
  }
  async function wallTap(x, y) {
    wallPts.push({ x, y }); drawOverlay();
    if (wallPts.length === 1) return setHint('2) Touchez maintenant un point plus loin sur le même mur, dans la direction visée');
    if (Compass.heading == null) { wallPts = []; drawOverlay(); return toast('Boussole indisponible : recommencez'); }
    const [a, b] = wallPts;
    const wall = norm((Math.atan2(b.x - a.x, -(b.y - a.y)) * 180) / Math.PI);
    level.northOffset = norm(wall - Compass.heading);
    await DB.put('levels', level);
    sheetOnClose = null; closeSheet(); mode = 'normal'; wallPts = [];
    setHint('Touchez la pièce où vous êtes'); drawOverlay(); updateHud();
    toast('Plan calé ✔');
  }
  function northStart() {
    const deg = h('div', { class: 'deg' });
    let val = level.northOffset != null ? norm(-level.northOffset) : 0;
    const dial = makeDial(val, (a) => { val = a; deg.textContent = Math.round(a) + '°'; }, V.rot);
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Nord du plan'),
      h('div', { class: 'sheet-sub' }, 'Orientez la flèche comme la flèche du nord dessinée sur le plan.'),
      h('div', { class: 'dial-wrap' }, dial.el, h('div', { class: 'dial-info' }, deg)),
      h('button', { class: 'btn primary block', onclick: async () => { level.northOffset = norm(val); await DB.put('levels', level); closeSheet(); updateHud(); toast('Nord enregistré ✔'); } }, 'Valider')));
  }

  /* -- Liste des points -- */
  function listPoints() {
    const rows = points.slice().sort((a, b) => a.num - b.num).map((p) => h('div', { class: 'card tap', style: `border-left-color:${TYPES[p.type].color}`, onclick: () => { focusPoint(p); openPoint(p); } },
      h('div', { class: 'grow' }, h('div', { class: 'name' }, `${p.num}. ${p.room || 'Pièce sans nom'}`), h('div', { class: 'meta' }, `${TYPES[p.type].label}${p.note ? ' · ' + p.note.slice(0, 50) : ''}`))));
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, `Points du niveau (${points.length})`),
      h('div', { class: 'legend' }, ...Object.values(TYPES).map((t) => h('span', {}, h('i', { style: `background:${t.color}` }), t.short))),
      rows.length ? rows : h('p', { class: 'muted' }, 'Aucun point pour l’instant.')));
  }
  function focusPoint(p) {
    const vw = viewport.clientWidth, vh = viewport.clientHeight;
    V.z = Math.max(V.z, 0.6);
    const r = (V.rot * Math.PI) / 180, x = p.x * k, y = p.y * k;
    V.x = vw / 2 - V.z * (x * Math.cos(r) - y * Math.sin(r));
    V.y = vh * 0.3 - V.z * (x * Math.sin(r) + y * Math.cos(r));
    apply();
  }

  // Boutons
  btnFit.onclick = () => { follow = false; updateHud(); fit(); };
  btnList.onclick = listPoints;
  btnCal.onclick = calibrate;
  btnCompass.onclick = async () => {
    if (Compass.active) { Compass.stop(); follow = false; updateHud(); return; }
    try { await Compass.start(); toast(level.northOffset == null ? 'Boussole activée — pensez à caler le plan' : 'Boussole activée'); } catch (e) { toast(e.message); }
    updateHud();
  };
  btnFollow.onclick = async () => {
    if (!follow) {
      if (!Compass.active) { try { await Compass.start(); } catch (e) { return toast(e.message); } }
      if (level.northOffset == null) { updateHud(); return toast('Calez d’abord le plan'); }
      follow = true;
    } else { follow = false; rotateAroundCenter(0); }
    updateHud();
  };
  let raf = 0;
  const compassSub = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0; updateHud();
      if (follow) { const a = headingToPlan(level); if (a != null) rotateAroundCenter(-a); }
    });
  };
  Compass.subs.add(compassSub);
  // Rotation du téléphone / changement de taille : on garde le même endroit du plan au centre de l'écran
  let lastW = viewport.clientWidth, lastH = viewport.clientHeight;
  const onResize = () => {
    const w = viewport.clientWidth, h2 = viewport.clientHeight;
    V.x += (w - lastW) / 2; V.y += (h2 - lastH) / 2;
    lastW = w; lastH = h2;
    apply();
  };
  window.addEventListener('resize', onResize);
  app.cleanup = () => { Compass.subs.delete(compassSub); window.removeEventListener('resize', onResize); };

  updateHud();
  fit();
}

/* ========================================================================
 * EXPORT : ZIP (photos classées par niveau / pièce) + PDF annoté + CSV
 * ===================================================================== */
const winAnsi = (t) => (t || '').replace(/[’‘]/g, "'").replace(/[“”«»]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
  .replace(/[^\x20-\x7E\xA0-\xFF€œŒ\n]/g, '');
function hexRgb(hex) { const n = parseInt(hex.slice(1), 16); return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); }
function wrap(text, font, size, maxW) {
  const out = [];
  for (const para of winAnsi(text).split('\n')) {
    let line = '';
    for (const w of para.split(' ')) {
      const t = line ? line + ' ' + w : w;
      if (font.widthOfTextAtSize(t, size) > maxW && line) { out.push(line); line = w; } else line = t;
    }
    out.push(line);
  }
  return out;
}

async function buildData(project) {
  const levels = (await DB.by('levels', 'projectId', project.id)).sort((a, b) => a.order - b.order);
  const out = [];
  for (const l of levels) {
    const pts = (await DB.by('points', 'levelId', l.id)).sort((a, b) => a.num - b.num);
    for (const p of pts) p.media = (await DB.by('media', 'pointId', p.id)).sort((a, b) => a.createdAt - b.createdAt);
    out.push({ level: l, points: pts });
  }
  return out;
}

async function buildPdf(project, data) {
  const { PDFDocument, StandardFonts, rgb, degrees } = PDFLib;
  const out = await PDFDocument.create();
  out.setTitle(winAnsi(`${project.name} - Relevé photo`)); out.setAuthor('INSET'); out.setCreator('INSET Relevés');
  const font = await out.embedFont(StandardFonts.Helvetica);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);
  const srcCache = new Map();
  // Thème INSET : encre noire, jaune INSET, gris chaud ; logo en tête de chaque fiche
  const ink = hexRgb(UI.ink), yellow = hexRgb(UI.yellow), yellowDark = hexRgb('#F5D400'), yellowTint = hexRgb('#FFF9CC'),
    white = rgb(1, 1, 1), grey = hexRgb(UI.gray);
  let logo = null;
  try { logo = await out.embedPng(await (await fetch('logo-inset.png')).arrayBuffer()); } catch (e) { console.warn('logo', e); }

  // 1) Plans annotés
  for (const { level, points } of data) {
    if (!srcCache.has(level.fileId)) srcCache.set(level.fileId, await PDFDocument.load((await DB.get('files', level.fileId)).data.slice(0), { ignoreEncryption: true }));
    const [page] = await out.copyPages(srcCache.get(level.fileId), [level.page - 1]);
    out.addPage(page);
    const doc = await getPdf(level.fileId);
    const vp = (await doc.getPage(level.page)).getViewport({ scale: 1 });
    const rot = page.getRotation().angle || 0;
    const S = Math.max(level.w, level.h) / 140; // taille des marqueurs
    for (const p of points) {
      const color = hexRgb(TYPES[p.type].color);
      const [x, y] = vp.convertToPdfPoint(p.x, p.y);
      if (p.dir != null) {
        const a = (p.dir * Math.PI) / 180, L = S * 3.6, ux = Math.sin(a), uy = -Math.cos(a), nx = -uy, ny = ux;
        const Tx = p.x + ux * L, Ty = p.y + uy * L;
        const [tx, ty] = vp.convertToPdfPoint(Tx, Ty);
        const [lx, ly] = vp.convertToPdfPoint(Tx - ux * S * 1.3 + nx * S * 0.8, Ty - uy * S * 1.3 + ny * S * 0.8);
        const [rx, ry] = vp.convertToPdfPoint(Tx - ux * S * 1.3 - nx * S * 0.8, Ty - uy * S * 1.3 - ny * S * 0.8);
        page.drawLine({ start: { x, y }, end: { x: tx, y: ty }, thickness: S * 0.28, color });
        page.drawLine({ start: { x: tx, y: ty }, end: { x: lx, y: ly }, thickness: S * 0.28, color });
        page.drawLine({ start: { x: tx, y: ty }, end: { x: rx, y: ry }, thickness: S * 0.28, color });
      }
      page.drawCircle({ x, y, size: S, color, borderColor: white, borderWidth: S * 0.15 });
      const label = String(p.num), fs = S * (label.length > 2 ? 0.85 : 1.05), tw = bold.widthOfTextAtSize(label, fs);
      // centrage du numéro en tenant compte d'une éventuelle rotation de page
      const r = (rot * Math.PI) / 180, cx = -tw / 2, cy = -fs * 0.36;
      page.drawText(label, { x: x + cx * Math.cos(r) - cy * Math.sin(r), y: y + cx * Math.sin(r) + cy * Math.cos(r), size: fs, font: bold, color: white, rotate: degrees(rot) });
    }
  }

  // 2) Fiches par point (A4 portrait)
  const W = 595.28, H = 841.89, M = 40;
  const header = (pg, title, sub) => {
    let tx = M;
    if (logo) {
      const lh = 34, lw = (logo.width / logo.height) * lh;
      pg.drawImage(logo, { x: M, y: H - 26 - lh, width: lw, height: lh });
      tx = M + lw + 16;
    }
    const maxW = W - M - tx;
    const fit = (t, f, s) => { // coupe le texte trop long et termine par « ... »
      t = winAnsi(t); if (f.widthOfTextAtSize(t, s) <= maxW) return t;
      while (t.length > 1 && f.widthOfTextAtSize(t + '...', s) > maxW) t = t.slice(0, -1);
      return t.trimEnd() + '...';
    };
    pg.drawText(fit(title, bold, 15), { x: tx, y: H - 42, size: 15, font: bold, color: ink });
    pg.drawText(fit(sub, font, 9.5), { x: tx, y: H - 57, size: 9.5, font, color: grey });
    pg.drawRectangle({ x: M, y: H - 74, width: W - 2 * M, height: 3, color: yellow });
    pg.drawRectangle({ x: M, y: 34, width: W - 2 * M, height: 0.6, color: rgb(0.87, 0.86, 0.81) });
    pg.drawText('BET INSET', { x: M, y: 22, size: 9, font: bold, color: ink });
    pg.drawText(winAnsi(project.name).slice(0, 70), { x: W - M - font.widthOfTextAtSize(winAnsi(project.name).slice(0, 70), 9), y: 22, size: 9, font, color: grey });
  };
  for (const { level, points } of data) {
    for (const p of points) {
      let pg = out.addPage([W, H]);
      header(pg, `Point ${p.num} - ${p.room || 'Pièce sans nom'}`, `${level.name}  |  ${TYPES[p.type].label}  |  ${fmtDate(p.createdAt)}${p.dir != null ? `  |  direction ${Math.round(p.dir)}° sur le plan` : ''}`);
      let yy = H - 100;
      if (p.note) {
        const lines = wrap(p.note, font, 11, W - 2 * M - 20);
        const bh = lines.length * 15 + 16;
        pg.drawRectangle({ x: M, y: yy - bh, width: W - 2 * M, height: bh, color: yellowTint });
        pg.drawRectangle({ x: M, y: yy - bh, width: 4, height: bh, color: yellowDark });
        lines.forEach((ln, i) => pg.drawText(ln, { x: M + 14, y: yy - 20 - i * 15, size: 11, font, color: ink }));
        yy -= bh + 16;
      }
      const photos = p.media.filter((m) => m.kind === 'photo');
      const videos = p.media.filter((m) => m.kind === 'video');
      if (videos.length) {
        pg.drawText(winAnsi(`Vidéo${videos.length > 1 ? 's' : ''} : ${videos.map((v, i) => mediaName(level, p, v, p.media.indexOf(v))).join(', ')}`).slice(0, 120), { x: M, y: yy - 12, size: 10, font, color: grey });
        yy -= 26;
      }
      const colW = (W - 2 * M - 14) / 2;
      let col = 0, rowH = 0;
      for (const m of photos) {
        let img;
        try { img = await out.embedJpg(await (m.thumb || m.blob).arrayBuffer()); } catch { try { img = await out.embedPng(await m.blob.arrayBuffer()); } catch { continue; } }
        const sc = Math.min(colW / img.width, 300 / img.height);
        const w = img.width * sc, hh = img.height * sc;
        if (yy - hh - 18 < 40) { pg = out.addPage([W, H]); header(pg, `Point ${p.num} - ${p.room || 'Pièce sans nom'} (suite)`, level.name); yy = H - 100; col = 0; rowH = 0; }
        const x0 = M + col * (colW + 14);
        pg.drawImage(img, { x: x0, y: yy - hh, width: w, height: hh });
        pg.drawText(winAnsi(mediaName(level, p, m, p.media.indexOf(m))), { x: x0, y: yy - hh - 12, size: 8, font, color: grey });
        rowH = Math.max(rowH, hh + 22);
        if (++col === 2) { col = 0; yy -= rowH; rowH = 0; }
      }
    }
  }
  return out.save();
}

function mediaName(level, p, m, idx) {
  const ext = m.kind === 'video' ? (/(webm)/.test(m.type) ? 'webm' : (/quicktime/.test(m.type) ? 'mov' : 'mp4')) : (/png/.test(m.type) ? 'png' : (/heic/.test(m.type) ? 'heic' : 'jpg'));
  return `${pad(p.num)}_${safe(p.room || 'Sans_piece')}_${safe(TYPES[p.type].short)}_${pad(idx + 1, 2)}.${ext}`;
}

async function exportProject(project) {
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Export en cours…'), h('div', { class: 'sheet-sub', id: 'expState' }, 'Préparation des données')));
  const st = (t) => { const e = $('#expState'); if (e) e.textContent = t; };
  try {
    const data = await buildData(project);
    const zip = new JSZip();
    const root = zip.folder(safe(project.name));
    const csv = [['N°', 'Niveau', 'Pièce', 'Type', 'Direction plan (°)', 'Note', 'Fichiers', 'Date'].join(';')];
    let nMedia = 0;
    for (const { level, points } of data) {
      const lf = root.folder(safe(level.name));
      for (const p of points) {
        const rf = lf.folder(safe(p.room || 'Sans_piece'));
        const names = [];
        p.media.forEach((m, i) => {
          const n = mediaName(level, p, m, i); names.push(n);
          rf.file(n, m.blob); nMedia++;
          if (m.kind === 'video' && m.headings && m.headings.length) rf.file(n.replace(/\.\w+$/, '_boussole.csv'), '﻿Temps (s);Cap (°);Direction plan (°)\n' + m.headings.map((x) => `${(x.t / 1000).toFixed(1)};${x.cap};${x.plan ?? ''}`).join('\n'));
        });
        const q = (t) => `"${String(t ?? '').replace(/"/g, '""')}"`;
        csv.push([p.num, q(level.name), q(p.room), q(TYPES[p.type].label), p.dir != null ? Math.round(p.dir) : '', q(p.note), q(names.join(', ')), q(fmtDate(p.createdAt))].join(';'));
      }
    }
    st('Création du PDF annoté…');
    const pdfBytes = await buildPdf(project, data);
    const pdfName = `${safe(project.name)}_Releve_plans_annotes.pdf`;
    root.file(pdfName, pdfBytes);
    root.file(`${safe(project.name)}_Releve.csv`, '﻿' + csv.join('\n'));
    st(`Compression de ${nMedia} médias…`);
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => st(`Compression… ${Math.round(m.percent)} %`));
    const stamp = new Date().toISOString().slice(0, 10);
    const zipFile = new File([blob], `${safe(project.name)}_Releve_${stamp}.zip`, { type: 'application/zip' });
    const pdfFile = new File([pdfBytes], pdfName, { type: 'application/pdf' });
    const mb = (b) => (b.size / 1048576).toFixed(1).replace('.', ',') + ' Mo';
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, 'Export prêt ✔'),
      h('div', { class: 'sheet-sub' }, `${data.reduce((a, d) => a + d.points.length, 0)} points · ${nMedia} médias`),
      h('div', { class: 'choices' },
        h('button', { class: 'choice oriented', onclick: () => share(zipFile) }, h('span', { class: 'ic' }, '🗂️'), h('span', {}, h('b', {}, 'Dossier complet (ZIP)'), h('small', {}, `Photos classées par niveau et pièce + PDF + tableau · ${mb(zipFile)}`))),
        h('button', { class: 'choice center', onclick: () => share(pdfFile) }, h('span', { class: 'ic' }, '📄'), h('span', {}, h('b', {}, 'PDF annoté seul'), h('small', {}, `Plans numérotés + fiches photos · ${mb(pdfFile)}`)))),
      h('div', { class: 'note-box', style: 'margin-top:14px' }, 'Le bouton ouvre le menu de partage : choisissez Google Drive, Mail ou Enregistrer dans Fichiers. Sans réseau, Drive et Mail mettent l’envoi en attente. Pour un e-mail, préférez le PDF seul : le ZIP dépasse souvent la taille autorisée.'),
      h('button', { class: 'btn ghost block', onclick: closeSheet }, 'Fermer')));
  } catch (e) {
    console.error(e);
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Export impossible'), h('p', {}, e.message), h('button', { class: 'btn block', onclick: closeSheet }, 'Fermer')));
  }
}
async function share(f) {
  if (NATIVE) return nativeShare(f);
  try {
    if (navigator.canShare && navigator.canShare({ files: [f] })) await navigator.share({ files: [f], title: f.name });
    else download(f);
  } catch (e) { if (e.name !== 'AbortError') { toast('Partage impossible, téléchargement à la place'); download(f); } }
}
/* Appli Android : la WebView ne sait ni partager un fichier ni télécharger un lien blob.
 * On écrit le fichier dans le cache de l'appli (par morceaux, pour les gros ZIP avec vidéos),
 * puis on ouvre le menu de partage Android (Drive, Gmail, Fichiers…). */
const blobToBase64 = (b) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1] || '');
  r.onerror = () => rej(r.error);
  r.readAsDataURL(b);
});
async function nativeShare(f) {
  const { Filesystem, Share } = NativePlugins;
  if (!Filesystem || !Share) { toast('Partage indisponible dans cette version de l’appli', 4000); return; }
  const name = f.name.replace(/[\\/:*?"<>|]/g, '_');
  const CHUNK = 3 * 1024 * 1024; // multiple de 3 : chaque morceau donne un base64 sans « = » intermédiaire
  try {
    toast('Préparation du fichier…', 60000);
    for (let i = 0; i < f.size || i === 0; i += CHUNK) {
      const data = await blobToBase64(f.slice(i, i + CHUNK));
      if (i === 0) await Filesystem.writeFile({ path: name, data, directory: 'CACHE' });
      else await Filesystem.appendFile({ path: name, data, directory: 'CACHE' });
      if (f.size === 0) break;
    }
    const { uri } = await Filesystem.getUri({ path: name, directory: 'CACHE' });
    clearTimeout(toastTimer); $('#toast').hidden = true;
    await Share.share({ title: f.name, dialogTitle: 'Envoyer ' + f.name, files: [uri] });
  } catch (e) {
    clearTimeout(toastTimer); $('#toast').hidden = true;
    if (!/cancel/i.test(String(e && e.message))) { console.error(e); toast('Partage impossible : ' + (e.message || e), 5000); }
  }
}
function download(file) {
  if (NATIVE) return nativeShare(file);
  const a = h('a', { href: URL.createObjectURL(file), download: file.name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ========================================================================
 * SAUVEGARDE / OUVERTURE D'UNE AFFAIRE (transfert entre appareils)
 * Fichier ZIP contenant inset-releves.json + plans PDF + médias.
 * ===================================================================== */
const BACKUP_FORMAT = 'inset-releves-affaire';
const extOf = (m) => (m.kind === 'video' ? (/webm/.test(m.type) ? 'webm' : /quicktime/.test(m.type) ? 'mov' : 'mp4') : /png/.test(m.type) ? 'png' : /heic/.test(m.type) ? 'heic' : 'jpg');

async function saveBackup(project) {
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Sauvegarde en cours…'), h('div', { class: 'sheet-sub', id: 'bkState' }, 'Préparation')));
  const st = (t) => { const e = $('#bkState'); if (e) e.textContent = t; };
  try {
    const pr = await DB.get('projects', project.id);
    const levels = await DB.by('levels', 'projectId', pr.id);
    const zip = new JSZip();
    const meta = { format: BACKUP_FORMAT, version: 1, savedAt: Date.now(), project: pr, files: [], levels, points: [], media: [] };
    const fileIds = [...new Set(levels.map((l) => l.fileId))];
    for (const fid of fileIds) {
      const f = await DB.get('files', fid);
      meta.files.push({ id: f.id, name: f.name });
      zip.file(`plans/${f.id}.pdf`, f.data);
    }
    for (const l of levels) {
      for (const p of await DB.by('points', 'levelId', l.id)) {
        meta.points.push(p);
        for (const m of await DB.by('media', 'pointId', p.id)) {
          const { blob, thumb, ...rest } = m;
          rest.path = `medias/${m.id}.${extOf(m)}`;
          zip.file(rest.path, blob);
          if (thumb) { rest.thumbPath = `medias/${m.id}_mini.jpg`; zip.file(rest.thumbPath, thumb); }
          meta.media.push(rest);
        }
      }
    }
    zip.file('inset-releves.json', JSON.stringify(meta));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => st(`Création du fichier… ${Math.round(m.percent)} %`));
    const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', 'h');
    const file = new File([blob], `${safe(pr.name)}_Sauvegarde_${stamp}.zip`, { type: 'application/zip' });
    const mb = (file.size / 1048576).toFixed(1).replace('.', ',');
    openSheet(h('div', {},
      h('div', { class: 'sheet-title' }, 'Sauvegarde prête ✔'),
      h('div', { class: 'sheet-sub' }, `${meta.points.length} points · ${meta.media.length} médias · ${mb} Mo`),
      h('button', { class: 'btn primary block', onclick: () => share(file) }, 'Envoyer (Drive, Fichiers…)'),
      h('div', { class: 'note-box', style: 'margin-top:14px' }, 'Sur l’autre appareil : écran Affaires → « Ouvrir une affaire » → choisir ce fichier. Il sert aussi de sauvegarde de sécurité.'),
      h('button', { class: 'btn ghost block', onclick: closeSheet }, 'Fermer')));
  } catch (e) {
    console.error(e);
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Sauvegarde impossible'), h('p', {}, e.message), h('button', { class: 'btn block', onclick: closeSheet }, 'Fermer')));
  }
}

function pickBackup() {
  const inp = $('#backupInput');
  inp.onchange = async () => {
    const f = inp.files[0]; inp.value = '';
    if (f) openBackup(f);
  };
  inp.click();
}

async function openBackup(file) {
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Ouverture de l’affaire…'), h('div', { class: 'sheet-sub' }, file.name)));
  let zip, meta;
  try {
    zip = await JSZip.loadAsync(file);
    const j = zip.file('inset-releves.json');
    if (!j) throw new Error('Ce fichier n’est pas une sauvegarde INSET Relevés (utilisez « Sauvegarder », pas « Exporter »).');
    meta = JSON.parse(await j.async('string'));
    if (meta.format !== BACKUP_FORMAT) throw new Error('Format de fichier inconnu.');
  } catch (e) {
    return openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Ouverture impossible'), h('p', {}, e.message), h('button', { class: 'btn block', onclick: closeSheet }, 'Fermer')));
  }
  const existing = await DB.get('projects', meta.project.id);
  const info = `${meta.project.name} · ${meta.points.length} points · ${meta.media.length} médias · sauvegardée le ${fmtDate(meta.savedAt)}`;
  if (!existing) return doRestore(zip, meta, 'replace');
  openSheet(h('div', {},
    h('div', { class: 'sheet-title' }, 'Cette affaire existe déjà sur cet appareil'),
    h('div', { class: 'sheet-sub' }, info),
    h('div', { class: 'choices' },
      h('button', { class: 'choice oriented', onclick: () => doRestore(zip, meta, 'replace') }, h('span', { class: 'ic' }, '🔄'), h('span', {}, h('b', {}, 'Remplacer par la sauvegarde'), h('small', {}, 'La version de cet appareil est supprimée'))),
      h('button', { class: 'choice center', onclick: () => doRestore(zip, meta, 'copy') }, h('span', { class: 'ic' }, '➕'), h('span', {}, h('b', {}, 'Garder les deux'), h('small', {}, 'La sauvegarde est ajoutée comme une nouvelle affaire')))),
    h('button', { class: 'btn ghost block', style: 'margin-top:12px', onclick: closeSheet }, 'Annuler')));
}

async function doRestore(zip, meta, mode) {
  openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Import en cours…'), h('div', { class: 'sheet-sub', id: 'rsState' }, '')));
  const st = (t) => { const e = $('#rsState'); if (e) e.textContent = t; };
  try {
    const ids = new Map();
    const id = (old) => { if (mode !== 'copy') return old; if (!ids.has(old)) ids.set(old, uid()); return ids.get(old); };
    if (mode === 'replace') { const ex = await DB.get('projects', meta.project.id); if (ex) await deleteProject(ex); }
    const pr = { ...meta.project, id: id(meta.project.id) };
    if (mode === 'copy') pr.name += ' (copie)';
    await DB.put('projects', pr);
    for (const f of meta.files) {
      st('Plans…');
      const data = await zip.file(`plans/${f.id}.pdf`).async('arraybuffer');
      await DB.put('files', { id: id(f.id), name: f.name, data });
    }
    for (const l of meta.levels) await DB.put('levels', { ...l, id: id(l.id), projectId: pr.id, fileId: id(l.fileId) });
    for (const p of meta.points) await DB.put('points', { ...p, id: id(p.id), levelId: id(p.levelId), projectId: pr.id });
    let n = 0;
    for (const m of meta.media) {
      st(`Médias ${++n} / ${meta.media.length}`);
      const { path, thumbPath, ...rest } = m;
      const blob = new Blob([await zip.file(path).async('arraybuffer')], { type: m.type });
      const thumb = thumbPath && zip.file(thumbPath) ? new Blob([await zip.file(thumbPath).async('arraybuffer')], { type: 'image/jpeg' }) : null;
      await DB.put('media', { ...rest, id: id(m.id), pointId: id(m.pointId), blob, thumb });
    }
    closeSheet(); toast('Affaire ouverte ✔'); showProject(pr.id);
  } catch (e) {
    console.error(e);
    openSheet(h('div', {}, h('div', { class: 'sheet-title' }, 'Import impossible'), h('p', {}, e.message), h('button', { class: 'btn block', onclick: closeSheet }, 'Fermer')));
  }
}

/* Bouton « retour » d'Android : ferme ce qui est ouvert, sinon revient à l'écran précédent,
 * et seulement à l'accueil met l'appli en arrière-plan (au lieu de la quitter d'un coup). */
function setupNativeBackButton() {
  const { App } = NativePlugins;
  if (!App) return;
  App.addListener('backButton', () => {
    if (!$('#recorder').hidden) return $('#recCancel').click();
    if (!$('#lightbox').hidden) return $('#lightbox').click();
    if (!$('#sheet').hidden) return closeSheet();
    const back = $('#backBtn');
    if (!back.hidden && back.onclick) return back.onclick();
    App.minimizeApp();
  });
}

/* ---------- Démarrage ---------- */
(async function start() {
  try {
    await DB.open();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if (NATIVE) setupNativeBackButton();
    // Le service worker ne sert qu'à la version web : l'APK contient déjà tous les fichiers.
    if (!NATIVE && 'serviceWorker' in navigator && location.protocol !== 'file:') {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
        .then((reg) => { reg.update(); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update(); }); })
        .catch((e) => console.warn('SW', e));
      // Nouvelle version installée : on recharge une fois pour l'utiliser
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) location.reload(); });
    }
    showHome();
  } catch (e) {
    $('#screen').replaceChildren(h('div', { class: 'wrap' }, h('h2', {}, 'Erreur au démarrage'), h('p', {}, e.message)));
  }
})();
