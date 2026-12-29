'use strict';
{
/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const icon = id => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'i'); const u = document.createElementNS(s.namespaceURI, 'use'); u.setAttribute('href', '#' + id); s.append(u); return s; };
const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pref = { get(k, d) { try { const v = localStorage.getItem('eb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem('eb.' + k, JSON.stringify(v)); } catch {} } };
let toastT; const toast = m => { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 3800); };
const STANDALONE = !!window.EBOOK_APP;
/* The PDF engine ships beside this page, so it works on networks that block outside sites. The public copy is only a spare. */
const loadScript = src => new Promise((ok, no) => { const s = el('script'); s.src = src; s.onload = ok; s.onerror = () => { s.remove(); no(new Error('load ' + src)); }; document.head.append(s); });
const engine = (name, file, spare) => { let job = null; return () => window[name] ? Promise.resolve(window[name]) : job || (job = (async () => { const why = []; for (const dir of ['vendor/', spare]) { try { await loadScript(dir + file); if (window[name]) { if (name === 'pdfjsLib') pdfDir = dir; return window[name]; } why.push(dir === 'vendor/' ? 'A2' : 'B2'); } catch (e) { why.push(dir === 'vendor/' ? 'A1' : 'B1'); console.warn(e); } } throw new Error('โหลดส่วนประกอบของแอปไม่สำเร็จ ตรวจสอบอินเทอร์เน็ตแล้วลองเลือกไฟล์อีกครั้ง (รหัส ' + why.join(' ') + ')'); })().finally(() => job = null)); };
const enginePdf = engine('pdfjsLib', 'pdf.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/');
const needPdfLib = engine('PDFLib', 'pdf-lib.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/1.17.1/');
let pdfDir = 'vendor/';
const needPdf = async () => { const L = await enginePdf(); if (!L.GlobalWorkerOptions.workerSrc) L.GlobalWorkerOptions.workerSrc = new URL(pdfDir + 'pdf.worker.min.js', document.baseURI).href; return L; };
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const MAXUP = 32 * 1024 * 1024;

/* ---------- local store (IndexedDB, with memory fallback) ---------- */
const mem = new Map(); let memOnly = false;
const idb = new Promise(ok => { try { const r = indexedDB.open('ebook', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => { memOnly = true; ok(null); }; } catch { memOnly = true; ok(null); } });
const kv = {
  async run(mode, f) { const d = await idb; if (!d) return null; return new Promise((ok, no) => { const t = d.transaction('kv', mode), r = f(t.objectStore('kv')); if (mode === 'readonly') r.onsuccess = () => ok(r.result); else t.oncomplete = () => ok(true); t.onerror = t.onabort = () => no(t.error); }); },
  async get(k) { return (await idb) ? this.run('readonly', s => s.get(k)) : mem.get(k); },
  async put(k, v) { if (await idb) return this.run('readwrite', s => s.put(v, k)); mem.set(k, v); },
  async del(k) { if (await idb) return this.run('readwrite', s => s.delete(k)); mem.delete(k); },
  async all(p) { if (!(await idb)) return [...mem].filter(e => e[0].startsWith(p)).map(e => e[1]); return this.run('readonly', s => s.getAll(IDBKeyRange.bound(p, p + '\uffff'))); }
};

/* ---------- cloud sync: each account keeps its own private copy ---------- */
const books = new Map(); let lib = null, assets = null, downloads = null, libReady = false, pending = 0, cloudState = 'wait';
const queue = {};
const push = (key, fn, wait = 900) => { const q = queue[key] || (queue[key] = { run: Promise.resolve() }); clearTimeout(q.t); q.t = setTimeout(() => { pending++; showSync(); q.run = q.run.then(fn).catch(e => { console.warn(e); if (e && e.code === 'quota_exceeded') toast('พื้นที่ซิงก์เต็ม งานใหม่ยังเก็บในเครื่องนี้'); }).finally(() => { pending--; showSync(); }); }, wait); };
const showSync = () => { const s = $('#sync'); s.textContent = lib && libReady ? (pending ? 'กำลังซิงก์' : 'ซิงก์แล้ว') : cloudState === 'wait' ? 'กำลังเชื่อมต่อ' : 'เก็บในเครื่องนี้'; };
const strip = b => { const { b: _b, dirty, ...r } = b; return r; };
const pushBook = id => push('book/' + id, async () => { const b = books.get(id); if (!b || !lib || !libReady || !b.dirty) return; const u = b.u; await lib.doc(id).set(strip(b)); b.b = u; if (b.u === u) b.dirty = false; await kv.put('book/' + id, b); });
const saveBook = b => { b.u = Date.now(); b.dirty = true; books.set(b.id, b); kv.put('book/' + b.id, b).catch(() => toast('พื้นที่ในเครื่องไม่พอ')); pushBook(b.id); };
const upState = {};
async function uploadPdf(b) {
  if (!assets || b.asset || b.size > MAXUP || upState[b.id]) return;
  const blob = await kv.get('pdf/' + b.id); if (!blob) return;
  upState[b.id] = 'up'; drawShelf();
  try { const r = await assets.upload(new Blob([blob], { type: 'application/pdf' })); b.asset = r.id; if (books.has(b.id)) saveBook(b); else assets.delete(r.id); }
  catch (e) { console.warn(e); toast('อัปโหลด “' + b.title + '” ไม่สำเร็จ จะลองใหม่เมื่อเปิดแอปครั้งหน้า'); }
  delete upState[b.id]; upState[b.id] = b.asset ? '' : 'fail'; drawShelf();
}
async function wipe(id) {
  if (!lib || !libReady) return;
  const rec = await kv.get('del/' + id); if (!rec) return;
  const ps = await lib.doc(id).collection('ink').get();
  for (const d of ps.docs) await lib.doc(id).collection('ink').doc(d.id).delete();
  await lib.doc(id).delete();
  if (rec.asset && assets) await assets.delete(rec.asset).catch(() => {});
  await kv.del('del/' + id);
}
async function removeBook(b) {
  await kv.put('del/' + b.id, { id: b.id, asset: b.asset || null });
  books.delete(b.id); await dropLocal(b.id);
  wipe(b.id).catch(console.warn);
}
async function dropLocal(id) { await kv.del('book/' + id); await kv.del('pdf/' + id); for (const i of await kv.all('ink/' + id + '/')) await kv.del('ink/' + id + '/' + i.p); }
async function connect() {
  const c = window.claude; if (!c || !c.use) { cloudState = 'off'; return showSync(); }
  c.use('downloads').then(d => downloads = d);
  const late = setTimeout(() => { if (!libReady) { cloudState = 'off'; showSync(); } }, 10000);
  const [db, user, as] = await Promise.all([c.use('db'), c.use('user'), c.use('assets')]);
  assets = as; const me = user ? await user.id() : null;
  if (!db || !me) { cloudState = 'off'; return showSync(); }
  const gone = new Set((await kv.all('del/')).map(d => d.id));
  lib = db.collection('data/users/' + me);
  lib.onSnapshot(async snap => {
    const seen = new Set();
    for (const d of snap.docs) {
      const r = d.data(); if (!r.title) continue; seen.add(d.id);
      if (gone.has(d.id) || await kv.get('del/' + d.id)) continue;
      const l = books.get(d.id);
      if (!l || (!l.dirty && r.u > l.u) || (l.dirty && r.u > l.u && r.u !== l.b)) { const n = { ...r, id: d.id, b: r.u, dirty: false }; if (R.b && R.b.id === d.id) { Object.assign(R.b, n, { pos: R.b.pos }); books.set(d.id, R.b); } else books.set(d.id, n); kv.put('book/' + d.id, n); }
    }
    if (!snap.metadata.fromCache) {
      const first = !libReady; libReady = true; clearTimeout(late); cloudState = 'on';
      for (const b of [...books.values()]) if (!seen.has(b.id) && !b.dirty && !(R.b && R.b.id === b.id)) { books.delete(b.id); dropLocal(b.id); }
      if (first) { for (const id of gone) wipe(id).catch(console.warn); for (const b of books.values()) { if (b.dirty) pushBook(b.id); uploadPdf(b); } if (R.b) watchInk(); }
    }
    showSync(); if (view === 'library') drawLibrary();
  }, e => { console.warn(e); lib = null; cloudState = 'off'; showSync(); });
}

/* ---------- routes ---------- */
let view = 'library';
function go(v) {
  if (view === 'read' && v !== 'read' && v !== 'notes') closeBook();
  view = v; for (const n of ['library', 'add', 'read', 'notes']) $('#v-' + n).hidden = n !== v;
  document.querySelectorAll('.pop').forEach(p => p.hidden = true); $('#chat').hidden = true;
  if (location.hash.slice(1) !== v) history.replaceState(null, '', '#' + v);
  if (v === 'library') drawLibrary(); if (v === 'read') requestAnimationFrame(layout); if (v === 'notes') drawNotes();
  setTray();
}
const setTray = () => document.documentElement.style.setProperty('--tray', view === 'read' && innerWidth < 900 ? '124px' : '0px');
document.addEventListener('click', e => {
  if (e.target.closest('[data-back]')) { if (view === 'library') { const b = lastBook(); if (b) openBook(b); } else go(view === 'notes' && R.b ? 'read' : 'library'); }
  if (e.target.closest('[data-add]')) openForm();
});

/* ---------- library ---------- */
const COLORS = [['เขียวน้ำทะเล', '#0F7F8C', '#fff'], ['น้ำเงิน', '#24467A', '#fff'], ['แดง', '#C9405A', '#fff'], ['ส้ม', '#F29B38', '#12332E'], ['เขียวอ่อน', '#5BC98C', '#12332E'], ['ขาว', '#FFFFFF', '#12332E']];
let cat = 'ทั้งหมด';
const lastBook = () => [...books.values()].filter(b => b.last).sort((a, b) => b.last - a.last)[0];
function cover(b, cls) { const n = el('button', 'book ' + (cls || '')); const c = COLORS[b.color] || COLORS[0]; n.style.backgroundColor = c[1]; n.style.color = c[2]; n.setAttribute('aria-label', 'เปิด ' + b.title); if (b.useThumb && /^data:image\/jpeg;base64,[\w+/=]+$/.test(b.thumb || '')) n.style.backgroundImage = 'url(' + b.thumb + ')'; else n.append(el('b', '', b.title || 'ชื่อหนังสือ'), el('i')); return n; }
function drawLibrary() {
  const has = books.size > 0; $('#empty').hidden = has; $('#filters').hidden = !has;
  document.querySelector('#v-library [data-back]').disabled = !lastBook();
  const h = $('#hero'); h.textContent = ''; const b = lastBook();
  if (b) { const c = cover(b, 'big'); c.onclick = () => openBook(b); const t = el('div'); t.style.flex = '1'; t.append(el('p', '', 'อ่านต่อจากครั้งก่อน'), el('h2', '', b.title), el('p', '', 'หน้า ' + b.pos + ' จาก ' + b.pages)); const p = el('div', 'prog'), i = el('i'); i.style.width = 100 * b.pos / b.pages + '%'; p.append(i); const o = el('button', 'main', 'เปิดอ่านต่อ'); o.onclick = () => openBook(b); t.append(p, o); h.append(c, t); }
  const cs = $('#cats'); cs.textContent = ''; for (const n of ['ทั้งหมด', 'งาน', 'เรียนรู้', 'อ่านเล่น']) { const k = el('button', 'chip', n); k.setAttribute('aria-pressed', n === cat); k.onclick = () => { cat = n; drawLibrary(); }; cs.append(k); }
  drawShelf(); showSync();
}
function drawShelf() {
  if (view !== 'library') return; const s = $('#shelf'), q = $('#q').value.trim().toLowerCase(); s.textContent = '';
  const list = [...books.values()].filter(b => (cat === 'ทั้งหมด' || b.cat === cat) && b.title.toLowerCase().includes(q)).sort((a, b) => (b.last || b.t) - (a.last || a.t));
  for (const b of list) {
    const d = el('div', 'slot'), up = el('div', 'up'), c = cover(b); c.onclick = () => openBook(b); up.append(c);
    const m = el('div', 'meta'); if (b.useThumb) m.append(el('strong', '', b.title));
    const st = b.size > MAXUP ? 'เปิดได้เฉพาะเครื่องนี้ (ไฟล์เกิน 32 MB)' : upState[b.id] === 'up' ? 'กำลังส่งไฟล์ขึ้นบัญชี' : b.last ? 'หน้า ' + b.pos + ' จาก ' + b.pages : b.pages + ' หน้า ยังไม่ได้เปิด';
    const e = el('button', 'ed', 'แก้ไข'); e.setAttribute('aria-label', 'แก้ไข ' + b.title); e.onclick = () => openForm(b); m.append(el('p', '', st), e); d.append(up, m); s.append(d);
  }
  if (books.size && !list.length) s.append(el('p', '', 'ไม่พบหนังสือที่ตรงกับตัวกรอง'));
}
$('#q').oninput = drawShelf;

/* ---------- add / edit form ---------- */
let F = null;
const LAYS = [['auto', 'ปรับตามจอ'], ['2', 'หน้าคู่'], ['1', 'หน้าเดี่ยว']];
const seg = (box, opts, cur, pick) => { box.textContent = ''; for (const [v, n] of opts) { const b = el('button', 'chip', n); b.style.borderRadius = '10px'; b.setAttribute('aria-pressed', v === cur); b.onclick = () => pick(v); box.append(b); } };
function openForm(b) {
  F = b ? { ...b, edit: b } : { title: '', cat: 'งาน', color: 0, useThumb: false, layout: 'auto' };
  $('#addh').textContent = b ? 'แก้ไขหนังสือ' : 'แปลง PDF เป็นหนังสือ'; $('#drop').hidden = !!b; $('#fname').textContent = 'ลากไฟล์ PDF มาวาง หรือกดเลือกไฟล์';
  $('#title').value = F.title; $('#cat').value = F.cat; $('#addmsg').textContent = ''; $('#make').textContent = b ? 'บันทึก' : 'สร้างหนังสือ'; $('#del').hidden = !b; $('#del').textContent = 'ลบหนังสือเล่มนี้'; delete $('#del').dataset.sure; $('#file').value = '';
  go('add'); drawForm();
}
function drawForm() {
  const p = $('#prev'); p.textContent = ''; const c = cover(F); c.tabIndex = -1; c.setAttribute('aria-label', 'ตัวอย่างปก'); c.style.cursor = 'default'; p.append(c);
  seg($('#covs'), [[false, 'ปกสี'], [true, 'หน้าแรกของ PDF']], F.useThumb, v => { F.useThumb = v; drawForm(); });
  $('#covs').lastChild.disabled = !F.thumb; $('#colw').hidden = F.useThumb;
  seg($('#lays'), LAYS, F.layout, v => { F.layout = v; drawForm(); });
  const cs = $('#cols'); cs.textContent = ''; COLORS.forEach((k, i) => { const b = el('button'); b.style.background = k[1]; b.setAttribute('aria-label', 'สี' + k[0]); b.setAttribute('aria-pressed', i === F.color); b.onclick = () => { F.color = i; drawForm(); }; cs.append(b); });
  $('#make').disabled = !(F.edit || F.blob) || !F.title.trim();
}
$('#title').oninput = e => { F.title = e.target.value; drawForm(); };
$('#cat').onchange = e => F.cat = e.target.value;
$('#pick').onclick = () => $('#file').click();
$('#file').onchange = e => e.target.files[0] && readFile(e.target.files[0]);
const vadd = $('#v-add');
vadd.ondragover = e => { e.preventDefault(); $('#drop').classList.add('on'); }; vadd.ondragleave = () => $('#drop').classList.remove('on');
vadd.ondrop = e => { e.preventDefault(); $('#drop').classList.remove('on'); const f = e.dataTransfer.files[0]; if (f && !F.edit) readFile(f); };
const openPdf = async blob => { const L = await needPdf(); return L.getDocument({ data: await blob.arrayBuffer(), isEvalSupported: false }).promise; };
const pdfError = e => e && e.name === 'PasswordException' ? 'PDF นี้มีรหัสผ่าน กรุณาปลดรหัสก่อนแล้วเลือกใหม่' : e && e.name === 'InvalidPDFException' ? 'ไฟล์นี้ไม่ใช่ PDF ที่สมบูรณ์ ลองเลือกไฟล์อื่น' : (e && e.message) || 'เปิดไฟล์ไม่ได้';
async function readFile(file) {
  const f = F; $('#addmsg').textContent = ''; $('#fname').textContent = 'กำลังอ่าน ' + file.name;
  try {
    const pdf = await openPdf(file), p = await pdf.getPage(1), v = p.getViewport({ scale: 1 }), s = 240 / v.width, cv = el('canvas'), vp = p.getViewport({ scale: s });
    cv.width = vp.width; cv.height = vp.height; await p.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
    Object.assign(f, { blob: file, size: file.size, pages: pdf.numPages, ar: v.height / v.width, thumb: cv.toDataURL('image/jpeg', .72) }); pdf.destroy();
    if (!f.title.trim()) f.title = file.name.replace(/\.pdf$/i, '').slice(0, 80);
    if (F !== f) return; $('#title').value = f.title; $('#fname').textContent = file.name + ' · ' + f.pages + ' หน้า';
    if (file.size > MAXUP) $('#addmsg').textContent = 'ไฟล์ใหญ่กว่า 32 MB จะเปิดได้เฉพาะเครื่องนี้';
  } catch (e) { $('#fname').textContent = 'ลากไฟล์ PDF มาวาง หรือกดเลือกไฟล์'; $('#addmsg').textContent = pdfError(e); }
  drawForm();
}
async function createBook(f) {
  const b = { id: uid(), title: f.title.trim(), cat: f.cat, color: f.color, useThumb: f.useThumb, thumb: f.thumb, layout: f.layout, pages: f.pages, ar: f.ar, size: f.size, pos: 1, marks: [], asset: null, t: Date.now(), last: 0 };
  await kv.put('pdf/' + b.id, f.blob); saveBook(b); if (libReady) uploadPdf(b); return b;
}
$('#make').onclick = async () => {
  const f = F; if (f.edit) { Object.assign(f.edit, { title: f.title.trim(), cat: f.cat, color: f.color, useThumb: f.useThumb, layout: f.layout }); saveBook(f.edit); return go('library'); }
  $('#make').disabled = true;
  try { const b = await createBook(f); view = 'library'; openBook(b); } catch (e) { console.warn(e); $('#addmsg').textContent = 'บันทึกไฟล์ไม่สำเร็จ พื้นที่ในเครื่องอาจเต็ม'; $('#make').disabled = false; }
};
$('#del').onclick = async e => { const d = e.currentTarget; if (!d.dataset.sure) { d.dataset.sure = 1; d.textContent = 'กดอีกครั้งเพื่อลบถาวร รวมโน้ตทั้งหมด'; return; } await removeBook(F.edit); go('library'); toast('ลบหนังสือแล้ว'); };

/* ---------- sample book, drawn here and saved through the same path as any PDF ---------- */
$('#sample').onclick = async e => {
  const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'กำลังสร้าง';
  try {
    const L = await needPdfLib(), doc = await L.PDFDocument.create();
    await Promise.all(['400 30px Anuphan', '700 60px Anuphan'].map(f => document.fonts.load(f, 'กa')).map(p => p.catch(() => {})));
    const P = [['เริ่มอ่านและจด', 'ใน 5 หน้า', '#0F7F8C'],
      ['พลิกหน้า', 'ลากขอบกระดาษไปอีกฝั่ง|แตะริมจอเพื่อพลิกเร็ว|แตะกลางหน้าเพื่อซ่อนเมนู', '#F29B38'],
      ['เขียนด้วยปากกา', 'เลือกปากกาที่แถบลอย|แล้วเขียนลงบนหน้านี้ได้เลย|ปากกาที่รับแรงกดจะเปลี่ยนความหนาเส้น', '#2F6BFF'],
      ['ไฮไลต์ข้อความ', 'เลือกไฮไลต์ แล้วลากทับบรรทัดนี้|เส้นที่ลากเกือบตรงจะถูกปรับให้ตรง', '#FFD84A'],
      ['แปะโน้ต', 'เลือกโน้ต แล้วแตะจุดที่ต้องการ|ลากหัวกระดาษเพื่อย้าย|กดปุ่มย่อเพื่อเก็บเป็นหมุดเล็ก', '#5BC98C'],
      ['รวมทุกอย่างไว้ที่เดียว', 'กดปุ่มโน้ตทั้งหมดด้านบน|เพื่อดูไฮไลต์ โน้ต และภาพวาด|แล้วส่งออกเป็น PDF ได้', '#C9405A']];
    for (let i = 0; i < P.length; i++) {
      const c = el('canvas'); c.width = 1000; c.height = 1400; const x = c.getContext('2d'), [t, s, col] = P[i];
      x.fillStyle = i ? '#fff' : col; x.fillRect(0, 0, 1000, 1400); x.fillStyle = i ? col : '#FFD84A'; if (i) x.fillRect(0, 0, 1000, 300); else { x.beginPath(); x.arc(500, 900, 250, 0, 7); x.fill(); }
      x.fillStyle = i ? '#12332E' : '#fff'; x.font = '700 ' + (i ? 74 : 104) + 'px Anuphan, sans-serif'; x.fillText(t, 90, i ? 440 : 300); x.font = '400 46px Anuphan, sans-serif'; s.split('|').forEach((l, k) => x.fillText(l, 90, (i ? 560 : 390) + k * 84)); if (i) x.fillText(String(i + 1), 880, 1330);
      const img = await doc.embedJpg(c.toDataURL('image/jpeg', .85)), pg = doc.addPage([500, 700]); pg.drawImage(img, { x: 0, y: 0, width: 500, height: 700 });
    }
    const blob = new Blob([await doc.save()], { type: 'application/pdf' });
    openBook(await createBook({ title: 'เริ่มอ่านและจด', cat: 'เรียนรู้', color: 0, useThumb: false, layout: 'auto', blob, size: blob.size, pages: 6, ar: 1.4, thumb: '' }));
  } catch (x) { console.warn(x); toast(x.message || 'สร้างเล่มตัวอย่างไม่สำเร็จ'); }
  btn.disabled = false; btn.textContent = 'ลองเล่มตัวอย่าง';
};

/* ---------- ink data: one record per page ---------- */
let ink = {}, inkOff = null, inkReady = false, undo = [], redo = [];
const blank = p => ({ p, s: [], n: [], u: 0, b: 0, dirty: false });
const inkOf = n => ink[n] || (ink[n] = blank(n));
function saveInk(n) {
  const id = R.b.id, k = inkOf(n); k.u = Date.now(); k.dirty = true; kv.put('ink/' + id + '/' + n, k).catch(() => toast('พื้นที่ในเครื่องไม่พอ')); pushInk(id, k);
}
const pushInk = (id, k) => push('ink/' + id + '/' + k.p, async () => {
  if (!lib || !inkReady || !k.dirty || !books.has(id)) return; const u = k.u, body = { p: k.p, u, s: JSON.stringify(k.s), n: JSON.stringify(k.n) };
  if (body.s.length > 230000) { toast('หน้า ' + k.p + ' มีลายเส้นมากเกินกว่าจะซิงก์ แต่ยังเก็บในเครื่องนี้'); return; }
  await lib.doc(id).collection('ink').doc('p' + k.p).set(body); k.b = u; if (k.u === u) k.dirty = false; await kv.put('ink/' + id + '/' + k.p, k);
});
const join = (a, b) => { const m = new Map(b.map(x => [x.i, x])); for (const x of a) m.set(x.i, x); return [...m.values()]; };
function watchInk() {
  if (inkOff || !lib || !R.b) return; const id = R.b.id;
  inkOff = lib.doc(id).collection('ink').onSnapshot(snap => {
    if (!R.b || R.b.id !== id) return;
    for (const d of snap.docs) {
      const r = d.data(), k = inkOf(r.p); if (r.u === k.u || r.u === k.b) continue; let s, n; try { s = JSON.parse(r.s); n = JSON.parse(r.n); } catch { continue; }
      if (!k.dirty) { if (r.u < k.u) continue; Object.assign(k, { s, n, u: r.u, b: r.u }); } else { k.s = join(k.s, s); k.n = join(k.n, n); k.b = r.u; k.u = Date.now(); if (inkReady) pushInk(id, k); }
      kv.put('ink/' + id + '/' + r.p, k); redraw(r.p);
    }
    if (!snap.metadata.fromCache && !inkReady) { inkReady = true; for (const k of Object.values(ink)) if (k.dirty) pushInk(id, k); }
  }, e => { console.warn(e); inkOff = null; });
}
const snapOf = n => ({ p: n, s: inkOf(n).s, n: inkOf(n).n });
const remember = before => { undo.push(before); if (undo.length > 200) undo.shift(); redo = []; drawOpts(); };
function step(from, to) { const a = from.pop(); if (!a) return; to.push(snapOf(a.p)); Object.assign(inkOf(a.p), { s: a.s, n: a.n }); saveInk(a.p); if (!onScreen(a.p)) jump(a.p); redraw(a.p, true); drawOpts(); }

/* ---------- reader ---------- */
const R = { b: null, pdf: null, pv: new Map(), i: 0, two: true, W: 0, H: 0, z: 1, x: 0, y: 0 };
const S = { tool: pref.get('tool', 'read'), set: pref.get('set', { pen: { c: '#24467A', w: 1 }, pc: { c: '#33423E', w: 1 }, hl: { c: '#FFD84A', w: 1 } }), tone: pref.get('tone', 'day'), auto: pref.get('auto', true), mini: pref.get('mini', false), finger: pref.get('finger', true), pen: pref.get('pen', false), sound: pref.get('sound', true) };
const stage = $('#stage'), bk = $('#bk'), zoom = $('#zoom');
let job = 0;
const say = t => { const l = $('#load'); l.hidden = !t; l.textContent = ''; if (t && R.b) { const c = cover(R.b, 'big'); c.tabIndex = -1; l.append(c, el('span', '', t)); } };
async function openBook(b) {
  closeBook(); const j = ++job; R.b = b; ink = {}; undo = []; redo = []; go('read'); $('#rt').textContent = b.title; chrome(true); $('#pno').textContent = ''; say('กำลังเปิดหนังสือ');
  try {
    for (const k of await kv.all('ink/' + b.id + '/')) ink[k.p] = k;
    let blob = await kv.get('pdf/' + b.id);
    if (!blob) {
      if (!b.asset) throw new Error('ไฟล์เล่มนี้อยู่ในเครื่องที่เพิ่มไว้ เปิดแอปบนเครื่องนั้นให้ส่งไฟล์ขึ้นก่อน');
      const r = await fetch('/_blob/' + b.asset); if (!r.ok) throw new Error('ดาวน์โหลดไฟล์ไม่สำเร็จ ลองเปิดใหม่อีกครั้ง');
      const rd = r.body.getReader(), parts = []; let got = 0; for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; if (j === job) say('กำลังดาวน์โหลด ' + Math.round(100 * got / b.size) + '%'); }
      blob = new Blob(parts, { type: 'application/pdf' }); kv.put('pdf/' + b.id, blob).catch(() => {});
    }
    const pdf = await openPdf(blob); if (j !== job) return pdf.destroy();
    R.pdf = pdf; b.last = Date.now(); saveBook(b); say(''); inkReady = false; watchInk(); drawTray(); layout(); openCover(); hideSoon(3800); if (!pref.get('hint', false)) { pref.set('hint', true); toast('แตะกลางหน้าเพื่อซ่อนหรือแสดงเมนู'); }
  } catch (e) { console.warn(e); if (j === job) say(pdfError(e)); }
}
function closeBook() { job++; finishTurn(); if (inkOff) { inkOff(); inkOff = null; } if (R.pdf) R.pdf.destroy(); R.pdf = R.b = null; R.pv.clear(); bk.textContent = ''; textIndex = null; R.z = 1; R.x = R.y = 0; }
const maxI = () => R.two ? Math.floor(R.b.pages / 2) : R.b.pages - 1;
const pagesAt = i => R.two ? [2 * i, 2 * i + 1] : [null, i + 1];
const idxOf = p => R.two ? Math.floor(p / 2) : p - 1;
const onScreen = p => pagesAt(R.i).includes(p);
const DPR = () => Math.min(devicePixelRatio || 1, 2.5);
function layout() {
  if (!R.pdf || view !== 'read') return; finishTurn(); setTray();
  const w = stage.clientWidth, h = stage.clientHeight, l = R.b.layout, wide = w > 820; if (!w || !h) return;
  R.two = l === '2' || (l !== '1' && w > h * 1.05 && w > 640);
  const mw = (w - (wide ? 84 : 34)) / (R.two ? 2 : 1), mh = h - 58; R.W = Math.floor(Math.min(mw, mh / R.b.ar)); R.H = Math.floor(R.W * R.b.ar);
  const bw = R.W * (R.two ? 2 : 1); Object.assign(bk.style, { width: bw + 'px', height: R.H + 'px', left: (w - bw) / 2 + 'px', top: (h - R.H) / 2 - 4 + 'px' }); toneUp(); bk.style.setProperty('--cov', (COLORS[R.b.color] || COLORS[0])[1]);
  R.i = clamp(idxOf(R.b.pos), 0, maxI()); setZoom(1, 0, 0); show();
}
function pv(n) {
  let d = R.pv.get(n); if (d) { R.pv.delete(n); R.pv.set(n, d); return d; }
  d = el('div', 'pg'); d.n = n; if (n < 1 || n > R.b.pages) d.classList.add('end'); else { d.classList.add('wait'); d.pc = el('canvas', 'pdf'); d.ic = el('canvas', 'ink'); d.nt = el('div'); d.append(d.pc, d.ic, d.nt); d.w = 0; }
  R.pv.set(n, d); return d;
}
const toneUp = () => { bk.className = S.tone; $('#v-read').dataset.tone = S.tone; };
const put = (cls, css) => { const e = el('div', cls); Object.assign(e.style, css); bk.append(e); return e; };
function body(i) { // boards and page block: the stacks grow and shrink as you read
  bk.textContent = ''; const f = maxI() ? i / maxI() : 0, t = clamp(R.b.pages / 12, 3, 13), a = R.two ? 2 + t * f : 0, b = 2 + t * (1 - f), bw = R.W * (R.two ? 2 : 1);
  if (R.two) { put('brd L', { left: -a - 8 + 'px', width: R.W + a + 9 + 'px' }); put('brd', { left: R.W + 'px', width: R.W + b + 8 + 'px' }); put('stk L', { left: -a + 'px', width: a + 6 + 'px' }); } else put('brd', { left: '-5px', width: bw + b + 13 + 'px' });
  put('stk', { left: bw - 6 + 'px', width: b + 6 + 'px' });
}
const ribbon = i => { const q = pagesAt(i), k = q.findIndex(n => n && R.b.marks.includes(n)); if (k >= 0) put('rib', { left: (R.two && k === 1 ? R.W * 2 : R.W) - 48 + 'px' }); };
const slot = (d, left, x) => { const s = el('div', 'sl' + (left ? ' L' : '')); s.style.left = x + 'px'; s.style.width = R.W + 'px'; if (d) s.append(d); s.append(el('div', 'sh' + (left ? ' lft' : ''))); return s; };
function show() {
  const [l, r] = pagesAt(R.i); body(R.i); if (R.two) bk.append(slot(pv(l), true, 0)); bk.append(slot(pv(r), false, R.two ? R.W : 0)); ribbon(R.i);
  const p = Math.max(1, l || r); if (R.b.pos !== p && !(R.two && idxOf(R.b.pos) === R.i)) { R.b.pos = p; saveBook(R.b); }
  for (const n of [l, r]) if (n) paint(n);
  const cur = job; setTimeout(() => { if (cur !== job) return; for (const k of [1, -1]) if (R.i + k >= 0 && R.i + k <= maxI()) for (const n of pagesAt(R.i + k)) if (n) paint(n); for (const [n, d] of R.pv) { if (R.pv.size <= 10) break; if (!d.isConnected) R.pv.delete(n); } }, 60);
  drawPos();
}
function drawPos() {
  const [l, r] = pagesAt(R.i), N = R.b.pages, a = l && l >= 1 ? l : r, z = r && r <= N ? r : l; $('#pos').max = N; $('#pos').value = a; const t = 'หน้า ' + (a === z ? a : a + '–' + z) + ' จาก ' + N; $('#posl').textContent = t; $('#pno').textContent = a === z ? a : a + '–' + z;
  $('#prv').disabled = R.i <= 0; $('#nxt').disabled = R.i >= maxI(); $('#markb').setAttribute('aria-pressed', [l, r].some(n => R.b.marks.includes(n)));
}
const fit = v => { const k = Math.min(1000 / v.width, 1000 * R.b.ar / v.height); return { k, x: (1000 - v.width * k) / 2, y: (1000 * R.b.ar - v.height * k) / 2 }; };
async function pageCanvas(n, px) {
  const pdf = R.pdf, p = await pdf.getPage(n), v = p.getViewport({ scale: 1 }), f = fit(v), c = el('canvas'), s = px / 1000; c.width = px; c.height = Math.round(px * R.b.ar);
  await p.render({ canvasContext: c.getContext('2d'), viewport: p.getViewport({ scale: f.k * s, offsetX: f.x * s, offsetY: f.y * s }) }).promise; return c;
}
async function paint(n) {
  const d = pv(n); if (!d.pc) return; const px = Math.min(3000, Math.round(R.W * DPR() * Math.max(1, onScreen(n) ? R.z : 1)));
  if (d.w < px * .98 && d.want !== px) { d.want = px; const j = job; pageCanvas(n, px).then(c => { if (j !== job || d.want !== px) return; c.className = 'pdf'; d.pc.replaceWith(c); d.pc = c; d.w = px; d.want = 0; d.classList.remove('wait'); }).catch(e => { d.want = 0; console.warn(e); }); }
  redraw(n);
}
function redraw(n, force) {
  const d = R.pv.get(n); if (!d || !d.ic) return; const px = Math.min(2600, Math.round(R.W * DPR() * R.z)), h = Math.round(px * R.b.ar); if (d.ic.width !== px || d.ic.height !== h) { d.ic.width = px; d.ic.height = h; }
  const x = d.ic.getContext('2d'); x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, px, h); x.scale(px / 1000, px / 1000); for (const s of inkOf(n).s) drawStroke(x, s, S.tone === 'night');
  if (force || !d.nt.contains(document.activeElement)) drawStickies(d);
}
const lit = c => { const v = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)); return v[0] * .3 + v[1] * .59 + v[2] * .11 < 120 ? 'rgb(' + v.map(q => Math.round(q + (255 - q) * .62)) + ')' : c; };
function drawStroke(x, s, night) {
  const p = s.p; x.save(); x.strokeStyle = x.fillStyle = night ? lit(safeC(s.c)) : s.c; x.lineJoin = 'round'; x.lineCap = s.t === 'hl' ? 'butt' : 'round'; x.globalAlpha = s.t === 'hl' ? .42 : s.t === 'pc' ? .62 : 1; x.lineWidth = s.w;
  if (p.length === 2) { x.beginPath(); x.arc(p[0], p[1], s.w / 2, 0, 7); x.fill(); }
  else if (s.q) for (let i = 2; i < p.length; i += 2) { x.lineWidth = s.w * (.35 + 1.3 * s.q[i / 2] / 100); x.beginPath(); x.moveTo(p[i - 2], p[i - 1]); x.lineTo(p[i], p[i + 1]); x.stroke(); }
  else { x.beginPath(); x.moveTo(p[0], p[1]); for (let i = 2; i < p.length - 2; i += 2) x.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 2]) / 2, (p[i + 1] + p[i + 3]) / 2); x.lineTo(p[p.length - 2], p[p.length - 1]); x.stroke(); }
  x.restore();
}

