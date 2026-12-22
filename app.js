'use strict';
// Fichaje personal: registro de solo-añadir con cadena de huellas SHA-256.
const VERSION = '1.3.0';
const DB_NAME = 'fichaje';
const GENESIS = '0'.repeat(64);
const FIELDS = ['seq', 'type', 'ts', 'tz', 'lat', 'lon', 'acc', 'gpsTs', 'gpsError',
  'declaredTime', 'tags', 'note', 'photoHash', 'photoOrigHash', 'ua', 'prevHash'];
const NOMBRES = {
  entrada: 'Entrada', salida: 'Salida', pausa_inicio: 'Inicio pausa', pausa_fin: 'Fin pausa',
  anotacion: 'Anotación', olvido_entrada: 'Entrada (anotada más tarde)',
  olvido_salida: 'Salida (anotada más tarde)', olvido_pausa_inicio: 'Inicio pausa (anotado más tarde)',
  olvido_pausa_fin: 'Fin pausa (anotado más tarde)', dia: 'Día marcado en el calendario'
};

const $ = (id) => document.getElementById(id);
let db;
let diasMostrados = 3;

// ---------- Base de datos (IndexedDB) ----------
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 2);
    r.onupgradeneeded = (ev) => {
      // Solo se crean almacenes nuevos: los registros existentes no se tocan.
      const d = r.result;
      if (ev.oldVersion < 1) {
        d.createObjectStore('events', { keyPath: 'seq' });
        d.createObjectStore('photos', { keyPath: 'hash' });
      }
      if (ev.oldVersion < 2) d.createObjectStore('ajustes', { keyPath: 'id' });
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
  marcas = leerMarcas(events);
  for (const e of events.filter(esFichaje)) {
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
    h.appendChild(await tarjetaDia(k, evs, k === hoy ? st : null));
  }
  $('bMas').style.display = claves.length > diasMostrados ? 'block' : 'none';
  pintarMeses(porDia);
  diasFichados = new Set([...porDia].filter(([, evs]) => evs.some((e) => baseTipo(e.type) === 'entrada')).map(([k]) => k));
  pintarCalendario();
}


// ---------- Calendario: festivos, vacaciones y otros días ----------
// Festivos oficiales de Cataluña (Generalitat) y locales de Palau-solità i Plegamans (Ajuntament).
const FESTIVOS = {
  '2026-01-01': 'Año Nuevo', '2026-01-06': 'Reyes', '2026-04-03': 'Viernes Santo', '2026-04-06': 'Lunes de Pascua',
  '2026-05-01': 'Fiesta del Trabajo', '2026-05-25': 'Segunda Pascua (fiesta local)', '2026-06-24': 'San Juan',
  '2026-08-15': 'La Asunción', '2026-08-31': 'Fiesta local de Palau-solità i Plegamans', '2026-09-11': 'Diada de Cataluña',
  '2026-10-12': 'Fiesta Nacional', '2026-11-01': 'Todos los Santos', '2026-12-08': 'La Inmaculada',
  '2026-12-25': 'Navidad', '2026-12-26': 'San Esteban',
  '2027-01-01': 'Año Nuevo', '2027-01-06': 'Reyes', '2027-03-26': 'Viernes Santo', '2027-03-29': 'Lunes de Pascua',
  '2027-05-01': 'Fiesta del Trabajo', '2027-05-17': 'Segunda Pascua (fiesta local)', '2027-06-24': 'San Juan',
  '2027-08-30': 'Fiesta local de Palau-solità i Plegamans', '2027-09-11': 'Diada de Cataluña', '2027-10-12': 'Fiesta Nacional',
  '2027-11-01': 'Todos los Santos', '2027-12-06': 'Día de la Constitución', '2027-12-08': 'La Inmaculada', '2027-12-25': 'Navidad',
  // Navidad según el trabajador (24, 25, 26 y 27 de diciembre).
  '2026-12-24': 'Vacaciones de Navidad', '2026-12-27': 'Vacaciones de Navidad',
  '2027-12-24': 'Vacaciones de Navidad', '2027-12-26': 'Vacaciones de Navidad', '2027-12-27': 'Vacaciones de Navidad'
};
// Calendario orientativo de la industria de la madera de Barcelona, firmado por la comisión paritaria del convenio.
// Falta confirmar si la empresa lo aplica: solo se avisa, no cambia ningún cálculo.
const VAC = 'vacaciones según el convenio', EXC = 'fiesta propuesta en el calendario del convenio';
const POR_CONFIRMAR = {
  '2026-12-28': VAC, '2026-12-29': VAC, '2026-12-30': EXC, '2026-12-31': EXC,
  '2027-01-04': EXC, '2027-01-05': EXC,
  '2027-03-22': VAC, '2027-03-23': VAC, '2027-03-24': VAC, '2027-03-25': VAC,
  '2027-06-25': EXC, '2027-10-11': EXC, '2027-12-07': EXC, '2027-12-28': VAC, '2027-12-31': EXC
};
const ANIOS_CON_FESTIVOS = [2026, 2027];
const DIAS_VERANO = 24, DIAS_LIBRES = 2;
// jornada: 'libre' = ese día no se espera trabajo (todo lo trabajado es extra);
// 'permiso' = jornada normal, pero lo que falte no cuenta como tiempo por debajo; 'normal' = jornada normal.
const CLASES = {
  vacaciones: { nombre: 'Vacaciones de verano', jornada: 'libre', cls: 'c-vac' },
  vacaciones_otras: { nombre: 'Vacaciones de Navidad o Semana Santa', jornada: 'libre', cls: 'c-vac' },
  libre: { nombre: 'Día de libre disposición', jornada: 'libre', cls: 'c-lib' },
  puente: { nombre: 'Puente', jornada: 'libre', cls: 'c-fes' },
  fiesta: { nombre: 'Fiesta dada por la empresa', jornada: 'libre', cls: 'c-fes' },
  medico: { nombre: 'Médico con mis hijos', jornada: 'permiso', cls: 'c-per' },
  permiso: { nombre: 'Otro permiso o médico propio', jornada: 'permiso', cls: 'c-per' },
  baja: { nombre: 'Baja médica', jornada: 'libre', cls: 'c-per' },
  falta: { nombre: 'Falta no justificada', jornada: 'normal', cls: 'c-fal' },
  laborable: { nombre: 'Día laborable normal', jornada: 'normal', cls: '' }
};
let marcas = new Map(); // día -> { clase, nota }

