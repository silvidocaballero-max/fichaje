'use strict';
// Fichaje personal: registro de solo-añadir con cadena de huellas SHA-256.
const VERSION = '1.0.0';
const DB_NAME = 'fichaje';
const GENESIS = '0'.repeat(64);
const FIELDS = ['seq', 'type', 'ts', 'tz', 'lat', 'lon', 'acc', 'gpsTs', 'gpsError',
  'declaredTime', 'tags', 'note', 'photoHash', 'photoOrigHash', 'ua', 'prevHash'];
const NOMBRES = {
  entrada: 'Entrada', salida: 'Salida', pausa_inicio: 'Inicio pausa', pausa_fin: 'Fin pausa',
  anotacion: 'Anotación', olvido_entrada: 'Entrada (anotada más tarde)',
  olvido_salida: 'Salida (anotada más tarde)', olvido_pausa_inicio: 'Inicio pausa (anotado más tarde)',
  olvido_pausa_fin: 'Fin pausa (anotado más tarde)'
};

const $ = (id) => document.getElementById(id);
let db;
let diasMostrados = 3;

// ---------- Base de datos (IndexedDB) ----------
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('events', { keyPath: 'seq' });
      d.createObjectStore('photos', { keyPath: 'hash' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const prom = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const store = (name, mode = 'readonly') => db.transaction(name, mode).objectStore(name);
const allEvents = () => prom(store('events').getAll());
async function lastEvent() {
  return new Promise((res, rej) => {
    const r = store('events').openCursor(null, 'prev');
    r.onsuccess = () => res(r.result ? r.result.value : null);
    r.onerror = () => rej(r.error);
  });
}
function putTx(name, values) {
  return new Promise((res, rej) => {
    const t = db.transaction(name, 'readwrite');
    const s = t.objectStore(name);
    for (const v of values) s.add(v);
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

// ---------- Huellas ----------
async function sha256(data) {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data)
    : data instanceof Blob ? await data.arrayBuffer() : data;
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function canon(e) {
  const o = {};
  for (const k of FIELDS) o[k] = e[k] === undefined ? null : e[k];
  return JSON.stringify(o);
}

// Cola para que dos registros nunca se escriban a la vez.
let cola = Promise.resolve();
function appendEvent(data, photos = []) {
  const job = cola.then(async () => {
    const last = await lastEvent();
    const now = new Date();
    const e = {
      ...data,
      seq: last ? last.seq + 1 : 1,
      ts: now.toISOString(),
      tz: -now.getTimezoneOffset(),
      ua: navigator.userAgent.slice(0, 160),
      prevHash: last ? last.hash : GENESIS
    };
    for (const k of FIELDS) if (e[k] === undefined) e[k] = null;
    e.hash = await sha256(canon(e));
    if (photos.length) await putTx('photos', photos);
    await putTx('events', [e]);
    return e;
  });
  cola = job.catch(() => {});
  return job;
}

async function verifyChain(events) {
  events = events || await allEvents();
  events.sort((a, b) => a.seq - b.seq);
  let prev = GENESIS;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.seq !== i + 1) return { ok: false, msg: `Falta el registro nº ${i + 1}` };
    if (e.prevHash !== prev) return { ok: false, msg: `Cadena rota en el registro nº ${e.seq}` };
    if (await sha256(canon(e)) !== e.hash) return { ok: false, msg: `El registro nº ${e.seq} ha sido modificado` };
    prev = e.hash;
  }
  return { ok: true, n: events.length, last: prev };
}

// ---------- GPS ----------
function getPos() {
  return new Promise((res) => {
    if (!navigator.geolocation) return res({ gpsError: 'Este móvil no da ubicación' });
    navigator.geolocation.getCurrentPosition(
      (p) => res({
        lat: +p.coords.latitude.toFixed(6), lon: +p.coords.longitude.toFixed(6),
        acc: Math.round(p.coords.accuracy), gpsTs: new Date(p.timestamp).toISOString()
      }),
      (err) => res({ gpsError: err.code === 1 ? 'Permiso de ubicación denegado' : (err.message || 'Sin señal GPS') }),
      { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 }
    );
  });
}

// ---------- Utilidades de fecha ----------
const fmtHora = (d) => d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtFecha = (d) => d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const claveDia = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtDur = (ms) => { const m = Math.round(ms / 60000); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };
const baseTipo = (t) => t.replace(/^olvido_/, '');
const horaEfectiva = (e) => new Date(e.declaredTime || e.ts);

// ---------- Aviso ----------
let avisoT;
function aviso(txt, ms = 3500) {
  const a = $('aviso'); a.textContent = txt; a.style.display = 'block';
  clearTimeout(avisoT); if (ms) avisoT = setTimeout(() => { a.style.display = 'none'; }, ms);
}

// ---------- Estado y pantalla ----------
function estadoDe(events) {
  let st = 'fuera';
  for (const e of events) {
    const t = baseTipo(e.type);
    if (t === 'entrada' || t === 'pausa_fin') st = 'trabajando';
    else if (t === 'pausa_inicio') st = 'pausa';
    else if (t === 'salida') st = 'fuera';
  }
  return st;
}

function trabajadoDia(evsDia, hastaAhora) {
  const fich = evsDia.filter((e) => e.type !== 'anotacion')
    .sort((a, b) => horaEfectiva(a) - horaEfectiva(b));
  let total = 0, desde = null;
  for (const e of fich) {
    const t = baseTipo(e.type), h = horaEfectiva(e);
    if ((t === 'entrada' || t === 'pausa_fin') && !desde) desde = h;
    else if ((t === 'salida' || t === 'pausa_inicio') && desde) { total += h - desde; desde = null; }
  }
  if (desde && hastaAhora) total += Date.now() - desde;
  return total;
}

const urlCache = new Map();
async function urlFoto(hash) {
  if (urlCache.has(hash)) return urlCache.get(hash);
  const p = await prom(store('photos').get(hash));
  const u = p ? URL.createObjectURL(p.blob) : '';
  urlCache.set(hash, u);
  return u;
}

async function render() {
  const events = (await allEvents()).sort((a, b) => a.seq - b.seq);
  const st = estadoDe(events);
  const el = $('estado');
  el.className = st;
  el.textContent = { fuera: '⚪ Fuera del trabajo', trabajando: '🟢 Trabajando', pausa: '🟠 En pausa' }[st];
  $('bEntrada').disabled = st !== 'fuera';
  $('bSalida').disabled = st === 'fuera';
  $('bPausa').disabled = st !== 'trabajando';
  $('bFinPausa').disabled = st !== 'pausa';

  const porDia = new Map();
  for (const e of events) {
    const k = claveDia(horaEfectiva(e));
    if (!porDia.has(k)) porDia.set(k, []);
    porDia.get(k).push(e);
  }
  const hoy = claveDia(new Date());
  const hoyMs = trabajadoDia(porDia.get(hoy) || [], st === 'trabajando');
  $('horasHoy').textContent = `Hoy llevas trabajado: ${fmtDur(hoyMs)}`;

  const ultima = localStorage.getItem('ultimaCopia');
  const dias = ultima ? Math.floor((Date.now() - +ultima) / 86400000) : null;
  $('avisoCopia').innerHTML = events.length === 0 ? '' : ultima
    ? (dias >= 7 ? `<span class="mal">Última copia hace ${dias} días. Haz una copia.</span>` : `Última copia hace ${dias} día(s).`)
    : '<span class="mal">Aún no has guardado ninguna copia.</span>';

  const claves = [...porDia.keys()].sort().reverse();
  const h = $('historial');
  h.innerHTML = '';
  if (!claves.length) h.innerHTML = '<p class="peq">Todavía no hay registros. Pulsa ENTRADA al llegar al trabajo.</p>';
  for (const k of claves.slice(0, diasMostrados)) {
    const evs = porDia.get(k).sort((a, b) => horaEfectiva(b) - horaEfectiva(a));
    const d = document.createElement('div');
    const [y, m, dd] = k.split('-').map(Number);
    d.innerHTML = `<div class="dia">${fmtFecha(new Date(y, m - 1, dd))} · ${fmtDur(trabajadoDia(evs, k === hoy && st === 'trabajando'))}</div>`;
    for (const e of evs) d.appendChild(await tarjeta(e));
    h.appendChild(d);
  }
  $('bMas').style.display = claves.length > diasMostrados ? 'block' : 'none';
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function tarjeta(e) {
  const div = document.createElement('div');
  div.className = 'ev ' + baseTipo(e.type);
  const reg = new Date(e.ts);
  let html = `<div class="t">${esc(fmtHora(horaEfectiva(e)))} · ${esc(NOMBRES[e.type] || e.type)}</div>`;
  if (e.declaredTime) html += `<div class="m">Anotado el ${esc(reg.toLocaleString('es-ES'))}</div>`;
  if (e.tags) {
    const t = [];
    if (e.tags.lugar) t.push(`Lugar: ${esc(e.tags.lugar)}`);
    if (e.tags.descanso) t.push(`Descanso: ${esc(e.tags.descanso)}`);
    if (e.tags.comidaEmpresa) t.push(`Comida pagada por la empresa: ${esc(e.tags.comidaEmpresa)}`);
    if (t.length) html += `<div>${t.join(' · ')}</div>`;
  }
  if (e.note) html += `<div>${esc(e.note)}</div>`;
  if (e.lat != null) {
    html += `<div class="m"><a href="https://maps.google.com/?q=${e.lat},${e.lon}" target="_blank" rel="noopener">📍 ${e.lat}, ${e.lon}</a> (±${e.acc} m)</div>`;
  } else if (e.gpsError) {
    html += `<div class="m">📍 Sin ubicación: ${esc(e.gpsError)}</div>`;
  }
  html += `<div class="m">Nº ${e.seq} · huella ${e.hash.slice(0, 12)}…</div>`;
  div.innerHTML = html;
  if (e.photoHash) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = await urlFoto(e.photoHash);
    div.appendChild(img);
  }
  return div;
}

// ---------- Fichajes ----------
let ocupado = false;
async function fichar(tipo) {
  if (ocupado) return;
  ocupado = true;
  aviso('Obteniendo ubicación GPS…', 0);
  try {
    const pos = await getPos();
    const e = await appendEvent({ type: tipo, ...pos });
    aviso(`${NOMBRES[tipo]} guardada a las ${fmtHora(new Date(e.ts))}` + (pos.gpsError ? ` (sin GPS: ${pos.gpsError})` : ''));
    await render();
  } catch (err) {
    aviso('Error al guardar: ' + err.message, 6000);
  } finally { ocupado = false; }
}

// ---------- Fotos ----------
let fotoOriginal = null;

async function estamparFoto(file, lineas) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { bmp = await createImageBitmap(file); }
  const max = 1600;
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const fs = Math.max(16, Math.round(w / 38));
  const lh = Math.round(fs * 1.3), pad = Math.round(fs * 0.6);
  const banda = lineas.length * lh + pad * 2;
  const c = document.createElement('canvas');
  c.width = w; c.height = h + banda;
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0, w, h);
  ctx.fillStyle = '#000'; ctx.fillRect(0, h, w, banda);
  ctx.fillStyle = '#fff'; ctx.font = `${fs}px sans-serif`; ctx.textBaseline = 'top';
  lineas.forEach((l, i) => ctx.fillText(l, pad, h + pad + i * lh, w - pad * 2));
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.88));
}