/* ---------- page turning ---------- */
let T = null, actx = null;
function rustle() {
  if (!S.sound) return; try { actx = actx || new AudioContext(); const n = actx.sampleRate * .32, b = actx.createBuffer(1, n, actx.sampleRate), d = b.getChannelData(0); for (let i = 0; i < n; i++) { const t = i / n; d[i] = (Math.random() * 2 - 1) * Math.sin(Math.PI * t) ** 2 * (.5 + .5 * Math.sin(t * 31)); } const s = actx.createBufferSource(), f = actx.createBiquadFilter(), g = actx.createGain(); s.buffer = b; f.type = 'bandpass'; f.frequency.value = 2600; f.Q.value = .6; g.gain.value = .13; s.connect(f).connect(g).connect(actx.destination); s.start(); } catch {}
}
/* The leaf is built from narrow strips joined edge to edge, so the paper bends as it lifts and settles. */
function slice(n, x0, w, back) {
  const f = el('div', 'fc' + (back ? ' b' : '')), g = el('div', 'pg'), d = n != null && R.pv.get(n); if (d && !d.ic) g.classList.add('end'); f.append(g);
  if (d && d.ic) {
    const q = Math.min(2, DPR()), cut = (src, cls, extra) => { const c = el('canvas', cls); c.width = Math.ceil(w * q); c.height = Math.ceil(R.H * q); const x = c.getContext('2d'), k = src.width / R.W; x.drawImage(src, x0 * k, 0, w * k, src.height, 0, 0, c.width, c.height); if (extra) { x.scale(q, q); x.translate(-x0, 0); extra(x); } g.append(c); };
    if (d.w) cut(d.pc, 'pdf'); const k = inkOf(n); if (k.s.length || k.n.length) cut(d.ic, 'ink', x => { for (const o of k.n) { const W = o.m ? 40 : 158, H = o.m ? 40 : 122, a = clamp(o.x / 1000 * R.W, 0, R.W - W), b = clamp(o.y / 1000 * R.W, 0, R.H - H); x.fillStyle = '#FFEB9C'; x.fillRect(a, b, W, H); if (o.m) continue; x.fillStyle = '#1B2B27'; x.font = '16px Anuphan, "Noto Sans Thai", sans-serif'; wrap(x, o.t, 136).slice(0, 3).forEach((l, i) => x.fillText(l, a + 10, b + 55 + i * 23)); } });
  }
  const s = el('div', 'sh' + (back ? ' lft' : '')); s.style.cssText = `left:${-x0}px;right:auto;width:${R.W}px`; const u = el('u'); f.append(s, u); return { f, u };
}
function leafOf(front, back) {
  const N = R.W > 460 ? 14 : 10, w = R.W / N, root = el('div'), st = []; root.id = 'leaf'; Object.assign(root.style, { left: (R.two ? R.W : 0) + 'px', width: R.W + 'px' }); let up = root;
  for (let i = 0; i < N; i++) { const e = el('div', 'st'); e.style.left = (i ? w : 0) + 'px'; e.style.width = w + 'px'; const a = slice(front, i * w, w + 1, false), b = slice(back, R.W - (i + 1) * w - 1, w + 1, true); e.append(a.f, b.f); up.append(e); up = e; st.push({ e, a: a.u, b: b.u }); }
  return { root, st };
}
function pose(t) {
  const p = clamp(T.dir > 0 ? t : 1 - t, 0, 1), N = T.st.length, bend = 50 * Math.sin(2 * Math.PI * p) + (T.dir > 0 ? 16 : -16) * Math.sin(Math.PI * p); let was = 0;
  T.st.forEach((s, i) => { const u = (i + .5) / N, a = clamp(-180 * p - bend * (u * u * .9 + u * .1), -180, 0); s.e.style.transform = `rotateY(${(a - was).toFixed(3)}deg)`; was = a; const k = Math.sin(-a * Math.PI / 180); s.a.style.opacity = (.26 * k).toFixed(3); s.b.style.opacity = (.3 * k * (.6 + .4 * u)).toFixed(3); });
  const lift = Math.sin(Math.PI * p); T.cr.style.opacity = lift * (p < .5 ? 1 : .55); T.cr.style.width = R.W * clamp(1.15 - p, .12, 1) + 'px'; if (T.cl) { T.cl.style.opacity = lift * (p > .5 ? 1 : .15); T.cl.style.width = R.W * clamp(.2 + p, .1, 1) + 'px'; T.cl.style.left = R.W - parseFloat(T.cl.style.width) + 'px'; }
}
function beginTurn(dir, drag) {
  finishTurn(); if (!R.pdf) return null; const to = R.i + dir; if (to < 0 || to > maxI()) return null;
  const [cl, cr] = pagesAt(R.i), [nl, nr] = pagesAt(to), fwd = dir > 0; body(R.i); for (const n of [nl, nr]) if (n) paint(n);
  if (R.two) bk.append(slot(pv(fwd ? cl : nl), true, 0)); bk.append(slot(pv(fwd ? nr : cr), false, R.two ? R.W : 0));
  if (R.two) { pv(fwd ? cr : nr); pv(fwd ? nl : cl); }
  const L = leafOf(fwd ? cr : nr, R.two ? (fwd ? nl : cl) : null); T = { to, dir, t: 0, st: L.st, cl: R.two ? put('cs L', {}) : null, cr: put('cs', { left: (R.two ? R.W : 0) + 'px' }) }; bk.append(L.root); pose(0);
  if (!drag) { rustle(); glide(1); } return T;
}
function glide(end, soft) {
  const t = T, a = t.t, d = Math.abs(end - a), ms = calm.matches ? 1 : Math.max(200, (soft ? 620 : 880) * d); let t0 = 0; t.back = !end;
  const f = now => { if (T !== t) return; t0 = t0 || now; const k = Math.min(1, (now - t0) / ms), e = soft ? 1 - (1 - k) ** 2.4 : k < .5 ? 2 * k * k : 1 - (2 - 2 * k) ** 2 / 2; t.t = a + (end - a) * e; pose(t.t); if (k < 1) t.raf = requestAnimationFrame(f); else finishTurn(); }; t.raf = requestAnimationFrame(f);
}
function finishTurn() { if (!T) return; const t = T; T = null; cancelAnimationFrame(t.raf); bk.style.transform = ''; if (!t.back && t.to != null) R.i = t.to; if (R.pdf) show(); }
function openCover() { // the closed book slides to the middle and its cover swings open
  if (calm.matches || !R.pdf) return; const root = el('div'), e = el('div', 'st'), a = el('div', 'fc cv'), b = el('div', 'fc cv b'), t = T = { to: null, back: true }; root.id = 'leaf'; Object.assign(root.style, { left: (R.two ? R.W : 0) + 'px', width: R.W + 'px' });
  const c = cover(R.b); c.tabIndex = -1; a.append(c); b.append(el('div', 'pg end'), el('div', 'sh lft')); e.style.width = '100%'; a.style.inset = b.style.inset = '-7px -10px -8px 0'; e.append(a, b); root.append(e); bk.append(root);
  const left = [...bk.children].filter(x => x.classList.contains('L')), rib = bk.querySelector('.rib'); if (R.two) left.forEach(x => x.style.visibility = 'hidden'); if (rib) rib.style.visibility = 'hidden'; let t0 = 0;
  const f = now => { if (T !== t) return; t0 = t0 || now; const k = clamp((now - t0 - 320) / 1050, 0, 1), q = k < .5 ? 4 * k ** 3 : 1 - (2 - 2 * k) ** 3 / 2; e.style.transform = `rotateY(${-(R.two ? 180 : 125) * q}deg)`; if (R.two) bk.style.transform = `translateX(${-R.W / 2 * (1 - q)}px)`; else root.style.opacity = clamp(2.2 - 2.2 * q, 0, 1); if (k < 1) t.raf = requestAnimationFrame(f); else finishTurn(); }; f(performance.now()); setTimeout(() => T === t && rustle(), 420);
}
const turn = d => beginTurn(d, false);
/* ---------- quiet reading: menus step aside ---------- */
let hideT; const vr = $('#v-read');
function chrome(on) { clearTimeout(hideT); vr.classList.toggle('calm', !on); }
const hideSoon = ms => { clearTimeout(hideT); if (S.auto) hideT = setTimeout(() => { if (view === 'read' && !document.querySelector('.pop:not([hidden])') && $('#chat').hidden && !$('#dock').contains(document.activeElement)) chrome(false); }, ms); };
for (const n of ['#dock', '#v-read .top']) $(n).addEventListener('pointerenter', () => clearTimeout(hideT));
const quiet = () => { if (S.auto) chrome(false); };
function jump(p) { p = clamp(p, 1, R.b.pages); finishTurn(); R.i = idxOf(p); R.b.pos = p; saveBook(R.b); show(); }
stage.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' && !e.buttons && vr.classList.contains('calm') && (e.clientY < 64 || e.clientY > innerHeight - 90)) { chrome(true); hideSoon(3500); } });
$('#prv').onclick = () => turn(-1); $('#nxt').onclick = () => turn(1);
$('#pos').oninput = e => $('#posl').textContent = 'ไปหน้า ' + e.target.value; $('#pos').onchange = e => jump(+e.target.value);