const esFichaje = (e) => e.type !== 'dia';
const fechaDe = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
function diasEntre(desde, hasta) {
  const out = [], f = fechaDe(desde);
  while (claveDia(f) <= hasta) { out.push(claveDia(f)); f.setDate(f.getDate() + 1); }
  return out;
}

// Los días se marcan con registros nuevos de la misma cadena; si un día se marca dos veces, vale el último.
function leerMarcas(events) {
  const m = new Map();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.type !== 'dia') continue;
    for (const k of diasEntre(e.tags.desde, e.tags.hasta)) {
      if (e.tags.clase === 'quitar') m.delete(k); else m.set(k, { clase: e.tags.clase, nota: e.note });
    }
  }
  return m;
}

// Qué es cada día y cuántos minutos de trabajo se esperan.
function infoDia(k) {
  const normal = JORNADA_MIN[fechaDe(k).getDay()];
  const marca = marcas.get(k);
  const c = marca && CLASES[marca.clase];
  if (c && c.jornada === 'libre') return { nombre: c.nombre, cls: c.cls, min: 0 };
  if (FESTIVOS[k] && !(marca && marca.clase === 'laborable')) return { nombre: FESTIVOS[k], cls: 'c-fes', min: 0 };
  if (c) return { nombre: c.nombre, cls: c.cls, min: normal, permiso: c.jornada === 'permiso' };
  return { nombre: null, cls: '', min: normal };
}
// Diferencia con la jornada de ese día; en un permiso lo que falta no cuenta.
function difDia(k, trabajado) {
  const i = infoDia(k), dif = trabajado - i.min * 60000;
  return i.permiso ? Math.max(0, dif) : dif;
}

let mesVisto = null; // primer día del mes que se enseña
let diasFichados = new Set();

function pintarCalendario() {
  if (!mesVisto) { const h = new Date(); mesVisto = new Date(h.getFullYear(), h.getMonth(), 1); }
  const y = mesVisto.getFullYear(), m = mesVisto.getMonth(), hoy = claveDia(new Date());
  const nom = mesVisto.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
  $('calMes').textContent = nom[0].toUpperCase() + nom.slice(1);
  const primero = [...diasFichados].sort()[0];
  let html = ['L', 'M', 'X', 'J', 'V', 'S', 'D'].map((d) => `<div class="calCab">${d}</div>`).join('');
  html += '<div></div>'.repeat((mesVisto.getDay() + 6) % 7);
  const lista = [];
  let sinFichar = 0;
  for (const k of diasEntre(claveDia(mesVisto), claveDia(new Date(y, m + 1, 0)))) {
    const d = fechaDe(k), i = infoDia(k);
    const duda = !marcas.has(k) && POR_CONFIRMAR[k];
    const falta = !i.nombre && i.min > 0 && primero && k > primero && k < hoy && !diasFichados.has(k);
    if (falta) sinFichar++;
    const cls = [i.cls || (d.getDay() % 6 === 0 ? 'c-fin' : ''), duda ? 'c-duda' : '', falta ? 'c-sin' : '', k === hoy ? 'c-hoy' : ''].join(' ');
    html += `<button class="calDia ${cls}" data-dia="${k}" aria-label="${d.getDate()}${i.nombre ? ', ' + esc(i.nombre) : ''}">${d.getDate()}${diasFichados.has(k) ? '<i></i>' : ''}</button>`;
    const nombre = i.nombre || (duda ? `Por confirmar: ${duda}` : null);
    if (!nombre) continue;
    const nota = marcas.get(k) && marcas.get(k).nota;
    const ult = lista[lista.length - 1];
    if (ult && ult.nombre === nombre && ult.nota === nota && ult.b === d.getDate() - 1) ult.b++;
    else lista.push({ a: d.getDate(), b: d.getDate(), nombre, nota, cls: i.cls || 'c-duda' });
  }
  $('calRejilla').innerHTML = html;
  $('calLista').innerHTML = lista.map((l) => `<div class="calLin"><span class="calPunto ${l.cls}"></span><b>${l.a === l.b ? l.a : `${l.a} al ${l.b}`}</b> ${esc(l.nombre)}${l.nota ? ` <span class="gris">· ${esc(l.nota)}</span>` : ''}</div>`).join('')
    + (sinFichar ? `<div class="calLin"><span class="calPunto c-sin"></span>${sinFichar} día(s) laborable(s) sin fichar ni marcar</div>` : '')
    + (ANIOS_CON_FESTIVOS.includes(y) ? '' : `<p class="peq">Los festivos de ${y} todavía no están en la app.</p>`);
  const cuenta = (clase) => [...marcas].filter(([k, v]) => v.clase === clase && k.startsWith(`${y}-`)).length;
  $('calCuentas').innerHTML = [
    ['Vacaciones de verano', `${cuenta('vacaciones')} de ${DIAS_VERANO} días`],
    ['Libre disposición', `${cuenta('libre')} de ${DIAS_LIBRES} días`],
    ['Médico con mis hijos', `${cuenta('medico')} día(s)`],
    ['Faltas no justificadas', `${cuenta('falta')} día(s)`]
  ].map(([a, b]) => `<div class="bx"><div class="lb">${a} ${y}</div><b>${b}</b></div>`).join('');
}