function abrirFoto() {
  fotoOriginal = null;
  $('previa').style.display = 'none';
  $('previa').removeAttribute('src');
  for (const id of ['sLugar', 'sDescanso', 'sComida']) $(id).value = '';
  $('tLugar').value = ''; $('tNota').value = '';
  $('dFoto').showModal();
}

async function guardarFoto() {
  if (ocupado) return;
  const lugar = [$('sLugar').value, $('tLugar').value.trim()].filter(Boolean).join(' – ');
  const tags = { lugar: lugar || null, descanso: $('sDescanso').value || null, comidaEmpresa: $('sComida').value || null };
  const note = $('tNota').value.trim() || null;
  if (!fotoOriginal && !lugar && !tags.descanso && !tags.comidaEmpresa && !note) {
    aviso('Haz una foto o rellena algún dato.'); return;
  }
  ocupado = true;
  $('bGuardarFoto').disabled = true;
  aviso('Obteniendo ubicación GPS…', 0);
  try {
    const pos = await getPos();
    const photos = [];
    let photoHash = null, photoOrigHash = null;
    if (fotoOriginal) {
      const ahora = new Date();
      const lineas = [
        `${fmtFecha(ahora)}  ${fmtHora(ahora)}`,
        pos.lat != null ? `GPS: ${pos.lat}, ${pos.lon} (±${pos.acc} m)` : `GPS: ${pos.gpsError}`
      ];
      if (lugar) lineas.push(`Lugar: ${lugar}`);
      const t2 = [];
      if (tags.descanso) t2.push(`Descanso: ${tags.descanso}`);
      if (tags.comidaEmpresa) t2.push(`Comida empresa: ${tags.comidaEmpresa}`);
      if (t2.length) lineas.push(t2.join('   '));
      const estampada = await estamparFoto(fotoOriginal, lineas);
      photoOrigHash = await sha256(fotoOriginal);
      photoHash = await sha256(estampada);
      photos.push({ hash: photoOrigHash, kind: 'original', type: fotoOriginal.type || 'image/jpeg', blob: fotoOriginal });
      if (photoHash !== photoOrigHash) photos.push({ hash: photoHash, kind: 'estampada', type: 'image/jpeg', blob: estampada });
    }
    await appendEvent({ type: 'anotacion', ...pos, tags, note, photoHash, photoOrigHash }, photos);
    $('dFoto').close();
    aviso('Guardado' + (pos.gpsError ? ` (sin GPS: ${pos.gpsError})` : ''));
    await render();
  } catch (err) {
    aviso('Error al guardar: ' + err.message, 6000);
  } finally { ocupado = false; $('bGuardarFoto').disabled = false; }
}