/* ---------- zoom ---------- */
let zt; function setZoom(z, x, y) {
  R.z = clamp(z, 1, 5); const w = stage.clientWidth, h = stage.clientHeight; R.x = clamp(x, w - w * R.z, 0); R.y = clamp(y, h - h * R.z, 0); zoom.style.transform = R.z === 1 ? '' : `translate(${R.x}px,${R.y}px) scale(${R.z})`;
  clearTimeout(zt); zt = setTimeout(() => { if (R.pdf && !T) for (const n of pagesAt(R.i)) if (n) paint(n); }, 220);
}
const zoomAt = (f, cx = stage.clientWidth / 2, cy = stage.clientHeight / 2) => { const z = clamp(R.z * f, 1, 5), k = z / R.z; setZoom(z, cx - (cx - R.x) * k, cy - (cy - R.y) * k); };
stage.addEventListener('wheel', e => { e.preventDefault(); if (e.ctrlKey || e.metaKey) { const r = stage.getBoundingClientRect(); zoomAt(Math.exp(-e.deltaY * .01), e.clientX - r.left, e.clientY - r.top); } else if (R.z > 1) setZoom(R.z, R.x - e.deltaX, R.y - e.deltaY); }, { passive: false });
$('#zi').onclick = () => zoomAt(1.35); $('#zo').onclick = () => zoomAt(1 / 1.35); $('#zf').onclick = () => setZoom(1, 0, 0);