function abrirDia(k) {
  const i = infoDia(k);
  $('diaInfo').textContent = i.nombre ? `Ahora: ${i.nombre}` : POR_CONFIRMAR[k] && !marcas.has(k)
    ? `Por confirmar: ${POR_CONFIRMAR[k]}. Márcalo si tu empresa os lo da.` : i.min ? 'Ahora: día laborable normal' : 'Ahora: fin de semana';
  $('diaDesde').value = k; $('diaHasta').value = k;
  $('sClase').value = marcas.has(k) ? marcas.get(k).clase : '';
  $('oQuitar').hidden = !marcas.has(k);
  $('tDiaNota').value = (marcas.get(k) && marcas.get(k).nota) || '';
  $('dDia').showModal();
}

async function guardarDia() {
  if (ocupado) return;
  const desde = $('diaDesde').value, hasta = $('diaHasta').value, clase = $('sClase').value;
  if (!clase) { aviso('Elige qué tipo de día es.'); return; }
  if (!desde || !hasta || hasta < desde) { aviso('Revisa las fechas: «hasta» no puede ser antes que «desde».'); return; }
  if (diasEntre(desde, hasta).length > 366) { aviso('Son demasiados días. Revisa las fechas.'); return; }
  ocupado = true;
  try {
    await appendEvent({ type: 'dia', tags: { desde, hasta, clase }, note: $('tDiaNota').value.trim() || null });
    $('dDia').close();
    aviso('Guardado en el calendario');
    await render();
  } catch (err) { aviso('Error al guardar: ' + err.message, 6000); } finally { ocupado = false; }
}

// ---------- Horas extra por mes ----------
// Para cada día cerrado (con entrada y salida): extra = lo trabajado por encima de la jornada;
// "faltó" = lo que quedó por debajo. Se muestran por separado, sin restar uno del otro.
function balanceDia(evs, fecha) {
  const ord = [...evs].sort((a, b) => horaEfectiva(a) - horaEfectiva(b));
  const r = resumenDia(evs);
  if (!r.entrada || estadoDe(ord) !== 'fuera') return null;
  const dif = difDia(claveDia(fecha), trabajadoDia(evs, false));
  const redondeo = Math.round(dif / 60000) * 60000;
  return { extra: Math.max(0, redondeo), falta: Math.max(0, -redondeo) };
}