// ---------- Olvidos ----------
function abrirOlvido() {
  const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
  $('tOlvHora').value = d.toISOString().slice(0, 16);
  $('tOlvNota').value = '';
  $('dOlvido').showModal();
}
async function guardarOlvido() {
  if (ocupado) return;
  const v = $('tOlvHora').value;
  if (!v) { aviso('Indica la hora.'); return; }
  const declared = new Date(v);
  if (declared > new Date()) { aviso('La hora no puede ser futura.'); return; }
  ocupado = true;
  aviso('Obteniendo ubicación GPS…', 0);
  try {
    const pos = await getPos();
    await appendEvent({ type: 'olvido_' + $('sOlvTipo').value, ...pos, declaredTime: declared.toISOString(), note: $('tOlvNota').value.trim() || null });
    $('dOlvido').close();
    aviso('Guardado como anotado más tarde');
    await render();
  } catch (err) { aviso('Error: ' + err.message, 6000); } finally { ocupado = false; }
}

// ---------- ZIP (sin compresión) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function crearZip(files) {
  const enc = new TextEncoder();
  const partes = [], central = [];
  let offset = 0;
  const d = new Date();
  const dosT = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosD = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = enc.encode(f.name), data = f.data, crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, dosT, true); lh.setUint16(12, dosD, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    partes.push(lh.buffer, name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, dosT, true); ch.setUint16(14, dosD, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const csize = central.reduce((s, p) => s + (p.byteLength || p.length), 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, csize, true); end.setUint32(16, offset, true);
  return new Blob([...partes, ...central, end.buffer], { type: 'application/zip' });
}

function leerZip(buf) {
  const dv = new DataView(buf), dec = new TextDecoder(), out = {};
  let p = 0;
  while (p + 30 <= buf.byteLength && dv.getUint32(p, true) === 0x04034b50) {
    const size = dv.getUint32(p + 18, true), nl = dv.getUint16(p + 26, true), xl = dv.getUint16(p + 28, true);
    const name = dec.decode(new Uint8Array(buf, p + 30, nl));
    const start = p + 30 + nl + xl;
    out[name] = new Uint8Array(buf.slice(start, start + size));
    p = start + size;
  }
  return out;
}

// ---------- Exportar / restaurar ----------
function csvDe(events) {
  const cols = ['seq', 'fecha_hora_registro', 'fecha_hora_efectiva', 'tipo', 'latitud', 'longitud', 'precision_m',
    'lugar', 'descanso', 'comida_empresa', 'nota', 'foto', 'huella'];
  const q = (v) => v == null ? '' : `"${String(v).replace(/"/g, '""')}"`;
  const filas = events.map((e) => [e.seq, new Date(e.ts).toLocaleString('es-ES'), horaEfectiva(e).toLocaleString('es-ES'),
    NOMBRES[e.type] || e.type, e.lat, e.lon, e.acc, e.tags?.lugar, e.tags?.descanso, e.tags?.comidaEmpresa,
    e.note, e.photoHash ? `fotos/${e.photoHash}.jpg` : '', e.hash].map(q).join(';'));
  return '\uFEFF' + cols.join(';') + '\r\n' + filas.join('\r\n');
}

async function exportar() {
  if (ocupado) return;
  ocupado = true;
  aviso('Preparando copia…', 0);
  try {
    const events = (await allEvents()).sort((a, b) => a.seq - b.seq);
    if (!events.length) { aviso('Todavía no hay nada que copiar.'); return; }
    const v = await verifyChain(events);
    const photos = await prom(store('photos').getAll());
    const enc = new TextEncoder();
    const files = [];
    const meta = { app: 'Fichaje personal', version: VERSION, exportado: new Date().toISOString(), registros: events.length, cadenaCorrecta: v.ok, huellaFinal: v.last || null };
    files.push({ name: 'registro.json', data: enc.encode(JSON.stringify({ meta, events }, null, 1)) });
    files.push({ name: 'registro.csv', data: enc.encode(csvDe(events)) });
    files.push({ name: 'LEEME.txt', data: enc.encode(
      'Copia del registro de fichajes.\r\n' +
      'registro.csv: se abre con Excel o Google Sheets.\r\n' +
      'registro.json: datos completos con la huella SHA-256 de cada registro, encadenada con la anterior.\r\n' +
      'fotos/: fotos con fecha, hora y GPS impresos. originales/: fotos tal como salieron de la cámara.\r\n' +
      'El nombre de cada foto es su huella SHA-256, que también figura en el registro.\r\n' +
      `Huella final de la cadena: ${v.last}\r\n`) });
    for (const p of photos) {
      files.push({ name: `${p.kind === 'original' ? 'originales' : 'fotos'}/${p.hash}.jpg`, data: new Uint8Array(await p.blob.arrayBuffer()) });
    }
    const zip = crearZip(files);
    const nombre = `fichaje-copia-${claveDia(new Date())}.zip`;
    const file = new File([zip], nombre, { type: 'application/zip' });
    let compartido = false;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: nombre }); compartido = true; }
      catch (err) { if (err.name === 'AbortError') { aviso('Copia cancelada'); return; } }
    }
    if (!compartido) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(zip); a.download = nombre;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    localStorage.setItem('ultimaCopia', String(Date.now()));
    aviso(compartido ? 'Copia lista. Elige Google Drive para guardarla.' : 'Copia descargada en «Descargas». Súbela a Google Drive.', 6000);
    await render();
  } catch (err) {
    aviso('Error al hacer la copia: ' + err.message, 6000);
  } finally { ocupado = false; }
}