/* ---------- pen, finger and mouse ---------- */
const P = new Map(); let G = null, live = null, raf = 0;
const pageUnder = e => { for (const n of pagesAt(R.i)) { const d = n && R.pv.get(n); if (!d || !d.ic) continue; const r = d.getBoundingClientRect(); if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return { d, r, n }; } return null; };
const unit = (g, e) => [clamp(Math.round((e.clientX - g.r.left) / g.r.width * 1000), 0, 1000), clamp(Math.round((e.clientY - g.r.top) / g.r.width * 1000), 0, Math.round(1000 * R.b.ar))];
const WID = { pen: [2.5, 4.5, 8], pc: [2, 3.5, 7], hl: [16, 26, 40] };
function dropGesture() { if (!G) return; if (G.kind === 'draw' && live) live.remove(); if (G.kind === 'erase' && G.changed) { Object.assign(inkOf(G.n), G.before); redraw(G.n); } if (G.turn) finishTurn(); live = null; G = null; }
stage.addEventListener('pointerdown', e => {
  if (!R.pdf || e.target.closest('button,.note') || (e.pointerType === 'mouse' && e.button !== 0)) return;
  document.querySelectorAll('.pop').forEach(p => p.hidden = true); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); e.preventDefault();
  if (e.pointerType === 'touch' && G && G.pen) return;
  if (e.pointerType === 'pen') { if (!S.pen) { S.pen = true; S.finger = false; pref.set('pen', true); pref.set('finger', false); toast('พบปากกาแล้ว ใช้ปากกาเขียน และใช้นิ้วพลิกหน้า'); } if (G && !G.pen) dropGesture(); P.clear(); }
  try { stage.setPointerCapture(e.pointerId); } catch {}
  P.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (P.size === 2) { dropGesture(); const [a, b] = [...P.values()]; G = { kind: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; return; }
  if (P.size > 2) return; finishTurn();
  const nav = S.tool === 'read' || (e.pointerType === 'touch' && !S.finger), base = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: performance.now(), pen: e.pointerType === 'pen' };
  if (nav) { G = { ...base, kind: 'nav', lx: e.clientX, ly: e.clientY }; return; }
  const u = pageUnder(e); if (!u) { G = { ...base, kind: 'nav', lx: e.clientX, ly: e.clientY }; return; }
  if (S.tool === 'note') { G = { ...base, ...u, kind: 'note' }; return; }
  if (S.tool === 'er' || (e.pointerType === 'pen' && e.buttons & 34)) { G = { ...base, ...u, kind: 'erase', before: snapOf(u.n), changed: false }; erase(unit(G, e)); return; }
  const c = S.set[S.tool], p = unit(u, e); G = { ...base, ...u, kind: 'draw', s: { i: uid(), t: S.tool, c: c.c, w: WID[S.tool][c.w], p } };
  if (S.tool === 'pen' && e.pointerType === 'pen') G.s.q = [Math.round(e.pressure * 100)];
  quiet(); live = el('canvas'); live.width = u.d.ic.width; live.height = u.d.ic.height; live.style.zIndex = 3; u.d.append(live); drawLive();
});
const drawLive = () => { raf = 0; if (!live || !G) return; const x = live.getContext('2d'), k = live.width / 1000; x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, live.width, live.height); x.scale(k, k); drawStroke(x, G.s, S.tone === 'night'); };
stage.addEventListener('pointermove', e => {
  const q = P.get(e.pointerId); if (!q || !G) return; const px = q.x, py = q.y; q.x = e.clientX; q.y = e.clientY;
  if (G.kind === 'pinch') { if (P.size < 2) return; const [a, b] = [...P.values()], d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, r = stage.getBoundingClientRect(); zoomAt(d / G.d, mx - r.left, my - r.top); setZoom(R.z, R.x + mx - G.mx, R.y + my - G.my); Object.assign(G, { d, mx, my }); return; }
  if (G.id !== e.pointerId) return;
  if (G.kind === 'nav') {
    const dx = e.clientX - G.x0; if (R.z > 1.01) { G.moved = true; setZoom(R.z, R.x + e.clientX - px, R.y + e.clientY - py); return; }
    if (Math.abs(dx) > 8 || Math.abs(e.clientY - G.y0) > 8) G.moved = true;
    if (!G.turn && Math.abs(dx) > 10) { G.dir = dx < 0 ? 1 : -1; G.turn = beginTurn(G.dir, true); if (!G.turn) G.x0 = e.clientX; }
    if (G.turn) { const r = bk.getBoundingClientRect(), at = x => Math.acos(clamp((x - r.left - (R.two ? R.W : 0)) / R.W, -1, 1)) / Math.PI, a = at(G.x0), c = at(e.clientX), f = G.dir > 0 ? (c - a) / Math.max(.12, 1 - a) : (a - c) / Math.max(.12, a); G.f = clamp(f, 0, .985); if (T === G.turn) { T.t = G.f; pose(G.f); } }
  } else if (G.kind === 'draw') {
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : []; for (const c of evs.length ? evs : [e]) { const [x, y] = unit(G, c), s = G.s, n = s.p.length; if (Math.hypot(x - s.p[n - 2], y - s.p[n - 1]) < 2.5) continue; s.p.push(x, y); if (s.q) s.q.push(Math.round(c.pressure * 100)); } if (!raf) raf = requestAnimationFrame(drawLive);
  } else if (G.kind === 'erase') erase(unit(G, e));
});
function lift(e) {
  if (!P.delete(e.pointerId) || !G) return; const g = G;
  if (g.kind === 'pinch') { if (P.size === 0) G = null; return; } if (g.id !== e.pointerId) return;
  if (e.type === 'pointercancel') return dropGesture(); G = null;
  if (g.kind === 'nav') {
    if (g.turn && T === g.turn) { const dt = performance.now() - g.t0; rustle(); const go = g.f > (R.two ? .34 : .2) || (dt < 320 && (e.clientX - g.x0) * g.dir < -24); glide(go ? 1 : 0, true); if (go) quiet(); }
    else if (!g.moved) { const f = e.clientX / innerWidth; if (R.z === 1 && f > .7) { turn(1); quiet(); } else if (R.z === 1 && f < .3) { turn(-1); quiet(); } else chrome(vr.classList.contains('calm')); }
  } else if (g.kind === 'draw') {
    const s = g.s, p = s.p; if (s.t === 'hl' && p.length > 2) { const ys = p.filter((_, i) => i & 1), lo = Math.min(...ys), hi = Math.max(...ys), a = p[0], b = p[p.length - 2]; if (hi - lo < 22 && Math.abs(b - a) > 40) { const y = Math.round((lo + hi) / 2); s.p = [a, y, b, y]; } }
    if (live) live.remove(); live = null; remember(snapOf(g.n)); inkOf(g.n).s = [...inkOf(g.n).s, s]; saveInk(g.n); redraw(g.n);
  } else if (g.kind === 'erase') { if (g.changed) { remember(g.before); saveInk(g.n); } }
  else if (g.kind === 'note') {
    const [x, y] = unit(g, e), id = uid(); remember(snapOf(g.n)); inkOf(g.n).n = [...inkOf(g.n).n, { i: id, x, y, t: '', m: 0 }]; saveInk(g.n); redraw(g.n, true); setTool('read'); const a = g.d.nt.querySelector(`[data-i="${id}"] textarea`); if (a) a.focus();
  }
}
stage.addEventListener('pointerup', lift); stage.addEventListener('pointercancel', lift);
stage.addEventListener('contextmenu', e => { if (!e.target.closest('textarea')) e.preventDefault(); });
const near = (x, y, a, b, c, d) => { const l = (c - a) ** 2 + (d - b) ** 2, t = l ? clamp(((x - a) * (c - a) + (y - b) * (d - b)) / l, 0, 1) : 0; return Math.hypot(x - a - t * (c - a), y - b - t * (d - b)); };
function erase([x, y]) { const k = inkOf(G.n), keep = k.s.filter(s => { const p = s.p, r = s.w / 2 + 11; if (p.length === 2) return Math.hypot(p[0] - x, p[1] - y) > r; for (let i = 2; i < p.length; i += 2) if (near(x, y, p[i - 2], p[i - 1], p[i], p[i + 1]) < r) return false; return true; }); if (keep.length !== k.s.length) { k.s = keep; G.changed = true; redraw(G.n); } }