function pintarMeses(porDia) {
  const meses = new Map();
  for (const [k, evs] of porDia) {
    const [y, m, d] = k.split('-').map(Number);
    const b = balanceDia(evs, new Date(y, m - 1, d));
    if (!b) continue;
    const km = k.slice(0, 7);
    if (!meses.has(km)) meses.set(km, { extra: 0, falta: 0, dias: 0, diasExtra: [], diasFalta: 0 });
    const M = meses.get(km);
    M.dias++; M.extra += b.extra; M.falta += b.falta;
    if (b.extra) M.diasExtra.push([k, b.extra]);
    if (b.falta) M.diasFalta++;
  }
  const el = $('meses');
  const claves = [...meses.keys()].sort().reverse();
  if (!claves.length) { el.innerHTML = '<p class="peq">Aparecerán aquí cuando cierres tu primera jornada (entrada y salida).</p>'; return; }
  const total = claves.reduce((s, k) => s + meses.get(k).extra, 0);
  let html = `<div class="totalExtra"><div class="lb">Total acumulado</div><div class="big ambar">${total ? '+' + fmtCorta(total) : '0 min'}</div></div>`;
  claves.forEach((km, i) => {
    const M = meses.get(km);
    const [y, m] = km.split('-').map(Number);
    const nom = new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
    const lista = M.diasExtra.sort().map(([k, ms]) => {
      const [yy, mm, dd] = k.split('-').map(Number);
      const f = new Date(yy, mm - 1, dd).toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' });
      return `<div class="filaMes"><span>${f}</span><b class="ambar">+${fmtCorta(ms)}</b></div>`;
    }).join('');
    html += `<details class="mes"${i === 0 ? ' open' : ''}><summary><span>${nom[0].toUpperCase() + nom.slice(1)}</span><b class="ambar">${M.extra ? '+' + fmtCorta(M.extra) : '0 min'}</b></summary>
      <div class="peq">${M.dias} día(s) con jornada cerrada · ${M.diasExtra.length} con horas extra</div>
      ${lista}
      ${M.falta ? `<div class="peq" style="margin-top:6px">Tiempo por debajo del horario: ${fmtCorta(M.falta)} en ${M.diasFalta} día(s). No se resta de las horas extra.</div>` : ''}
    </details>`;
  });
  el.innerHTML = html;
}

// ---------- Tarjeta visual de cada día ----------
// Jornada esperada en minutos: lunes-jueves 8:00-13:30 + 14:30-17:30 (8 h 30 min), viernes 8:00-14:00 (6 h).
const JORNADA_MIN = [0, 510, 510, 510, 510, 360, 0];
const hm = (d) => d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
const fmtCorta = (ms) => { const m = Math.round(Math.abs(ms) / 60000); const h = Math.floor(m / 60); return h ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };

function resumenDia(evs) {
  const fich = evs.filter((e) => e.type !== 'anotacion').sort((a, b) => horaEfectiva(a) - horaEfectiva(b));
  const entradas = fich.filter((e) => baseTipo(e.type) === 'entrada');
  const salidas = fich.filter((e) => baseTipo(e.type) === 'salida');
  // Pausas: inicio-fin de pausa, y también los huecos entre una salida y la siguiente entrada.
  const pausas = [];
  let ini = null;
  for (const e of fich) {
    const t = baseTipo(e.type);
    if (t === 'pausa_inicio' || (t === 'salida' && e !== salidas[salidas.length - 1])) ini = e;
    else if ((t === 'pausa_fin' || t === 'entrada') && ini) { pausas.push([ini, e]); ini = null; }
  }
  if (ini && baseTipo(ini.type) === 'pausa_inicio') pausas.push([ini, null]);
  const anot = evs.filter((e) => e.type === 'anotacion').sort((a, b) => horaEfectiva(a) - horaEfectiva(b));
  const ultimoValor = (campo) => { let v = null; for (const e of anot) if (e.tags && e.tags[campo]) v = e.tags[campo]; return v; };
  return {
    entrada: entradas[0] || null,
    salida: salidas.length ? salidas[salidas.length - 1] : null,
    pausas,
    fotos: anot.filter((e) => e.photoHash),
    comida: ultimoValor('comidaEmpresa'),
    descanso: ultimoValor('descanso'),
    notas: evs.filter((e) => e.note).sort((a, b) => horaEfectiva(a) - horaEfectiva(b))
  };
}

function siNo(v, buenoEs) {
  if (!v) return '<b class="gris">Sin indicar</b>';
  const cls = v === 'Sí' ? (buenoEs === 'Sí' ? 'ok' : 'mal') : v === 'No' ? (buenoEs === 'No' ? 'ok' : 'mal') : 'ambar';
  return `<b class="${cls}">${v === 'Sí' ? '✓ ' : v === 'No' ? '✗ ' : ''}${esc(v)}</b>`;
}

function cajaHora(titulo, e, cls, vacio) {
  if (!e) return `<div class="bx"><div class="lb">${titulo}</div><div class="big gris">--:--</div><div class="lb">${vacio}</div></div>`;
  const ubic = e.lat != null ? '📍 Ubicación guardada' : '⚠️ Sin ubicación';
  const tarde = e.declaredTime ? '<div class="lb ambar">Anotada más tarde</div>' : '';
  return `<div class="bx"><div class="lb">${titulo}</div><div class="big ${cls}">${hm(horaEfectiva(e))}</div><div class="lb">${ubic}</div>${tarde}</div>`;
}