async function restaurar(file) {
  try {
    if ((await allEvents()).length) { aviso('Solo se puede recuperar una copia en un móvil sin registros.', 6000); return; }
    const z = leerZip(await file.arrayBuffer());
    if (!z['registro.json']) { aviso('Ese archivo no es una copia de esta app.', 6000); return; }
    const { events } = JSON.parse(new TextDecoder().decode(z['registro.json']));
    const v = await verifyChain(events);
    if (!v.ok) { aviso('La copia no pasa la comprobación: ' + v.msg, 8000); return; }
    const photos = [];
    for (const [name, data] of Object.entries(z)) {
      const m = name.match(/^(fotos|originales)\/([0-9a-f]{64})\.jpg$/);
      if (!m) continue;
      if (await sha256(data) !== m[2]) { aviso('Una foto de la copia está alterada: ' + name, 8000); return; }
      photos.push({ hash: m[2], kind: m[1] === 'originales' ? 'original' : 'estampada', type: 'image/jpeg', blob: new Blob([data], { type: 'image/jpeg' }) });
    }
    await putTx('photos', photos);
    await putTx('events', events);
    aviso(`Recuperados ${events.length} registros y ${photos.length} fotos.`, 6000);
    await render();
  } catch (err) { aviso('Error al recuperar: ' + err.message, 8000); }
}