/* ---------- sticky notes ---------- */
function drawStickies(d) {
  const n = d.n, h = 1000 * R.b.ar; d.nt.textContent = '';
  for (const o of inkOf(n).n) {
    const e = el('div', 'note' + (o.m ? ' min' : '')); e.dataset.i = o.i; const hd = el('header'), lab = el('span', '', 'โน้ต'), mn = el('button'), rm = el('button', 'rm'), ta = el('textarea');
    const place = (x, y) => { e.style.left = `clamp(0px, ${x / 10}%, calc(100% - ${o.m ? 40 : 158}px))`; e.style.top = `clamp(0px, ${100 * y / h}%, calc(100% - ${o.m ? 40 : 122}px))`; }; place(o.x, o.y);
    mn.append(icon(o.m ? 'list' : 'back')); mn.firstChild.style.transform = o.m ? '' : 'rotate(-90deg)'; mn.setAttribute('aria-label', o.m ? 'เปิดโน้ต' : 'ย่อโน้ต'); rm.append(icon('x')); rm.setAttribute('aria-label', 'ลบโน้ต');
    ta.value = o.t; ta.maxLength = 2000; ta.placeholder = 'พิมพ์ข้อความ'; ta.setAttribute('aria-label', 'ข้อความโน้ต');
    const patch = c => { inkOf(n).n = inkOf(n).n.map(q => q.i === o.i ? { ...q, ...c } : q); };
    mn.onclick = () => { patch({ m: o.m ? 0 : 1 }); saveInk(n); redraw(n, true); };
    rm.onclick = () => { remember(snapOf(n)); inkOf(n).n = inkOf(n).n.filter(q => q.i !== o.i); saveInk(n); redraw(n, true); };
    let was = null; ta.onfocus = () => was = snapOf(n); ta.oninput = () => { if (was) { remember(was); was = null; } patch({ t: ta.value }); saveInk(n); };
    let g = null; hd.onpointerdown = v => { if (v.target.closest('button') && !o.m) return; g = { x: v.clientX, y: v.clientY, r: d.getBoundingClientRect(), b: e.getBoundingClientRect(), s: snapOf(n) }; };
    hd.onpointermove = v => { if (!g || (!g.on && Math.hypot(v.clientX - g.x, v.clientY - g.y) < 6)) return; if (!g.on) { g.on = true; hd.setPointerCapture(v.pointerId); } g.nx = clamp((g.b.left + v.clientX - g.x - g.r.left) / g.r.width * 1000, 0, 1000); g.ny = clamp((g.b.top + v.clientY - g.y - g.r.top) / g.r.width * 1000, 0, h); place(g.nx, g.ny); };
    hd.onpointerup = hd.onpointercancel = () => { const q = g; g = null; if (q && q.on) { remember(q.s); patch({ x: Math.round(q.nx), y: Math.round(q.ny) }); saveInk(n); } };
    hd.append(lab, mn, rm); e.append(hd, ta); d.nt.append(e);
  }
}