async function tarjetaDia(k, evs, estadoHoy) {
  const [y, m, dd] = k.split('-').map(Number);
  const fecha = new Date(y, m - 1, dd);
  const enCurso = estadoHoy === 'trabajando' || estadoHoy === 'pausa';
  const r = resumenDia(evs);
  const trabajado = trabajadoDia(evs, estadoHoy === 'trabajando');
  const dif = difDia(k, trabajado);
  const info = infoDia(k);
  let extra;
  if (!r.entrada) extra = '<b class="gris">—</b>';
  else if (enCurso) extra = '<b class="gris">Jornada en curso</b>';
  else if (Math.abs(dif) < 60000) extra = '<b class="ok">0 min</b>';
  else if (dif > 0) extra = `<b class="ambar">+${fmtCorta(dif)}</b>`;
  else extra = `<b class="gris">Faltan ${fmtCorta(dif)}</b>`;
  const pausasTxt = r.pausas.length
    ? r.pausas.map(([a, b]) => `<b>${hm(horaEfectiva(a))} a ${b ? hm(horaEfectiva(b)) : '…'}</b>`).join('<br>')
    : '<b class="gris">Sin pausa</b>';
  const dia = fecha.toLocaleDateString('es-ES', { weekday: 'long' });
  const div = document.createElement('div');
  div.className = 'diaCard';
  let html = `<div class="cab"><div><div class="lb">${dia[0].toUpperCase() + dia.slice(1)}</div>
      <div class="fechaG">${fecha.toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })}</div></div>
      <div style="text-align:right"><div class="lb">Trabajado</div><div class="fechaG">${fmtCorta(trabajado)}</div></div></div>
    ${info.nombre ? `<div class="etiqueta ${info.cls}">📅 ${esc(info.nombre)}</div>` : ''}
    <div class="fila2">${cajaHora('Hora de entrada', r.entrada, 'ok', 'Sin fichar')}
      ${cajaHora('Hora de salida', r.salida, 'mal', enCurso ? 'Aún trabajando' : 'Sin fichar')}</div>
    <div class="fila2"><div class="bx"><div class="lb">Pausa</div>${pausasTxt}</div>
      <div class="bx"><div class="lb">Horas extra</div>${extra}</div></div>`;
  div.innerHTML = html;
  for (const f of r.fotos) {
    const img = document.createElement('img');
    img.className = 'fotoG'; img.loading = 'lazy'; img.alt = 'Foto del trabajo';
    img.src = await urlFoto(f.photoHash);
    div.appendChild(img);
    const pie = document.createElement('div');
    pie.className = 'lb';
    pie.textContent = `📷 Foto de las ${hm(horaEfectiva(f))}` + (f.tags && f.tags.lugar ? ` · ${f.tags.lugar}` : '');
    div.appendChild(pie);
  }
  const resto = document.createElement('div');
  let h2 = `<div class="fila2"><div class="bx"><div class="lb">🍽️ Comida pagada por la empresa</div>${siNo(r.comida, 'Sí')}</div>
      <div class="bx"><div class="lb">☕ Descanso</div>${siNo(r.descanso, 'Sí')}</div></div>`;
  if (r.notas.length) {
    const varias = r.notas.length > 1;
    h2 += `<div class="bx" style="margin-top:8px"><div class="lb">💬 Cómo ha ido el día</div>${r.notas.map((e) =>
      `<div class="nota">${varias ? `<span class="lb">${hm(horaEfectiva(e))}</span> ` : ''}${esc(e.note)}</div>`).join('')}</div>`;
  }
  h2 += `<button class="b-sec bFicha" data-dia="${k}" style="width:100%;margin-top:10px">🖼️ Guardar ficha en el móvil</button>`;
  h2 += '<details class="det"><summary>Ver detalles del registro</summary><div class="detLista"></div></details>';
  resto.innerHTML = h2;
  div.appendChild(resto);
  const lista = resto.querySelector('.detLista');
  for (const e of evs) lista.appendChild(await tarjeta(e));
  resto.querySelector('.bFicha').onclick = () => guardarFichas([k]);
  return div;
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


// ---------- Fichas como imagen (carpeta "Fichaje" en el móvil) ----------
const COL = { verde: '#1e8e3e', rojo: '#c5221f', ambar: '#e37400', gris: '#5f6368', azul: '#1f3b57', tinta: '#202124', caja: '#f8f9fa', borde: '#e3e5e8' };

function envolver(ctx, texto, ancho) {
  const lineas = [];
  for (const parrafo of String(texto).split('\n')) {
    let l = '';
    for (const p of parrafo.split(' ')) {
      const prueba = l ? l + ' ' + p : p;
      if (ctx.measureText(prueba).width > ancho && l) { lineas.push(l); l = p; } else l = prueba;
    }
    lineas.push(l);
  }
  return lineas;
}

async function dibujarFicha(k, evs) {
  const W = 390, P = 14, ESC = 3, MAXH = 6000;
  const c = document.createElement('canvas');
  c.width = W * ESC; c.height = MAXH * ESC;
  const ctx = c.getContext('2d');
  ctx.scale(ESC, ESC);
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, MAXH);
  const F = (peso, tam) => { ctx.font = `${peso} ${tam}px system-ui, -apple-system, Roboto, sans-serif`; };
  const txt = (t, x, y, color = COL.tinta, peso = 400, tam = 14, alin = 'left', maxW = W - P * 2) => { F(peso, tam); ctx.fillStyle = color; ctx.textAlign = alin; ctx.textBaseline = 'top'; ctx.fillText(t, x, y, maxW); };
  const caja = (x, y, w, h) => { ctx.fillStyle = COL.caja; ctx.strokeStyle = COL.borde; ctx.lineWidth = 1; ctx.beginPath(); ctx.roundRect(x, y, w, h, 12); ctx.fill(); ctx.stroke(); };

  const [yy, mm, dd] = k.split('-').map(Number);
  const fecha = new Date(yy, mm - 1, dd);
  const r = resumenDia(evs);
  const enCurso = estadoDe([...evs].sort((a, b) => horaEfectiva(a) - horaEfectiva(b))) !== 'fuera';
  const trabajado = trabajadoDia(evs, false);
  const dif = difDia(k, trabajado);
  const info = infoDia(k);

  // Cabecera
  ctx.fillStyle = COL.azul; ctx.fillRect(0, 0, W, 34);
  txt('Fichaje personal · Ficha del día', P, 10, '#fff', 600, 13);
  let y = 46;
  const dia = fecha.toLocaleDateString('es-ES', { weekday: 'long' });
  txt(dia[0].toUpperCase() + dia.slice(1), P, y, COL.gris, 400, 12);
  txt('Trabajado', W - P, y, COL.gris, 400, 12, 'right');
  txt(fecha.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' }), P, y + 16, COL.tinta, 700, 20);
  txt(fmtCorta(trabajado), W - P, y + 16, COL.tinta, 700, 20, 'right');
  y += 50;
  if (info.nombre) { txt(`Calendario: ${info.nombre}`, P, y, COL.azul, 600, 13); y += 24; }

  const bw = (W - P * 2 - 8) / 2;
  const cajaHoraC = (x, titulo, e, color, vacio) => {
    caja(x, y, bw, 92);
    txt(titulo, x + 10, y + 9, COL.gris, 400, 12);
    txt(e ? hm(horaEfectiva(e)) : '--:--', x + 10, y + 26, e ? color : COL.gris, 700, 30);
    txt(e ? (e.lat != null ? 'Ubicación guardada' : 'Sin ubicación') : vacio, x + 10, y + 62, COL.gris, 400, 12);
    if (e && e.declaredTime) txt('Anotada más tarde', x + 10, y + 76, COL.ambar, 400, 11);
  };
  cajaHoraC(P, 'Hora de entrada', r.entrada, COL.verde, 'Sin fichar');
  cajaHoraC(P + bw + 8, 'Hora de salida', enCurso ? null : r.salida, COL.rojo, enCurso ? 'Jornada sin cerrar' : 'Sin fichar');
  y += 100;

  const lPausa = r.pausas.length ? r.pausas.map(([a, b]) => `${hm(horaEfectiva(a))} a ${b ? hm(horaEfectiva(b)) : '…'}`) : ['Sin pausa'];
  const hP = 36 + lPausa.length * 20;
  caja(P, y, bw, hP); caja(P + bw + 8, y, bw, hP);
  txt('Pausa', P + 10, y + 9, COL.gris, 400, 12);
  lPausa.forEach((l, i) => txt(l, P + 10, y + 26 + i * 20, r.pausas.length ? COL.tinta : COL.gris, 700, 16));
  txt('Horas extra', P + bw + 18, y + 9, COL.gris, 400, 12);
  let ex = ['—', COL.gris];
  if (r.entrada && !enCurso) ex = Math.abs(dif) < 60000 ? ['0 min', COL.verde] : dif > 0 ? [`+${fmtCorta(dif)}`, COL.ambar] : [`Faltan ${fmtCorta(dif)}`, COL.gris];
  else if (enCurso) ex = ['Jornada sin cerrar', COL.gris];
  txt(ex[0], P + bw + 18, y + 26, ex[1], 700, 16);
  y += hP + 8;

  for (const f of r.fotos) {
    const p = await prom(store('photos').get(f.photoHash));
    if (!p) continue;
    let bmp;
    try { bmp = await createImageBitmap(p.blob); } catch { continue; }
    const w = W - P * 2, h = Math.min(520, w * bmp.height / bmp.width);
    ctx.save(); ctx.beginPath(); ctx.roundRect(P, y + 2, w, h, 12); ctx.clip();
    const k2 = Math.max(w / bmp.width, h / bmp.height);
    ctx.drawImage(bmp, P + (w - bmp.width * k2) / 2, y + 2 + (h - bmp.height * k2) / 2, bmp.width * k2, bmp.height * k2);
    ctx.restore();
    y += h + 8;
    txt(`Foto de las ${hm(horaEfectiva(f))}` + (f.tags && f.tags.lugar ? ` · ${f.tags.lugar}` : ''), P, y, COL.gris, 400, 12);
    y += 22;
  }

  const sn = (v, x, titulo) => {
    caja(x, y, bw, 60);
    txt(titulo, x + 10, y + 9, COL.gris, 400, 12, 'left', bw - 20);
    const color = !v ? COL.gris : v === 'Sí' ? COL.verde : v === 'No' ? COL.rojo : COL.ambar;
    txt(!v ? 'Sin indicar' : (v === 'Sí' ? '✓ ' : v === 'No' ? '✗ ' : '') + v, x + 10, y + 28, color, 700, 17);
  };
  sn(r.comida, P, 'Comida pagada por la empresa');
  sn(r.descanso, P + bw + 8, 'Descanso');
  y += 68;

  if (r.notas.length) {
    F(400, 15);
    const lineas = [];
    for (const e of r.notas) {
      const pre = r.notas.length > 1 ? hm(horaEfectiva(e)) + '  ' : '';
      lineas.push(...envolver(ctx, pre + e.note, W - P * 2 - 20));
    }
    const hN = 34 + lineas.length * 20;
    caja(P, y, W - P * 2, hN);
    txt('Cómo ha ido el día', P + 10, y + 9, COL.gris, 400, 12);
    lineas.forEach((l, i) => txt(l, P + 10, y + 28 + i * 20, COL.tinta, 400, 15));
    y += hN + 8;
  }

  // Pie con datos de comprobación
  const ord = [...evs].sort((a, b) => a.seq - b.seq);
  const pie = [];
  if (r.entrada && r.entrada.lat != null) pie.push(`GPS entrada: ${r.entrada.lat}, ${r.entrada.lon} (±${r.entrada.acc} m)`);
  if (r.salida && r.salida.lat != null) pie.push(`GPS salida: ${r.salida.lat}, ${r.salida.lon} (±${r.salida.acc} m)`);
  pie.push(`Registros nº ${ord[0].seq} a ${ord[ord.length - 1].seq} · huella ${ord[ord.length - 1].hash.slice(0, 16)}…`);
  pie.push(`Imagen creada el ${new Date().toLocaleString('es-ES')}`);
  y += 4;
  pie.forEach((l, i) => txt(l, P, y + i * 15, COL.gris, 400, 11));
  y += pie.length * 15 + P;

  const out = document.createElement('canvas');
  out.width = W * ESC; out.height = Math.ceil(y * ESC);
  out.getContext('2d').drawImage(c, 0, 0);
  return new Promise((res) => out.toBlob(res, 'image/jpeg', 0.9));
}

const nombreFicha = (k) => `fichaje-${k}.jpg`;
const carpetaPosible = () => 'showDirectoryPicker' in window;

async function leerCarpeta() {
  try { return (await prom(db.transaction('ajustes').objectStore('ajustes').get('carpeta')))?.handle || null; } catch { return null; }
}
async function guardarCarpeta(handle) {
  await new Promise((res, rej) => { const t = db.transaction('ajustes', 'readwrite'); t.objectStore('ajustes').put({ id: 'carpeta', handle }); t.oncomplete = res; t.onerror = () => rej(t.error); });
}

async function elegirCarpeta() {
  try {
    const h = await window.showDirectoryPicker({ id: 'fichaje', mode: 'readwrite', startIn: 'pictures' });
    await guardarCarpeta(h);
    aviso(`Carpeta elegida: ${h.name}`);
    pintarCarpeta();
    return h;
  } catch (err) {
    if (err.name !== 'AbortError') aviso('No se pudo usar esa carpeta: ' + err.message, 6000);
    return null;
  }
}

async function pintarCarpeta() {
  const el = $('infoCarpeta'); if (!el) return;
  if (!carpetaPosible()) {
    el.textContent = 'Este móvil no deja que la app escriba en una carpeta propia. Las fichas se guardarán en «Descargas».';
    $('bCarpeta').style.display = 'none';
    return;
  }
  const h = await leerCarpeta();
  el.textContent = h ? `Las fichas se guardan en la carpeta «${h.name}».` : 'Elige (o crea) una carpeta llamada «Fichaje» y las fichas se guardarán ahí.';
  $('bCarpeta').textContent = h ? 'Cambiar carpeta' : 'Elegir carpeta';
}

async function permisoCarpeta(h, pedir) {
  const op = { mode: 'readwrite' };
  try {
    if ((await h.queryPermission(op)) === 'granted') return true;
    if (pedir && (await h.requestPermission(op)) === 'granted') return true;
  } catch { /* sin permiso */ }
  return false;
}

async function escribirFichas(dias, h) {
  const todos = await allEvents();
  marcas = leerMarcas(todos);
  const events = todos.filter(esFichaje);
  let n = 0;
  for (const k of dias) {
    const evs = events.filter((e) => claveDia(horaEfectiva(e)) === k);
    if (!evs.length) continue;
    const blob = await dibujarFicha(k, evs);
    if (h) {
      const fh = await h.getFileHandle(nombreFicha(k), { create: true });
      const w = await fh.createWritable();
      await w.write(blob); await w.close();
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = nombreFicha(k);
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      if (dias.length > 1) await new Promise((r) => setTimeout(r, 400));
    }
    n++;
  }
  return n;
}

// Se llama al pulsar un botón, así el móvil puede pedir permiso si hace falta.
async function guardarFichas(dias) {
  try {
    let h = null;
    if (carpetaPosible()) {
      h = await leerCarpeta();
      if (!h) h = await elegirCarpeta();
      else if (!(await permisoCarpeta(h, true))) h = await elegirCarpeta();
      if (!h) return;
    }
    aviso('Creando la ficha…', 0);
    const n = await escribirFichas(dias, h);
    aviso(h ? `${n === 1 ? 'Ficha guardada' : n + ' fichas guardadas'} en la carpeta «${h.name}»` : `${n === 1 ? 'Ficha guardada' : n + ' fichas guardadas'} en «Descargas»`, 5000);
  } catch (err) { aviso('No se pudo guardar la ficha: ' + err.message, 6000); }
}

// Tras la salida: solo si ya hay carpeta con permiso, sin preguntar nada.
async function guardarFichaAuto(k) {
  try {
    if (!carpetaPosible()) return;
    const h = await leerCarpeta();
    if (h && await permisoCarpeta(h, false)) await escribirFichas([k], h);
  } catch { /* se puede guardar a mano */ }
}

async function guardarTodas() {
  const dias = [...new Set((await allEvents()).filter(esFichaje).map((e) => claveDia(horaEfectiva(e))))].sort();
  if (!dias.length) { aviso('Todavía no hay fichas.'); return; }
  guardarFichas(dias);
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
    if (tipo === 'salida') guardarFichaAuto(claveDia(new Date(e.ts)));
    let extraTxt = '';
    if (tipo === 'salida') {
      const hoyK = claveDia(new Date(e.ts));
      const evsHoy = (await allEvents()).filter((x) => esFichaje(x) && claveDia(horaEfectiva(x)) === hoyK);
      const b = balanceDia(evsHoy, new Date(e.ts));
      if (b) extraTxt = b.extra ? ` · Hoy: +${fmtCorta(b.extra)} de horas extra` : b.falta ? ` · Hoy: ${fmtCorta(b.falta)} por debajo del horario` : ' · Jornada exacta';
    }
    aviso(`${NOMBRES[tipo]} guardada a las ${fmtHora(new Date(e.ts))}` + extraTxt + (pos.gpsError ? ` (sin GPS: ${pos.gpsError})` : ''), extraTxt ? 6000 : 3500);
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
    'lugar', 'descanso', 'comida_empresa', 'nota', 'foto', 'huella', 'dia_desde', 'dia_hasta', 'tipo_de_dia'];
  const q = (v) => v == null ? '' : `"${String(v).replace(/"/g, '""')}"`;
  const filas = events.map((e) => [e.seq, new Date(e.ts).toLocaleString('es-ES'), horaEfectiva(e).toLocaleString('es-ES'),
    NOMBRES[e.type] || e.type, e.lat, e.lon, e.acc, e.tags?.lugar, e.tags?.descanso, e.tags?.comidaEmpresa,
    e.note, e.photoHash ? `fotos/${e.photoHash}.jpg` : '', e.hash,
    e.tags?.desde, e.tags?.hasta, e.tags?.clase && (CLASES[e.tags.clase]?.nombre || 'Quitar la marca')].map(q).join(';'));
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
  $('sClase').innerHTML = '<option value="">Elige…</option>' + Object.entries(CLASES).map(([v, c]) => `<option value="${v}">${c.nombre}</option>`).join('')
    + '<option value="quitar" id="oQuitar">Quitar lo que marqué</option>';
  $('calRejilla').onclick = (ev) => { const b = ev.target.closest('[data-dia]'); if (b) abrirDia(b.dataset.dia); };
  $('calAntes').onclick = () => { mesVisto.setMonth(mesVisto.getMonth() - 1); pintarCalendario(); };
  $('calDespues').onclick = () => { mesVisto.setMonth(mesVisto.getMonth() + 1); pintarCalendario(); };
  $('diaDesde').onchange = () => { if ($('diaHasta').value < $('diaDesde').value) $('diaHasta').value = $('diaDesde').value; };
  $('bCancelarDia').onclick = () => $('dDia').close();
  $('bGuardarDia').onclick = guardarDia;
  $('bMas').onclick = () => { diasMostrados += 7; render(); };
  $('bVerificar').onclick = async () => {
    const v = await verifyChain();
    $('resVerif').innerHTML = v.ok
      ? `<span class="ok">✔ Registro íntegro.</span> ${v.n} registros. Huella final: ${v.n ? v.last.slice(0, 16) + '…' : '—'}`
      : `<span class="mal">✘ ${esc(v.msg)}</span>`;
  };
  $('bExportar').onclick = exportar;
  $('bCarpeta').onclick = elegirCarpeta;
  $('bTodas').onclick = guardarTodas;
  pintarCarpeta();
  $('bRestaurar').onclick = () => $('fRestaurar').click();
  $('fRestaurar').onchange = (ev) => { const f = ev.target.files[0]; ev.target.value = ''; if (f) restaurar(f); };
  setInterval(() => { if ($('estado').className === 'trabajando') render(); }, 60000);
  await render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init().catch((err) => aviso('No se pudo iniciar: ' + err.message, 0));