// ---------- Arranque ----------
function tic() {
  const d = new Date();
  $('reloj').textContent = fmtHora(d);
  $('fecha').textContent = fmtFecha(d);
}

async function init() {
  $('version').textContent = `Versión ${VERSION}`;
  tic(); setInterval(tic, 1000);
  db = await openDB();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  $('bEntrada').onclick = () => fichar('entrada');
  $('bSalida').onclick = () => fichar('salida');
  $('bPausa').onclick = () => fichar('pausa_inicio');
  $('bFinPausa').onclick = () => fichar('pausa_fin');
  $('bFoto').onclick = abrirFoto;
  $('bHacerFoto').onclick = () => $('fFoto').click();
  $('fFoto').onchange = (ev) => {
    const f = ev.target.files[0]; ev.target.value = '';
    if (!f) return;
    fotoOriginal = f;
    $('previa').src = URL.createObjectURL(f); $('previa').style.display = 'block';
  };
  $('bCancelarFoto').onclick = () => $('dFoto').close();
  $('bGuardarFoto').onclick = guardarFoto;
  $('bOlvido').onclick = abrirOlvido;
  $('bCancelarOlv').onclick = () => $('dOlvido').close();
  $('bGuardarOlv').onclick = guardarOlvido;
  $('bMas').onclick = () => { diasMostrados += 7; render(); };
  $('bVerificar').onclick = async () => {
    const v = await verifyChain();
    $('resVerif').innerHTML = v.ok
      ? `<span class="ok">✔ Registro íntegro.</span> ${v.n} registros. Huella final: ${v.n ? v.last.slice(0, 16) + '…' : '—'}`
      : `<span class="mal">✘ ${esc(v.msg)}</span>`;
  };
  $('bExportar').onclick = exportar;
  $('bRestaurar').onclick = () => $('fRestaurar').click();
  $('fRestaurar').onchange = (ev) => { const f = ev.target.files[0]; ev.target.value = ''; if (f) restaurar(f); };
  setInterval(() => { if ($('estado').className === 'trabajando') render(); }, 60000);
  await render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init().catch((err) => aviso('No se pudo iniciar: ' + err.message, 0));