/* ---------- tool tray ---------- */
const TOOLS = [['read', 'อ่าน'], ['pen', 'ปากกา'], ['pc', 'ดินสอ'], ['hl', 'ไฮไลต์'], ['er', 'ยางลบ'], ['note', 'โน้ต']];
const art = (t, c) => ({
  read: '<path d="M17 18C12 13 6 13 1 14v30c5-1 11-1 16 4 5-5 11-5 16-4V14c-5-1-11-1-16 4z" fill="#fff"/><path d="M17 18v30" stroke="#12332E" stroke-width="2"/>',
  er: '<rect x="5" y="8" width="24" height="26" rx="6" fill="#F4A6B4"/><rect x="5" y="28" width="24" height="46" fill="#DDE5E2"/>',
  note: '<path d="M2 12h30v30l-9 9H2z" fill="#FFE88A"/><path d="M32 42h-9v9z" fill="#C9A520"/><path d="M8 22h18M8 30h12" stroke="#12332E" stroke-width="2.4"/>'
}[t] || `<path d="${{ pen: 'M13 14L17 3l4 11z', pc: 'M14.5 14L17 6l2.5 8z', hl: 'M12 14V7l10-4v11z' }[t]}" fill="${c}"/><path d="M8 26L13 14h8l5 12z" fill="#E9EFED"/><path d="M8 26h18v48H8z" fill="${{ pen: '#2F6BFF', pc: '#F29B38', hl: '#fff' }[t]}"/><path d="M8 34h18v5H8z" fill="${c}"/>`);
const PAL = [['น้ำเงิน', '#24467A'], ['ดำ', '#33423E'], ['แดง', '#E5484D'], ['เหลือง', '#FFD84A'], ['เขียว', '#5BC98C'], ['ฟ้า', '#3E8EF7'], ['ชมพู', '#F582AE']];
const safeC = c => /^#[0-9a-f]{6}$/i.test(c) ? c : '#24467A';
const dock = $('#dock');
function drawTray() {
  const t = $('#tools'); t.textContent = ''; for (const [k, n] of TOOLS) { const b = el('button'); b.setAttribute('aria-pressed', S.tool === k); b.dataset.t = k; b.title = n; b.setAttribute('aria-label', S.mini ? 'เปิดแถบเครื่องมือ ขณะนี้ใช้' + n : n); b.innerHTML = `<span class="c"><svg viewBox="0 0 34 74" aria-hidden="true">${art(k, safeC((S.set[k] || {}).c))}</svg></span>`; b.onclick = () => S.mini ? setMini(false) : k === S.tool ? chrome(vr.classList.contains('calm')) : setTool(k); t.append(b); }
  dock.classList.toggle('mini', S.mini); dock.classList.toggle('rd', S.tool === 'read' && !S.mini); drawOpts(); placeDock(); stage.style.cursor = S.tool === 'read' ? 'pointer' : 'crosshair';
}
function drawOpts() {
  const o = $('#opts'), c = S.set[S.tool], sc = o.scrollLeft; o.textContent = ''; $('#ub').disabled = !undo.length; $('#scrub').hidden = S.tool !== 'read'; o.hidden = S.tool === 'read';
  const rb = el('button'); rb.append(icon('redo')); rb.setAttribute('aria-label', 'ทำซ้ำ'); rb.disabled = !redo.length; rb.onclick = () => step(redo, undo); o.append(rb);
  if (!c) { const m = el('span', '', S.tool === 'er' ? 'ลากผ่านเส้นที่ต้องการลบ' : 'แตะจุดที่จะแปะโน้ต'); m.style.cssText = 'padding:0 10px;font-size:15px;white-space:nowrap'; o.append(m); return; }
  ['เส้นบาง', 'เส้นกลาง', 'เส้นหนา'].forEach((n, i) => { const b = el('button', 'sz'), s = el('span', 'w'); s.style.height = [2, 5, 10][i] + 'px'; b.append(s); b.setAttribute('aria-label', n); b.setAttribute('aria-pressed', c.w === i); b.onclick = () => { c.w = i; pref.set('set', S.set); drawOpts(); }; o.append(b); });
  const pick = v => { c.c = v; pref.set('set', S.set); drawTray(); };
  for (const [n, v] of PAL) { const b = el('button'), s = el('span', 'd'); s.style.background = v; b.append(s); b.setAttribute('aria-label', 'สี' + n); b.setAttribute('aria-pressed', c.c === v); b.onclick = () => pick(v); o.append(b); }
  const l = el('label'), i = el('input'); i.type = 'color'; i.value = safeC(c.c); i.setAttribute('aria-label', 'เลือกสีเอง'); i.onchange = () => pick(i.value); l.append(el('span', 'd'), i); l.setAttribute('aria-pressed', !PAL.some(p => p[1] === c.c)); o.append(l); o.scrollLeft = sc;
}
function setTool(t) { S.tool = t; pref.set('tool', t); drawTray(); if (view === 'read') { chrome(true); if (t === 'read') hideSoon(3500); } }
function setMini(v) { S.mini = v; pref.set('mini', v); drawTray(); if (!v) chrome(true); }
$('#mini').onclick = () => setMini(true); $('#ub').onclick = () => step(undo, redo);
/* drag the bar anywhere; the place is kept per screen shape, as a share of the screen */
const dkey = () => 'dock' + (innerWidth > innerHeight ? 'L' : 'P'); let dk = null, noClick = false;
function placeDock() { const p = pref.get(dkey(), null); if (!p || innerWidth < 1) { dock.style.cssText = ''; dock.classList.remove('up'); return; } const t = $('#tray'), w = Math.max(t.offsetWidth, $('#slot').offsetWidth, 58) / 2 + 6, h = 66; const x = clamp(p.x * innerWidth, Math.min(w, innerWidth / 2), Math.max(innerWidth - w, innerWidth / 2)), y = clamp(p.y * innerHeight, h, innerHeight - 8), up = y < 190; dock.classList.toggle('up', up); dock.style.left = x + 'px'; if (up) { dock.style.top = y - 58 + 'px'; dock.style.bottom = 'auto'; } else { dock.style.top = ''; dock.style.bottom = innerHeight - y + 'px'; } }
$('#tray').addEventListener('pointerdown', e => { const r = $('#tray').getBoundingClientRect(); dk = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: r.left + r.width / 2, b: r.bottom }; });
addEventListener('pointermove', e => { if (!dk || dk.id !== e.pointerId) return; const dx = e.clientX - dk.x, dy = e.clientY - dk.y; if (!dk.on && Math.hypot(dx, dy) < 9) return; if (!dk.on) { dk.on = true; try { $('#tray').setPointerCapture(e.pointerId); } catch {} } pref.set(dkey(), { x: (dk.cx + dx) / innerWidth, y: (dk.b + dy) / innerHeight }); placeDock(); });
for (const n of ['pointerup', 'pointercancel']) addEventListener(n, e => { if (dk && dk.id === e.pointerId) { if (dk.on) { noClick = true; setTimeout(() => noClick = false, 60); } dk = null; } });
$('#tray').addEventListener('click', e => { if (noClick) { e.stopPropagation(); e.preventDefault(); } }, true);

/* ---------- reader menus ---------- */
const pop = id => { const p = $(id), h = p.hidden; document.querySelectorAll('.pop').forEach(x => x.hidden = true); p.hidden = !h; return h; };
$('#moreb').onclick = () => { if (pop('#morep')) drawMore(); };
function drawMore() {
  seg($('#tones'), [['day', 'ขาว'], ['sepia', 'ถนอมตา'], ['night', 'กลางคืน']], S.tone, v => { S.tone = v; pref.set('tone', v); toneUp(); for (const n of R.pv.keys()) redraw(n); drawMore(); });
  seg($('#lay2'), LAYS, R.b.layout, v => { R.b.layout = v; saveBook(R.b); layout(); drawMore(); }); $('#fing').checked = S.finger; $('#auto').checked = S.auto; $('#snd').checked = S.sound;
}
$('#auto').onchange = e => { S.auto = e.target.checked; pref.set('auto', S.auto); };
$('#full').hidden = !document.documentElement.requestFullscreen; $('#full').onclick = () => { $('#morep').hidden = true; const d = document; (d.fullscreenElement ? d.exitFullscreen() : d.documentElement.requestFullscreen()).catch(() => toast('เบราว์เซอร์นี้ไม่อนุญาตให้เต็มจอ')); hideSoon(1500); };
$('#fing').onchange = e => { S.finger = e.target.checked; pref.set('finger', S.finger); }; $('#snd').onchange = e => { S.sound = e.target.checked; pref.set('sound', S.sound); };
$('#markb').onclick = () => { if (!R.pdf) return; const v = pagesAt(R.i).filter(n => n >= 1 && n <= R.b.pages), on = v.some(n => R.b.marks.includes(n)); R.b.marks = on ? R.b.marks.filter(n => !v.includes(n)) : [...R.b.marks, v[0]].sort((a, b) => a - b); saveBook(R.b); show(); };
$('#notesb').onclick = () => { if (R.pdf) go('notes'); };
let textIndex = null, fseq = 0;
$('#findb').onclick = () => { if (R.pdf && pop('#findp')) { $('#fq').value = ''; drawFind(); $('#fq').focus(); } };
const it = (t, p) => { const b = el('button', 'it', t); b.onclick = () => { jump(p); $('#findp').hidden = true; }; return b; };
const flat = s => s.normalize('NFC').replace(/\u0e4d([\u0e48-\u0e4b]?)\u0e32/g, '$1\u0e33').toLowerCase();
async function drawFind() {
  const box = $('#fr'), q = $('#fq').value.trim(), j = job, me = ++fseq; box.textContent = '';
  if (!q) {
    if (R.b.marks.length) { box.append(el('span', 'l', 'ที่คั่นหน้า')); for (const m of R.b.marks) box.append(it('หน้า ' + m, m)); }
    const o = await R.pdf.getOutline().catch(() => null); if (j !== job || me !== fseq) return; if (o && o.length) { box.append(el('span', 'l', 'สารบัญ')); for (const x of o.slice(0, 80)) { try { const d = typeof x.dest === 'string' ? await R.pdf.getDestination(x.dest) : x.dest, n = 1 + await R.pdf.getPageIndex(d[0]); if (me !== fseq) return; box.append(it(x.title + ' · หน้า ' + n, n)); } catch {} } }
    if (!box.children.length) box.append(el('p', '', 'พิมพ์คำเพื่อค้นหา หรือพิมพ์เลขหน้าเพื่อไปทันที')); return;
  }
  if (/^\d+$/.test(q) && +q >= 1 && +q <= R.b.pages) box.append(it('ไปหน้า ' + q, +q));
  const st = el('p', '', 'กำลังค้นหา'); box.append(st);
  if (!textIndex) textIndex = []; const need = flat(q).replace(/\s+/g, ''); let hits = 0, chars = 0;
  for (let n = 1; n <= R.b.pages && hits < 60; n++) {
    if (!textIndex[n]) { const c = await (await R.pdf.getPage(n)).getTextContent(); if (j !== job) return; const raw = flat(c.items.map(i => i.str + (i.hasEOL ? ' ' : '')).join('')).replace(/\s+/g, ' '), map = []; let s = ''; for (let i = 0; i < raw.length; i++) if (raw[i] !== ' ') { s += raw[i]; map.push(i); } textIndex[n] = { raw, s, map }; }
    if (me !== fseq) return; const t = textIndex[n]; chars += t.s.length; const k = t.s.indexOf(need); if (k >= 0) { hits++; const a = t.map[k], b = t.map[k + need.length - 1]; st.before(it('หน้า ' + n + ' · ' + t.raw.slice(Math.max(0, a - 18), b + 26).trim(), n)); } if (n % 10 === 0) st.textContent = 'กำลังค้นหา หน้า ' + n;
  }
  st.textContent = hits ? 'พบ ' + hits + ' หน้า' : chars ? 'ไม่พบคำนี้ในเล่ม' : 'เล่มนี้เป็นภาพสแกน จึงค้นหาข้อความไม่ได้';
}
let ft; $('#fq').oninput = () => { clearTimeout(ft); ft = setTimeout(drawFind, 300); };

/* ---------- all notes ---------- */
let nk = 'ทั้งหมด', nseq = 0;
const box = ss => { let a = 1e4, b = 1e4, c = 0, d = 0; for (const s of ss) for (let i = 0; i < s.p.length; i += 2) { a = Math.min(a, s.p[i] - s.w / 2); b = Math.min(b, s.p[i + 1] - s.w / 2); c = Math.max(c, s.p[i] + s.w / 2); d = Math.max(d, s.p[i + 1] + s.w / 2); } return [a, b, c, d]; };
async function drawNotes() {
  const me = ++nseq, j = job, l = $('#nl'); $('#nt').textContent = R.b ? R.b.title : ''; const ks = $('#nk'); ks.textContent = '';
  for (const n of ['ทั้งหมด', 'ไฮไลต์', 'โน้ต', 'ภาพวาด', 'ที่คั่น']) { const b = el('button', 'chip', n); b.setAttribute('aria-pressed', n === nk); b.onclick = () => { nk = n; drawNotes(); }; ks.append(b); }
  const cp = el('button', '', 'คัดลอกข้อความโน้ต'); cp.onclick = async () => { const t = Object.values(ink).sort((a, b) => a.p - b.p).flatMap(k => k.n.filter(o => o.t.trim()).map(o => 'หน้า ' + k.p + ': ' + o.t.trim())).join('\n'); if (!t) return toast('ยังไม่มีโน้ตข้อความ'); try { await navigator.clipboard.writeText(t); toast('คัดลอกแล้ว'); } catch { toast('เบราว์เซอร์ไม่อนุญาตให้คัดลอก'); } }; ks.append(cp);
  l.textContent = ''; if (!R.pdf) return; let any = false; const want = k => nk === 'ทั้งหมด' || nk === k;
  const row = (p, kind) => { any = true; const r = el('div', 'nr'), a = el('div', 'p', 'หน้า ' + p), c = el('div', 'c'), g = el('button', '', 'ไปที่หน้านี้'); a.append(el('small', '', kind)); g.onclick = () => { go('read'); requestAnimationFrame(() => jump(p)); }; r.append(a, c, g); l.append(r); return c; };
  const ps = [...new Set([...Object.values(ink).filter(k => k.s.length || k.n.length).map(k => k.p), ...R.b.marks])].sort((a, b) => a - b);
  for (const p of ps) {
    const k = inkOf(p); if (want('ที่คั่น') && R.b.marks.includes(p)) row(p, 'ที่คั่น').textContent = 'คั่นไว้';
    if (want('โน้ต')) for (const o of k.n) row(p, 'โน้ต').textContent = o.t.trim() || '(ยังไม่มีข้อความ)';
    const hl = k.s.filter(s => s.t === 'hl').sort((a, b) => a.p[1] - b.p[1]), dr = k.s.filter(s => s.t !== 'hl'); const groups = []; for (const s of hl) { const g = groups[groups.length - 1]; if (g && box([s])[1] < box(g)[3] + 30) g.push(s); else groups.push([s]); }
    const jobs = [...(want('ไฮไลต์') ? groups.map(g => ['ไฮไลต์', g, 14]) : []), ...(want('ภาพวาด') && dr.length ? [['ภาพวาด', dr, 40]] : [])]; if (!jobs.length) continue;
    const cells = jobs.map(x => row(p, x[0])); const c = await pageCanvas(p, 1300).catch(() => null); if (me !== nseq || j !== job || !c) return; const x = c.getContext('2d'); x.setTransform(1.3, 0, 0, 1.3, 0, 0); for (const s of k.s) drawStroke(x, s);
    jobs.forEach(([kind, g, pad], i) => { let [a, b, d, e] = box(g); a = Math.max(0, a - pad); b = Math.max(0, b - pad); d = Math.min(1000, d + pad); e = Math.min(1000 * R.b.ar, e + pad); const o = el('canvas'); o.width = (d - a) * 1.3; o.height = (e - b) * 1.3; o.style.width = (d - a) * .62 + 'px'; o.setAttribute('role', 'img'); o.setAttribute('aria-label', kind + ' หน้า ' + p); o.getContext('2d').drawImage(c, a * 1.3, b * 1.3, o.width, o.height, 0, 0, o.width, o.height); cells[i].append(o); });
  }
  if (!any) l.append(el('p', '', nk === 'ทั้งหมด' ? 'ยังไม่มีรายการ กลับไปที่หนังสือแล้วลองไฮไลต์หรือแปะโน้ต' : 'ยังไม่มีรายการในหมวดนี้'));
}

/* ---------- export ---------- */
function wrap(x, t, w) { const out = []; const sg = window.Intl && Intl.Segmenter ? new Intl.Segmenter('th', { granularity: 'word' }) : null; for (const line of t.split('\n')) { let c = ''; for (const p of sg ? [...sg.segment(line)].map(s => s.segment) : line.split('')) { if (c && x.measureText(c + p).width > w) { out.push(c); c = p.trimStart(); } else c += p; } out.push(c); } return out; }
function stampNote(x, o, h) { x.save(); x.font = '20px Anuphan, "Noto Sans Thai", sans-serif'; const ls = wrap(x, o.t.trim(), 256), nh = ls.length * 30 + 28, a = clamp(o.x, 0, 700), b = clamp(o.y, 0, Math.max(0, h - nh)); x.fillStyle = '#FFE88A'; x.fillRect(a, b, 300, nh); x.strokeStyle = '#C9A520'; x.lineWidth = 1.5; x.strokeRect(a, b, 300, nh); x.fillStyle = '#1B2B27'; ls.forEach((l, i) => x.fillText(l, a + 20, b + 35 + i * 30)); x.restore(); }
async function buildExport() {
  const L = await needPdfLib(), doc = await L.PDFDocument.load(await (await kv.get('pdf/' + R.b.id)).arrayBuffer()), h = 1000 * R.b.ar; await document.fonts.load('20px Anuphan', 'กa').catch(() => {});
  for (const k of Object.values(ink)) {
    const ns = k.n.filter(o => o.t.trim()); if (!k.s.length && !ns.length) continue; const v = (await R.pdf.getPage(k.p)).getViewport({ scale: 1 }), f = fit(v), c = el('canvas'), q = 1800 / v.width; c.width = 1800; c.height = Math.round(v.height * q); const x = c.getContext('2d'); x.scale(q / f.k, q / f.k); x.translate(-f.x, -f.y);
    for (const s of k.s) drawStroke(x, s); for (const o of ns) stampNote(x, o, h);
    const img = await doc.embedPng(await new Promise(ok => c.toBlob(ok, 'image/png')).then(b => b.arrayBuffer())), pg = doc.getPage(k.p - 1), cb = pg.getCropBox(), a = ((v.rotation % 360) + 360) % 360;
    pg.drawImage(img, { x: cb.x + (a === 90 || a === 180 ? cb.width : 0), y: cb.y + (a === 180 || a === 270 ? cb.height : 0), width: a % 180 ? cb.height : cb.width, height: a % 180 ? cb.width : cb.height, rotate: L.degrees(a) });
  }
  return new Blob([await doc.save()], { type: 'application/pdf' });
}
$('#exp').onclick = async e => {
  const b = e.currentTarget; if (!R.pdf) return; b.disabled = true; b.textContent = 'กำลังสร้าง';
  try { const blob = await buildExport(), filename = R.b.title.replace(/[\\/:*?"<>|]/g, ' ') + ' พร้อมโน้ต.pdf'; if (STANDALONE) saveFile(filename, blob); else if (!downloads) throw new Error('หน้านี้ยังดาวน์โหลดไม่ได้ ลองเปิดแอปจาก claude.ai โดยตรง'); else await downloads.save({ filename, data: blob }); toast('ส่งออกแล้ว'); }
  catch (x) { console.warn(x); toast(/encrypt/i.test(x.message) ? 'PDF ต้นฉบับถูกล็อกไว้ จึงส่งออกไม่ได้' : /[ก-๙]/.test(x.message || '') ? x.message : 'ยังไม่ได้บันทึกไฟล์'); }
  b.disabled = false; b.textContent = 'ส่งออก PDF';
};

const saveFile = (name, blob) => { const a = el('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); };

/* ---------- installed version only: install button, backup and restore ---------- */
if (STANDALONE) {
  let ask = null; addEventListener('beforeinstallprompt', e => { e.preventDefault(); ask = e; $('#inst').hidden = false; }); $('#inst').onclick = async () => { if (!ask) return; ask.prompt(); await ask.userChoice; ask = null; $('#inst').hidden = true; }; addEventListener('appinstalled', () => { $('#inst').hidden = true; toast('ติดตั้งแล้ว เปิดได้จากหน้าจอหลัก'); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  $('#bakb').hidden = false; $('#bakb').onclick = () => pop('#bakp');
  $('#bak').onclick = async () => { const meta = { books: [], ink: [], sizes: [] }, parts = []; for (const b of books.values()) { const f = await kv.get('pdf/' + b.id); if (!f) continue; meta.books.push(b); meta.sizes.push(f.size); parts.push(f); for (const k of await kv.all('ink/' + b.id + '/')) meta.ink.push({ id: b.id, k }); } if (!parts.length) return toast('ยังไม่มีหนังสือให้สำรอง'); const j = new TextEncoder().encode(JSON.stringify(meta)), h = new Uint8Array(8); h.set([69, 66, 75, 49]); new DataView(h.buffer).setUint32(4, j.length); const d = new Date(); saveFile('ebook-backup-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '.ebk', new Blob([h, j, ...parts])); $('#bakp').hidden = true; };
  $('#res').onclick = () => $('#resf').click();
  $('#resf').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try { const h = new DataView(await f.slice(0, 8).arrayBuffer()); if (h.getUint32(0) !== 0x45424b31) throw 0; const n = h.getUint32(4), m = JSON.parse(await f.slice(8, 8 + n).text()); let o = 8 + n; for (let i = 0; i < m.books.length; i++) { const b = m.books[i], l = books.get(b.id); if (!l || b.u > l.u) { books.set(b.id, b); await kv.put('book/' + b.id, b); } if (!l) await kv.put('pdf/' + b.id, new Blob([await f.slice(o, o + m.sizes[i]).arrayBuffer()], { type: 'application/pdf' })); o += m.sizes[i]; } for (const { id, k } of m.ink) { const key = 'ink/' + id + '/' + k.p, l = await kv.get(key); if (!l || k.u > l.u) await kv.put(key, k); } $('#bakp').hidden = true; drawLibrary(); toast('กู้คืนแล้ว ' + m.books.length + ' เล่ม'); } catch (x) { console.warn(x); toast('ไฟล์นี้ไม่ใช่ไฟล์สำรองของแอป หรือไฟล์ไม่สมบูรณ์'); } };
}

/* ---------- help chat ---------- */
const FAQ = [
  ['เพิ่ม PDF อย่างไร', 'เพิ่ม นำเข้า แปลง ไฟล์ อัปโหลด pdf สร้าง', 'กด “เพิ่ม PDF” ที่ชั้นหนังสือ เลือกไฟล์ ตั้งชื่อและสีปก แล้วกด “สร้างหนังสือ”'],
  ['พลิกหน้าอย่างไร', 'พลิก เปลี่ยนหน้า ปัด ถัดไป', 'ลากขอบกระดาษซ้ายหรือขวา หรือแตะริมจอ กระดาษจะโค้งตามนิ้ว บนคอมพิวเตอร์ใช้ปุ่มลูกศรได้'],
  ['เมนูหายไปไหน', 'เมนู หาย ซ่อน แสดง เต็มจอ โล่ง', 'เมนูซ่อนเองเมื่อเริ่มอ่าน แตะกลางหน้าเพื่อเรียกกลับ ปิดการซ่อนได้ที่ปุ่มปรับ และเลือก “อ่านเต็มจอ” ได้ที่เดียวกัน'],
  ['ย่อหรือย้ายแถบเครื่องมือ', 'แถบ เครื่องมือ ย่อ ย้าย บัง ลอย', 'กดลูกศรลงที่ท้ายแถบเพื่อย่อเป็นปุ่มเดียว แตะปุ่มนั้นเพื่อเปิดใหม่ และลากแถบไปวางตรงไหนก็ได้'],
  ['ติดตั้งบนหน้าจอมือถือ', 'ติดตั้ง หน้าจอ ไอคอน แอปมือถือ install', STANDALONE ? 'กด “ติดตั้งแอป” ที่ชั้นหนังสือ ถ้าไม่เห็นปุ่ม ให้เปิดเมนูของเบราว์เซอร์แล้วเลือก “เพิ่มลงในหน้าจอหลัก”' : 'หน้านี้เปิดผ่าน Claude ส่วนแอปที่มีไอคอนของตัวเองและเปิดได้โดยไม่ใช้เน็ต ใช้ชุดติดตั้งที่ได้รับแยกต่างหาก'],
  ['ใช้ปากกากับนิ้วอย่างไร', 'ปากกา นิ้ว stylus s-pen เขียน วาด ดินสอ', 'เลือกปากกาแล้วเขียนได้เลย เมื่อแอปพบปากกาครั้งแรก นิ้วจะเปลี่ยนเป็นใช้พลิกหน้า ถ้าอยากเขียนด้วยนิ้ว เปิด “ใช้นิ้วเขียนได้” ในปุ่มปรับมุมขวาบน'],
  ['ไฮไลต์ข้อความ', 'ไฮไลต์ ไฮไลท์ เน้น สี', 'เลือก “ไฮไลต์” เลือกสีและความหนา แล้วลากทับข้อความ เส้นที่ลากเกือบตรงจะถูกปรับให้ตรง'],
  ['แปะโน้ต', 'โน้ต โน๊ต แปะ ข้อความ พิมพ์ จด', 'เลือก “โน้ต” แล้วแตะบนหน้าหนังสือ ลากหัวกระดาษเพื่อย้าย กดลูกศรเพื่อย่อ หรือกดกากบาทเพื่อลบ'],
  ['ลบหรือย้อนสิ่งที่วาด', 'ลบเส้น ผิด ยางลบ เลิกทำ ย้อน undo', 'กดลูกศรย้อนในแถบเครื่องมือ หรือเลือกยางลบแล้วลากผ่านเส้น'],
  ['ข้อมูลตรงกันสองเครื่องไหม', 'ซิงก์ sync เครื่อง มือถือ คอม บัญชี หาย เก็บ', STANDALONE ? 'แอปที่ติดตั้งเก็บข้อมูลแยกในแต่ละเครื่อง ย้ายข้อมูลได้ด้วยการสำรองที่เครื่องหนึ่ง แล้วกู้คืนที่อีกเครื่อง' : 'ตรงกัน เมื่อเปิดแอปนี้ด้วยบัญชี Claude เดียวกัน และรอจนชั้นหนังสือขึ้นว่า “ซิงก์แล้ว” ไฟล์ที่ใหญ่กว่า 32 MB จะอยู่เฉพาะเครื่องที่เพิ่ม'],
  ['ส่งออกเป็น PDF', 'ส่งออก บันทึก ดาวน์โหลด export แชร์ พิมพ์', 'เปิดหนังสือ กด “โน้ตทั้งหมด” แล้วกด “ส่งออก PDF” จะได้ไฟล์ที่มีลายเส้นและโน้ตครบ โดยต้นฉบับไม่เปลี่ยน'],
  ['ค้นหาคำในเล่ม', 'ค้นหา คำ สารบัญ เลขหน้า', 'กดแว่นขยาย พิมพ์คำหรือเลขหน้า เล่มที่เป็นภาพสแกนจะค้นหาข้อความไม่ได้'],
  ['ขยายหน้า', 'ซูม ขยาย ย่อ ใหญ่ เล็ก', 'ใช้สองนิ้วถ่างออก หรือกด Ctrl แล้วหมุนล้อเมาส์ กด “พอดีจอ” ในปุ่มปรับเพื่อกลับขนาดเดิม'],
  ['เปลี่ยนสีกระดาษ', 'กลางคืน มืด ถนอม สายตา กระดาษ สว่าง', 'กดปุ่มปรับมุมขวาบน แล้วเลือกขาว ถนอมตา หรือกลางคืน'],
  ['แก้ชื่อหรือลบหนังสือ', 'แก้ไข ชื่อ ปก ลบหนังสือ ลบเล่ม หมวด', 'ที่ชั้นหนังสือ กด “แก้ไข” ใต้เล่มนั้น จะเปลี่ยนชื่อ ปก หมวด หรือลบเล่มได้']];
const log = $('#log'), line = (t, me) => { log.append(el('p', me ? 'me' : '', t)); log.scrollTop = 1e6; };
const ask = q => { line(q, true); const t = q.toLowerCase(); let best = null, top = 0; for (const f of FAQ) { const s = f[0] === q ? 99 : f[1].split(' ').reduce((a, w) => a + (t.includes(w) ? w.length : 0), 0); if (s > top) { top = s; best = f; } } line(best ? best[2] : 'ยังไม่มีคำตอบเรื่องนี้ ลองถามเรื่องเพิ่ม PDF ปากกา ไฮไลต์ โน้ต ซิงก์ หรือส่งออก'); };
$('#fab').onclick = () => { const c = $('#chat'); c.hidden = !c.hidden; $('#fab').setAttribute('aria-expanded', !c.hidden); if (!log.children.length) { line('สวัสดีครับ อยากให้ช่วยเรื่องไหน'); const s = { library: [0, 8, 4], add: [0, 8], read: [2, 3, 5], notes: [9, 6] }[view]; for (const i of s) { const b = el('button', '', FAQ[i][0]); b.onclick = () => ask(FAQ[i][0]); log.append(b); } } };
$('#cx').onclick = () => { $('#chat').hidden = true; $('#fab').setAttribute('aria-expanded', false); $('#fab').focus(); };
$('#cf').onsubmit = e => { e.preventDefault(); const q = $('#cq').value.trim(); if (q) { $('#cq').value = ''; ask(q); } };

/* ---------- keyboard, resize, start ---------- */
addEventListener('keydown', e => {
  if (e.key === 'Escape') { document.querySelectorAll('.pop').forEach(p => p.hidden = true); $('#chat').hidden = true; }
  if (view === 'read' && (e.key === 'Tab' || e.key === 'Escape')) chrome(true);
  if (view !== 'read' || !R.pdf || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return; const m = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (m && k === 'z') { e.preventDefault(); e.shiftKey ? step(redo, undo) : step(undo, redo); } else if (m && k === 'y') { e.preventDefault(); step(redo, undo); }
  else if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); turn(1); quiet(); } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); turn(-1); quiet(); }
});
let rz, lw = 0, lh = 0; const ro = new ResizeObserver(() => { clearTimeout(rz); rz = setTimeout(() => { const w = stage.clientWidth, h = stage.clientHeight, ty = document.activeElement && document.activeElement.tagName === 'TEXTAREA'; if (ty && w === lw) return; if (w !== lw || h !== lh) { lw = w; lh = h; placeDock(); layout(); } }, 120); }); ro.observe(stage);
(async () => {
  for (const b of await kv.all('book/').catch(() => [])) books.set(b.id, b);
  needPdf().catch(() => {}); drawTray(); drawLibrary(); const h = location.hash.slice(1); if (h === 'read' || h === 'notes') { const b = lastBook(); if (b) openBook(b); }
  connect().catch(e => { console.warn(e); cloudState = 'off'; showSync(); });
  if (memOnly) toast('เบราว์เซอร์นี้ไม่ให้เก็บไฟล์ในเครื่อง งานจะอยู่เฉพาะที่ซิงก์แล้ว');
})();
}
