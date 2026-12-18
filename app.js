'use strict';
/* ================================================================
   GreenPlan — прототип SaaS для планировки участка
   Хранение: localStorage. Данные проекта: state (см. defaultState).
   ================================================================ */

const $ = s => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const PPM = 40;               // пикселей на метр (при zoom = 1)
const LS_KEY = 'greenplan.v1';
const PROJ_LIST_KEY = 'greenplan.projects.v1';
const PROJ_KEY = id => 'greenplan.proj.' + id;

/* ================================================================
   IndexedDB — обёртка (используется библиотекой текстур)
   ================================================================ */
function idbReq(rq) { return new Promise((res, rej) => { rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); }); }
function idbOpen() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('greenplan-texlib', 1);
    rq.onupgradeneeded = () => {
      const db = rq.result;
      if (!db.objectStoreNames.contains('textures')) db.createObjectStore('textures', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
const idbAll = (db, st) => idbReq(db.transaction(st).objectStore(st).getAll());
const idbGet = (db, st, k) => idbReq(db.transaction(st).objectStore(st).get(k));
const idbPut = (db, st, v, k) => idbReq(db.transaction(st, 'readwrite').objectStore(st).put(v, k));
const idbDel = (db, st, k) => idbReq(db.transaction(st, 'readwrite').objectStore(st).delete(k));

/* ================================================================
   Библиотека текстур — ОТДЕЛЬНОЕ хранилище, не входит в проект.
   Создаётся при первом запуске приложения.
   Режимы: 'idb' — внутреннее хранилище браузера (по умолчанию),
           'fs'  — папка на диске (File System Access API, Chrome/Edge):
                   каждая текстура сохраняется файлом «Имя.png»,
                   рядом ведётся опись textures.json.
   ================================================================ */
const TexLib = {
  entries: [],          // {id, name, desc, src, fileName?, savedAt}
  mode: 'idb',
  dir: null,
  dirName: '',
  rootName: '',         // где лежит папка Assets (для подписи в интерфейсе)
  needGesture: false,   // папка подключена, но браузер ждёт клика для возврата доступа
  manifest: 'textures.json',
  created: false,       // true — библиотека создана при этом запуске (первый запуск)
  _db: null,

  async init() {
    this._db = await idbOpen();
    if (!(await idbGet(this._db, 'kv', 'created'))) {
      await idbPut(this._db, 'kv', Date.now(), 'created');
      this.created = true;
    }
    const rows = await idbAll(this._db, 'textures');
    this.entries = rows.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
    try {
      const dh = await idbGet(this._db, 'kv', 'dir');
      if (dh && typeof dh.queryPermission === 'function') {
        this.dir = dh; this.dirName = 'Assets';
        this.rootName = (await idbGet(this._db, 'kv', 'dirRoot')) || '';
        const perm = await dh.queryPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          this.mode = 'fs';
          await this.syncFromDir();
        } else {
          this.needGesture = true;
        }
      }
    } catch (e) { console.warn('TexLib: папка недоступна', e); }
  },

  slug(name) {
    return String(name).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 60).trim() || 'Текстура';
  },
  extOf(src) {
    const m = /^data:image\/([a-z+]+)/i.exec(src || '');
    return { 'jpeg': '.jpg', 'svg+xml': '.svg', 'webp': '.webp', 'png': '.png' }[(m && m[1].toLowerCase()) || 'png'] || '.png';
  },
  async fileToDataURL(fn) {
    const fh = await this.dir.getFileHandle(fn);
    const f = await fh.getFile();
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.readAsDataURL(f);
    });
  },
  async writeTexFile(t) {
    const ext = this.extOf(t.src);
    const base = this.slug(t.name);
    let fn = base + ext, i = 2;
    for (;;) {
      try { await this.dir.getFileHandle(fn); fn = base + '-' + (i++) + ext; }
      catch (e) { break; }
    }
    const blob = await (await fetch(t.src)).blob();
    const fh = await this.dir.getFileHandle(fn, { create: true });
    const w = await fh.createWritable();
    await w.write(blob); await w.close();
    return fn;
  },
  async writeManifest() {
    if (!this.dir || this.needGesture) return;
    try {
      const data = {
        app: 'GreenPlan', version: 1, updated: new Date().toISOString(),
        textures: this.entries.map(({ id, name, desc, fileName, savedAt }) => ({ id, name, desc, fileName, savedAt })),
      };
      const fh = await this.dir.getFileHandle(this.manifest, { create: true });
      const w = await fh.createWritable();
      await w.write(JSON.stringify(data, null, 2)); await w.close();
    } catch (e) { console.warn('TexLib: не удалось записать textures.json', e); }
  },
  /* импорт текстур из подключённой папки: сначала по описи, потом картинки-«сироты» */
  async syncFromDir() {
    if (!this.dir || this.needGesture) return;
    let man = null;
    try {
      const fh = await this.dir.getFileHandle(this.manifest);
      man = JSON.parse(await (await fh.getFile()).text());
    } catch (e) { man = null; }
    const byFile = new Map();
    if (man && Array.isArray(man.textures)) {
      for (const m of man.textures) if (m && m.id && m.name && m.fileName) byFile.set(m.fileName, m);
    }
    const names = [];
    for await (const [name, h] of this.dir.entries()) if (h.kind === 'file') names.push(name);
    const imported = [];
    for (const [fn, m] of byFile) {
      if (this.entries.some(e => e.id === m.id) || !names.includes(fn)) continue;
      try { imported.push({ id: m.id, name: m.name, desc: m.desc || '', src: await this.fileToDataURL(fn), fileName: fn, savedAt: m.savedAt || Date.now() }); }
      catch (e) { console.warn('TexLib: файл не прочитан', fn, e); }
    }
    const IMG = /\.(png|jpe?g|svg|webp|gif|bmp)$/i;
    for (const fn of names) {
      if (fn === this.manifest || !IMG.test(fn)) continue;
      if (byFile.has(fn) || this.entries.some(e => e.fileName === fn)) continue;
      try { imported.push({ id: uid(), name: fn.replace(/\.[^.]+$/, ''), desc: '', src: await this.fileToDataURL(fn), fileName: fn, savedAt: Date.now() }); }
      catch (e) { console.warn('TexLib: файл не прочитан', fn, e); }
    }
    for (const t of imported) { await idbPut(this._db, 'textures', t); this.entries.push(t); }
    if (imported.length || man) await this.writeManifest();
  },
  async add(name, desc, src) {
    const t = { id: uid(), name, desc, src, savedAt: Date.now() };
    if (this.mode === 'fs' && !this.needGesture) {
      try { t.fileName = await this.writeTexFile(t); await this.writeManifest(); }
      catch (e) { console.warn('TexLib: не удалось записать файл в папку', e); }
    }
    await idbPut(this._db, 'textures', t);
    this.entries.push(t);
    return t;
  },
  async remove(id) {
    const t = this.entries.find(e => e.id === id);
    if (!t) return;
    await idbDel(this._db, 'textures', id);
    this.entries = this.entries.filter(e => e.id !== id);
    if (this.mode === 'fs' && !this.needGesture && t.fileName) {
      try { await this.dir.removeEntry(t.fileName); } catch (e) {}
      await this.writeManifest();
    }
  },
  /* подключение папки: создаём (или находим) внутри выбранной папки подпапку Assets;
     сначала пробуем вернуть доступ к уже выбранной, иначе выбор новой */
  async connectFolder() {
    if (this.dir && this.needGesture && typeof this.dir.requestPermission === 'function') {
      const p = await this.dir.requestPermission({ mode: 'readwrite' });
      if (p === 'granted') {
        this.needGesture = false; this.mode = 'fs';
        await this.syncFromDir();
        return;
      }
    }
    if (!window.showDirectoryPicker) throw new Error('Браузер не поддерживает выбор папки. Подойдут Chrome или Edge на компьютере.');
    const dh = await window.showDirectoryPicker({ id: 'greenplan-assets', mode: 'readwrite' });
    let assets;
    try { assets = await dh.getDirectoryHandle('Assets', { create: true }); }
    catch (e) { throw new Error('Не удалось создать папку Assets: ' + e.message); }
    this.dir = assets; this.dirName = 'Assets'; this.rootName = dh.name;
    this.mode = 'fs'; this.needGesture = false;
    await idbPut(this._db, 'kv', assets, 'dir');
    await idbPut(this._db, 'kv', dh.name, 'dirRoot');
    await this.syncFromDir();
    for (const t of this.entries) {
      if (!t.fileName) {
        try { t.fileName = await this.writeTexFile(t); await idbPut(this._db, 'textures', t); }
        catch (e) { console.warn('TexLib: файл не записан', t.name, e); }
      }
    }
    await this.writeManifest();
  },
  isOnDisk() { return this.mode === 'fs' && !this.needGesture; },
};

/* ================================================================
   Хранилище проектов в браузере (вкладка «Открыть проект»)
   ================================================================ */
function projMetaList() {
  try { return JSON.parse(localStorage.getItem(PROJ_LIST_KEY)) || []; } catch (e) { return []; }
}
function setProjMetaList(list) {
  try { localStorage.setItem(PROJ_LIST_KEY, JSON.stringify(list)); } catch (e) { console.warn(e); }
}
function saveProjectToBrowser() {
  if (!state.projectId) state.projectId = uid();
  state.savedAt = new Date().toISOString();
  try {
    localStorage.setItem(PROJ_KEY(state.projectId), JSON.stringify(state));
  } catch (e) {
    alert('Не удалось сохранить в браузере — хранилище переполнено. Сохраните проект в файл (.json).');
    return false;
  }
  const list = projMetaList().filter(p => p.id !== state.projectId);
  list.unshift({ id: state.projectId, name: state.name, savedAt: state.savedAt, count: state.objects.length });
  setProjMetaList(list);
  save();
  flashSaveNote('Сохранено в браузере: «' + state.name + '» · ' + new Date().toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }));
  return true;
}
function openProjectFromBrowser(id) {
  let s = null;
  try { s = normalizeState(JSON.parse(localStorage.getItem(PROJ_KEY(id)) || 'null')); } catch (e) {}
  if (!s) { alert('Проект не найден или повреждён.'); return; }
  state = s;
  selectedId = null; undoStack = []; redoStack = [];
  relinkProjectTextures();
  closeProjectsModal();
  fitView(); afterStateChange();
  flashSaveNote('Открыт проект: «' + s.name + '»');
}
function deleteProjectFromBrowser(id) {
  const meta = projMetaList().find(p => p.id === id);
  if (!meta) return;
  if (!confirm('Удалить сохранённый проект «' + meta.name + '» из браузера?')) return;
  localStorage.removeItem(PROJ_KEY(id));
  setProjMetaList(projMetaList().filter(p => p.id !== id));
  renderProjectsList();
  if (state.projectId === id) state.projectId = null;
}
function renderProjectsList() {
  const box = $('#projListBody');
  if (!box) return;
  const list = projMetaList();
  if (!list.length) {
    box.innerHTML = '<p class="empty-note" style="padding:18px 0;text-align:center">Здесь пока нет сохранённых проектов.<br>Вкладка «Сохранить проект» → «Сохранить в браузере».</p>';
    return;
  }
  box.innerHTML = list.map(p => `
    <div class="proj-row${p.id === state.projectId ? ' current' : ''}">
      <span class="pinfo">
        <div class="pname">${esc(p.name)}${p.id === state.projectId ? ' <span class="lib-badge">открыт сейчас</span>' : ''}</div>
        <div class="pmeta">Сохранён ${new Date(p.savedAt).toLocaleString('ru', { day: '2-digit', month: 'long', hour: '2-digit', minute: '2-digit' })} · объектов: ${p.count ?? '—'}</div>
      </span>
      <button class="btn primary" data-open="${p.id}">Открыть</button>
      <button class="btn ghost danger" data-del="${p.id}" title="Удалить из браузера">✕</button>
    </div>`).join('');
  box.querySelectorAll('[data-open]').forEach(b => { b.onclick = () => openProjectFromBrowser(b.dataset.open); });
  box.querySelectorAll('[data-del]').forEach(b => { b.onclick = () => deleteProjectFromBrowser(b.dataset.del); });
}
function openProjectsModal() { renderProjectsList(); $('#projectsModal').hidden = false; }
function closeProjectsModal() { $('#projectsModal').hidden = true; }

/* ================================================================
   Связка проекта с библиотекой текстур
   ================================================================ */
/* подтянуть из библиотеки свежие версии текстур, уже используемых проектом */
function relinkProjectTextures() {
  let changed = false;
  for (const t of (state.textures || [])) {
    if (!t.libId) continue;
    const L = TexLib.entries.find(e => e.id === t.libId);
    if (L && (t.src !== L.src || t.name !== L.name || t.desc !== L.desc)) {
      t.name = L.name; t.desc = L.desc; t.src = L.src; changed = true;
    }
  }
  if (changed) save();
}
/* подключить текстуру из библиотеки к проекту (id в проекте = id в библиотеке) */
function ensureTextureLinked(libId) {
  let t = (state.textures || []).find(x => x.libId === libId);
  if (t) return t.id;
  const L = TexLib.entries.find(e => e.id === libId);
  if (!L) return null;
  t = { id: libId, libId, name: L.name, desc: L.desc, src: L.src };
  state.textures = state.textures || [];
  state.textures.push(t);
  save();
  renderWorld();
  return t.id;
}

let saveNoteTimer = null;
function flashSaveNote(text) {
  const el = $('#saveNote');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('fade');
  clearTimeout(saveNoteTimer);
  saveNoteTimer = setTimeout(() => el.classList.add('fade'), 3500);
}

/* ---------------- встроенные иконки растений (вид 100x100) ---------------- */
function shade(hex, amt) {    // amt: -1..1
  const n = parseInt(hex.slice(1), 16);
  let r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  if (amt >= 0) { r += (255 - r) * amt; g += (255 - g) * amt; b += (255 - b) * amt; }
  else { r *= 1 + amt; g *= 1 + amt; b *= 1 + amt; }
  return '#' + ((1 << 24) + (Math.round(r) << 16) + (Math.round(g) << 8) + Math.round(b)).toString(16).slice(1);
}

const BUILTIN_ICONS = {
  birch(c) {
    const l = shade(c, .28);
    return `<rect x="46" y="52" width="7" height="42" rx="2" fill="#E9E5DA"/>
      <rect x="47" y="62" width="3" height="2" fill="#6B6B60"/><rect x="50" y="74" width="2.4" height="2" fill="#6B6B60"/><rect x="47" y="84" width="2.8" height="2" fill="#6B6B60"/>
      <circle cx="50" cy="36" r="27" fill="${c}"/><circle cx="36" cy="46" r="16" fill="${c}"/><circle cx="65" cy="46" r="15" fill="${c}"/>
      <circle cx="42" cy="30" r="10" fill="${l}" opacity=".55"/>`;
  },
  pine(c) {
    const d = shade(c, -.25);
    return `<rect x="46" y="62" width="8" height="32" rx="2" fill="#6B4F35"/>
      <polygon points="50,4 22,44 78,44" fill="${c}"/>
      <polygon points="50,26 16,68 84,68" fill="${c}"/>
      <polygon points="50,48 10,92 90,92" fill="${d}"/>`;
  },
  spruce(c) {
    const d = shade(c, -.2);
    return `<rect x="47" y="70" width="6" height="24" rx="2" fill="#5C4630"/>
      <polygon points="50,2 32,30 68,30" fill="${c}"/>
      <polygon points="50,20 27,52 73,52" fill="${c}"/>
      <polygon points="50,40 22,74 78,74" fill="${d}"/>`;
  },
  oak(c) {
    const l = shade(c, .25);
    return `<path d="M45 94 L45 60 Q45 52 38 46 L42 42 Q50 50 50 58 Q50 50 58 42 L62 46 Q55 52 55 60 L55 94 Z" fill="#6B4F35"/>
      <circle cx="33" cy="44" r="18" fill="${c}"/><circle cx="67" cy="44" r="18" fill="${c}"/>
      <circle cx="50" cy="30" r="21" fill="${c}"/><circle cx="50" cy="52" r="17" fill="${c}"/>
      <circle cx="42" cy="26" r="9" fill="${l}" opacity=".5"/>`;
  },
  bush(c) {
    const l = shade(c, .3);
    return `<ellipse cx="50" cy="90" rx="30" ry="4" fill="rgba(0,0,0,.12)"/>
      <circle cx="28" cy="66" r="19" fill="${c}"/><circle cx="72" cy="66" r="19" fill="${c}"/>
      <circle cx="50" cy="48" r="24" fill="${c}"/>
      <circle cx="42" cy="40" r="10" fill="${l}" opacity=".5"/>`;
  },
  flower(c) {
    return `<path d="M50 96 Q48 74 50 58" stroke="#4E7A3A" stroke-width="4" fill="none" stroke-linecap="round"/>
      <path d="M50 82 Q38 78 32 66 Q46 66 50 78 Z" fill="#5C8A4E"/>
      <path d="M50 72 Q62 70 68 58 Q54 60 50 70 Z" fill="#5C8A4E"/>
      <g fill="${c}"><circle cx="50" cy="30" r="10"/><circle cx="64" cy="40" r="10"/><circle cx="59" cy="55" r="10"/><circle cx="41" cy="55" r="10"/><circle cx="36" cy="40" r="10"/></g>
      <circle cx="50" cy="43" r="8" fill="#E9C46A"/>`;
  },
  grass(c) {
    return `<ellipse cx="50" cy="92" rx="26" ry="4" fill="rgba(0,0,0,.1)"/>
      <g stroke="${c}" stroke-width="4" fill="none" stroke-linecap="round">
        <path d="M50 92 Q48 62 40 44"/><path d="M50 92 Q52 60 62 42"/>
        <path d="M50 92 Q42 66 28 58"/><path d="M50 92 Q60 68 74 60"/>
        <path d="M50 92 Q50 58 50 34"/>
      </g>`;
  },
  hedge(c) {
    const d = shade(c, -.22), l = shade(c, .25);
    return `<ellipse cx="50" cy="92" rx="28" ry="4" fill="rgba(0,0,0,.12)"/>
      <rect x="26" y="10" width="48" height="80" rx="24" fill="${c}"/>
      <rect x="34" y="18" width="14" height="30" rx="7" fill="${l}" opacity=".45"/>
      <path d="M50 20 v58" stroke="${d}" stroke-width="3" opacity=".5"/>`;
  },
};
const BUILTIN_NAMES = {
  birch: 'Крона', pine: 'Хвойное', spruce: 'Ель', oak: 'Широкая крона',
  bush: 'Куст', flower: 'Цветок', grass: 'Трава', hedge: 'Живая изгородь',
};

function iconContent(p) {
  if (p.iconType === 'image' && p.icon) {
    return `<image href="${p.icon}" x="0" y="0" width="100" height="100" preserveAspectRatio="xMidYMid meet"/>`;
  }
  return (BUILTIN_ICONS[p.icon] || BUILTIN_ICONS.bush)(p.iconColor || '#4E7A3A');
}
function plantThumbSVG(p, size = 40) {  // для панелей (иконка целиком)
  return `<svg viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">${iconContent(p)}</svg>`;
}

/* ---------------- встроенные иконки объектов (вид сверху) ---------------- */
const BUILTIN_PROP_ICONS = {
  bench(c) {
    return `<rect x="10" y="30" width="80" height="40" rx="6" fill="${c}"/>
      <line x1="14" y1="40" x2="86" y2="40" stroke="rgba(0,0,0,.25)" stroke-width="3"/>
      <line x1="14" y1="50" x2="86" y2="50" stroke="rgba(0,0,0,.25)" stroke-width="3"/>
      <line x1="14" y1="60" x2="86" y2="60" stroke="rgba(0,0,0,.25)" stroke-width="3"/>
      <rect x="8" y="26" width="6" height="48" rx="3" fill="${shade(c, -.3)}"/>
      <rect x="86" y="26" width="6" height="48" rx="3" fill="${shade(c, -.3)}"/>`;
  },
  fountain(c) {
    return `<circle cx="50" cy="50" r="40" fill="#9FA8A0" stroke="#7C857D" stroke-width="3"/>
      <circle cx="50" cy="50" r="30" fill="${c}"/>
      <circle cx="50" cy="50" r="16" fill="#B7D4E8"/>
      <circle cx="50" cy="50" r="6" fill="#E8F2F8"/>`;
  },
  umbrella(c) {
    let seg = '';
    for (let i = 0; i < 8; i++) {
      const a = Math.PI / 4 * i;
      seg += `<path d="M50 50 L${(50 + 42 * Math.cos(a - .39)).toFixed(1)} ${(50 + 42 * Math.sin(a - .39)).toFixed(1)} A42 42 0 0 1 ${(50 + 42 * Math.cos(a + .39)).toFixed(1)} ${(50 + 42 * Math.sin(a + .39)).toFixed(1)} Z" fill="${i % 2 ? shade(c, .3) : c}"/>`;
    }
    return `<circle cx="50" cy="50" r="42" fill="${c}"/>${seg}<circle cx="50" cy="50" r="4" fill="#5C4630"/>`;
  },
  firepit(c) {
    return `<circle cx="50" cy="50" r="38" fill="#8D8D86"/>
      <circle cx="50" cy="50" r="30" fill="#5A544C"/>
      <path d="M50 24 Q64 40 58 54 Q66 50 64 62 Q58 74 50 74 Q42 74 36 62 Q34 50 42 54 Q36 40 50 24 Z" fill="${c}"/>
      <path d="M50 40 Q56 50 52 60 Q56 58 55 64 Q52 70 50 70 Q48 70 45 64 Q44 58 48 60 Q44 50 50 40 Z" fill="#E9C46A"/>`;
  },
  bbq(c) {
    return `<rect x="14" y="26" width="72" height="48" rx="10" fill="#3A3A38"/>
      <g stroke="${c}" stroke-width="3">${[0, 1, 2, 3, 4].map(i => `<line x1="${24 + i * 13}" y1="32" x2="${24 + i * 13}" y2="68"/>`).join('')}</g>
      <rect x="44" y="74" width="12" height="16" rx="3" fill="#5C4630"/>`;
  },
  pergola(c) {
    return `<rect x="12" y="12" width="76" height="76" rx="4" fill="none" stroke="${c}" stroke-width="6"/>
      <g stroke="${shade(c, .25)}" stroke-width="4">${[0, 1, 2, 3, 4, 5].map(i => `<line x1="${12 + i * 15.2}" y1="14" x2="${12 + i * 15.2}" y2="86"/>`).join('')}</g>`;
  },
};
const BUILTIN_PROP_NAMES = { bench: 'Скамейка', fountain: 'Фонтан', umbrella: 'Зонтик', firepit: 'Костровая', bbq: 'Мангал', pergola: 'Пергола' };
function propIconContent(p) {
  if (p.iconType === 'image' && p.icon) {
    return `<image href="${p.icon}" x="0" y="0" width="100" height="100" preserveAspectRatio="xMidYMid meet"/>`;
  }
  return (BUILTIN_PROP_ICONS[p.icon] || BUILTIN_PROP_ICONS.bench)(p.iconColor || '#8A6B4F');
}
function propThumbSVG(p, size = 40) {
  return `<svg viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">${propIconContent(p)}</svg>`;
}

/* ---------------- кривая Безье через вершины (Catmull-Rom → Cubic) ---------------- */
function smoothPath(pts) {
  const n = pts.length;
  if (n < 3) return pathFromPts(pts);
  const P = i => pts[((i % n) + n) % n];
  let d = `M${(pts[0].x * PPM).toFixed(2)},${(pts[0].y * PPM).toFixed(2)}`;
  for (let i = 0; i < n; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C${(c1x * PPM).toFixed(2)},${(c1y * PPM).toFixed(2)} ${(c2x * PPM).toFixed(2)},${(c2y * PPM).toFixed(2)} ${(p2.x * PPM).toFixed(2)},${(p2.y * PPM).toFixed(2)}`;
  }
  return d + ' Z';
}
const coverPath = o => o.smooth ? smoothPath(o.pts) : pathFromPts(o.pts);

/* ---------------- состояние по умолчанию ---------------- */
function defaultPlants() {
  const mk = (name, cat, icon, color, size, label = 0) =>
    ({ id: uid(), name, cat, iconType: 'builtin', icon, iconColor: color, size, showLabel: label });
  return [
    mk('Берёза', 'Дерево', 'birch', '#7BA05B', 6),
    mk('Сосна', 'Дерево', 'pine', '#2E5D3B', 8),
    mk('Ель', 'Дерево', 'spruce', '#35624A', 5),
    mk('Дуб', 'Дерево', 'oak', '#4E7A3A', 10),
    mk('Куст сирени', 'Кустарник', 'bush', '#5C8A4E', 3),
    mk('Туя', 'Кустарник', 'hedge', '#3C6E47', 2.5),
    mk('Роза', 'Цветник', 'flower', '#C2566E', 0.9),
    mk('Лаванда', 'Цветник', 'flower', '#7C6BAE', 0.6),
    mk('Ковыль', 'Газон и травы', 'grass', '#A9A262', 0.7),
    mk('Мох', 'Почвопокровное', 'bush', '#4F7A52', 0.5),
  ];
}
function defaultState() {
  const plants = defaultPlants();
  const lBuild = uid(), lPlant = uid(), lCover = uid();
  return {
    name: 'Мой участок',
    plot: { w: 20, d: 15 },
    layers: [
      { id: lBuild, name: 'Строения', visible: true },
      { id: lPlant, name: 'Растения', visible: true },
      { id: lCover, name: 'Покрытие', visible: true },
    ],
    activeLayer: lPlant,
    objects: [],
    plants,
    props: defaultProps(),
    textures: [],
  };
}
function defaultProps() {
  const mk = (name, icon, color, size) => ({ id: uid(), name, iconType: 'builtin', icon, iconColor: color, size });
  return [
    mk('Лавочка', 'bench', '#8A6B4F', 1.5),
    mk('Фонтан', 'fountain', '#7FA6C9', 2.5),
    mk('Зонтик', 'umbrella', '#C2566E', 2),
    mk('Костровая чаша', 'firepit', '#E07A3F', 1.2),
    mk('Мангал', 'bbq', '#8D8D86', 0.8),
    mk('Пергола', 'pergola', '#9C6B4F', 3),
  ];
}

let state = null;
const view = { zoom: 1, panX: 0, panY: 0 };
let selectedId = null;
let tool = 'select';           // select | place | rect
let placingPlantId = null;
let ghost = null;              // {x,y} в метрах
let drag = null;               // текущее перетаскивание
let polyDraft = null;          // черновик полигона {kind:'poly'|'cover', pts:[], cur}
let circDraft = null;          // черновик круга {x,y,cur,r}
let lastPolyClick = { t: 0, x: 0, y: 0 };
let dimBuf = '';               // буфер числового ввода длины (CAD-стиль)
let tabLock = false;           // TAB: направление закреплено, точки ставятся с точной длиной
let placingPropId = null;
let dragLayerId = null;
let clipboard = null;           // внутренний буфер обмена (копия объекта)
let measure = null;             // измерение линейкой {a, b, done}
let lastSnap = null;            // вершина-привязка под курсором (для маркера)
const snapOn = () => { const el = $('#snapGrid'); return el ? el.checked : false; };
const snapObjsOn = () => { const el = $('#snapObjects'); return el ? el.checked : true; };
const snap = v => snapOn() ? Math.round(v * 2) / 2 : Math.round(v * 1000) / 1000;
/* ---------------- привязки в стиле Archicad ----------------
   Точки существующих объектов: вершины/углы (приоритет 0), центры (1),
   середины рёбер и квадранты окружностей (2), проекции на рёбра (3).
   Работает при создании ЛЮБЫХ объектов, линейке, редактировании вершин
   и перемещении объектов. Скрытые слои в привязке не участвуют. */
const SNAP_LABELS = {
  vertex: 'вершина', corner: 'угол участка', center: 'центр',
  quad: 'окружность', mid: 'середина ребра', edge: 'на ребре',
};
function projOnSeg(m, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const L2 = dx * dx + dy * dy;
  if (L2 < 1e-12) return null;
  const t = clamp(((m.x - a.x) * dx + (m.y - a.y) * dy) / L2, 0, 1);
  return { x: a.x + t * dx, y: a.y + t * dy };
}
function collectSnap(excludeId) {
  const pts = [], edges = [], circles = [];
  const W = state.plot.w, D = state.plot.d;
  for (const c of [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: 0, y: D }, { x: W, y: D }])
    pts.push({ x: c.x, y: c.y, kind: 'corner', pri: 0 });
  for (const o of state.objects) {
    if (o.id === excludeId || !layerVisible(o.layerId)) continue;
    if (o.pts && (o.type === 'cover' || o.type === 'building')) {
      const n = o.pts.length, c = centroid(o.pts);
      const rot = (o.rot || 0) * Math.PI / 180, cos = Math.cos(rot), sin = Math.sin(rot);
      const tf = p => ({ x: c.x + (p.x - c.x) * cos - (p.y - c.y) * sin, y: c.y + (p.x - c.x) * sin + (p.y - c.y) * cos });
      const wp = o.pts.map(tf);
      for (let i = 0; i < n; i++) {
        pts.push({ x: wp[i].x, y: wp[i].y, kind: 'vertex', pri: 0, oid: o.id, vi: i });
        const a = wp[i], b = wp[(i + 1) % n];
        pts.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, kind: 'mid', pri: 2 });
        edges.push({ a, b });
      }
      pts.push({ x: c.x, y: c.y, kind: 'center', pri: 1 });
    } else if (o.type === 'building' && o.shape === 'circle') {
      pts.push({ x: o.x, y: o.y, kind: 'center', pri: 1 });
      for (const [dx, dy] of [[o.r, 0], [-o.r, 0], [0, o.r], [0, -o.r]])
        pts.push({ x: o.x + dx, y: o.y + dy, kind: 'quad', pri: 2 });
      circles.push({ x: o.x, y: o.y, r: o.r });
    } else if (o.type === 'building') {
      const hw = (o.w || 0) / 2, hh = (o.h || 0) / 2;
      const rot = (o.rot || 0) * Math.PI / 180, cos = Math.cos(rot), sin = Math.sin(rot);
      const cor = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]
        .map(([lx, ly]) => ({ x: o.x + lx * cos - ly * sin, y: o.y + lx * sin + ly * cos }));
      for (let i = 0; i < 4; i++) {
        pts.push({ x: cor[i].x, y: cor[i].y, kind: 'vertex', pri: 0 });
        edges.push({ a: cor[i], b: cor[(i + 1) % 4] });
      }
      pts.push({ x: o.x, y: o.y, kind: 'center', pri: 1 });
    } else if (o.type === 'plant' || o.type === 'prop' || o.type === 'text') {
      if (typeof o.x === 'number' && typeof o.y === 'number')
        pts.push({ x: o.x, y: o.y, kind: 'center', pri: o.type === 'text' ? 3 : 1 });
    }
  }
  return { pts, edges, circles };
}
function snapWorld(m, opts = {}) {
  lastSnap = null;
  if (snapObjsOn()) {
    const thr = 12 / (PPM * view.zoom);
    const { pts, edges, circles } = collectSnap(opts.excludeId);
    let best = null, bestPri = 99, bestD = thr;
    for (const p of pts) {
      if (opts.excludePt && p.oid === opts.excludePt.id && p.vi === opts.excludePt.vi) continue;
      const d = Math.hypot(p.x - m.x, p.y - m.y);
      if (d > thr) continue;
      if (!best || p.pri < bestPri || (p.pri === bestPri && d < bestD)) { best = p; bestPri = p.pri; bestD = d; }
    }
    if (!best) {   // проекции на рёбра и окружности — если рядом нет характерных точек
      let bd = thr;
      for (const e of edges) {
        const q = projOnSeg(m, e.a, e.b);
        if (!q) continue;
        const d = Math.hypot(q.x - m.x, q.y - m.y);
        if (d < bd) { bd = d; best = { x: q.x, y: q.y, kind: 'edge' }; }
      }
      for (const c of circles) {
        const dx = m.x - c.x, dy = m.y - c.y, d = Math.hypot(dx, dy);
        if (d < 1e-9) continue;
        const dd = Math.abs(d - c.r);
        if (dd < bd) { bd = dd; best = { x: c.x + dx / d * c.r, y: c.y + dy / d * c.r, kind: 'edge' }; }
      }
    }
    if (best) { lastSnap = { x: best.x, y: best.y, kind: best.kind }; return { x: best.x, y: best.y }; }
  }
  return { x: snap(m.x), y: snap(m.y) };
}
/* Точная постановка вершины повёрнутого полигона: отображаемая вершина
   (с учётом поворота вокруг центроида) должна попасть в мировую точку t.
   Решаем линейную систему: ((n-1)R + I)/n · p = t − (I−R)S/n, S — сумма остальных вершин. */
function placeRotatedVertex(o, vi, t) {
  const n = o.pts.length, rot = (o.rot || 0) * Math.PI / 180;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) if (i !== vi) { sx += o.pts[i].x; sy += o.pts[i].y; }
  const a = ((n - 1) * cos + 1) / n, b = -(n - 1) * sin / n, c = (n - 1) * sin / n;
  const bx = t.x - ((1 - cos) * sx + sin * sy) / n;
  const by = t.y - ((1 - cos) * sy - sin * sx) / n;
  const det = a * a + c * c;   // = a*d − b*c при d=a, b=−c; всегда > 0 при n ≥ 3
  return { x: (a * bx - b * by) / det, y: (a * by - c * bx) / det };
}
let undoStack = [], redoStack = [];

/* ---------------- сохранение ---------------- */
function save() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { console.warn(e); }
}
function normalizeState(s) {
  if (!s || typeof s !== 'object') return null;
  if (!s.plot || !Array.isArray(s.layers) || !Array.isArray(s.objects) || !Array.isArray(s.plants)) return null;
  s.plot = { ...s.plot, w: clamp(parseFloat(s.plot.w) || 20, 2, 500), d: clamp(parseFloat(s.plot.d) || 15, 2, 500) };
  s.name = typeof s.name === 'string' && s.name.trim() ? s.name : 'Мой участок';
  if (!s.plants.length) s.plants = defaultPlants();
  s.props = Array.isArray(s.props) ? s.props : defaultProps();
  s.textures = (Array.isArray(s.textures) ? s.textures : []).filter(t => t && t.id && t.name && typeof t.src === 'string');
  if (!s.layers.length) s.layers = [{ id: uid(), name: 'Слой 1', visible: true }];
  for (const l of s.layers) if (typeof l.visible !== 'boolean') l.visible = true;
  if (!s.layers.some(l => l.id === s.activeLayer)) s.activeLayer = s.layers[0].id;
  s.objects = s.objects.filter(o => o && o.id && o.type);
  for (const o of s.objects) {
    if (o.type === 'prop' && !o.propId && o.plantId) { o.propId = o.plantId; delete o.plantId; }
    if (!s.layers.some(l => l.id === o.layerId)) o.layerId = s.activeLayer;   // объект-«сирота» иначе невидим
  }
  return s;
}
function load() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return false;
    const s = normalizeState(JSON.parse(raw));
    if (s) { state = s; return true; }
  } catch (e) { console.warn(e); }
  return false;
}
function pushHistory() {
  undoStack.push(JSON.stringify(state));
  if (undoStack.length > 60) undoStack.shift();
  redoStack.length = 0;
}
/* «Живые» правки (color picker, range): снимок ДО первого изменения,
   фиксация в истории по onchange — иначе undo возвращал уже изменённое состояние. */
let liveSnapshot = null;
function beginLive() { if (liveSnapshot == null) liveSnapshot = JSON.stringify(state); }
function commitLive() {
  if (liveSnapshot == null) return;
  undoStack.push(liveSnapshot);
  if (undoStack.length > 60) undoStack.shift();
  redoStack.length = 0;
  liveSnapshot = null;
  save();
}
function undo() {
  if (!undoStack.length) return;
  redoStack.push(JSON.stringify(state));
  state = JSON.parse(undoStack.pop());
  selectedId = null; liveSnapshot = null; afterStateChange();
}
function redo() {
  if (!redoStack.length) return;
  undoStack.push(JSON.stringify(state));
  state = JSON.parse(redoStack.pop());
  selectedId = null; liveSnapshot = null; afterStateChange();
}
function afterStateChange() {
  if (!getLayer(state.activeLayer)) state.activeLayer = state.layers[0]?.id || null;
  if (selectedId && !getObj(selectedId)) selectedId = null;
  save(); render();
}

/* ---------------- доступ к данным ---------------- */
const getPlant = id => state.plants.find(p => p.id === id);
const getProp = id => (state.props || []).find(p => p.id === id);
const getObj = id => state.objects.find(o => o.id === id);
const getLayer = id => state.layers.find(l => l.id === id);
const layerLocked = id => { const l = state.layers.find(x => x.id === id); return !!(l && l.locked); };
const layerVisible = id => { const l = getLayer(id); return l && l.visible; };

/* ---------------- координаты ---------------- */
const stage = $('#stage');
function clientToPx(e) {   // пиксели "мира" (1 метр = PPM px)
  const r = stage.getBoundingClientRect();
  return {
    x: (e.clientX - r.left - view.panX) / view.zoom,
    y: (e.clientY - r.top - view.panY) / view.zoom,
  };
}
const pxToM = p => ({ x: p.x / PPM, y: p.y / PPM });

/* ================================================================
   Рендер холста
   ================================================================ */
/* ---------------- геометрия: полигоны ---------------- */
const centroid = pts => ({ x: pts.reduce((a, p) => a + p.x, 0) / pts.length, y: pts.reduce((a, p) => a + p.y, 0) / pts.length });
function polyArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += a.x * b.y - b.x * a.y; }
  return Math.abs(s) / 2;
}
function polyPerim(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += Math.hypot(b.x - a.x, b.y - a.y); }
  return s;
}
const pathFromPts = pts => 'M' + pts.map(p => `${(p.x * PPM).toFixed(2)},${(p.y * PPM).toFixed(2)}`).join(' L') + ' Z';
const objCenterPx = o => o.pts
  ? { x: centroid(o.pts).x * PPM, y: centroid(o.pts).y * PPM }
  : { x: (o.x || 0) * PPM, y: (o.y || 0) * PPM };

/* ---------------- пресеты покрытий ---------------- */
const COVERS = {
  grass:  { name: 'Трава',     fill: '#8FBF77', deco: 'speckle', decoColor: 'rgba(70,110,50,.5)' },
  lawn:   { name: 'Газон',     fill: '#A8CE8F', deco: 'stripe',  decoColor: 'rgba(120,160,90,.45)' },
  soil:   { name: 'Грунт',     fill: '#8A6B4F', deco: 'speckle', decoColor: 'rgba(60,42,28,.5)' },
  sand:   { name: 'Песок',     fill: '#D9C89E', deco: 'speckle', decoColor: 'rgba(160,140,90,.5)' },
  gravel: { name: 'Гравий',    fill: '#BDB8AC', deco: 'dots',    decoColor: 'rgba(90,85,75,.55)' },
  paver:  { name: 'Брусчатка', fill: '#ABA192', deco: 'grid',    decoColor: 'rgba(70,62,52,.4)' },
  mulch:  { name: 'Мульча',    fill: '#6E5138', deco: 'speckle', decoColor: 'rgba(30,20,12,.5)' },
  water:  { name: 'Вода',      fill: '#7FA6C9', deco: 'wave',    decoColor: 'rgba(255,255,255,.4)' },
};
function coverDefs() {
  let s = '<defs>';
  for (const [key, c] of Object.entries(COVERS)) {
    let inner = '';
    if (c.deco === 'speckle') inner = `<circle cx="4" cy="5" r="1.3" fill="${c.decoColor}"/><circle cx="11" cy="12" r="1.1" fill="${c.decoColor}"/><circle cx="16" cy="3" r="1.2" fill="${c.decoColor}"/>`;
    else if (c.deco === 'dots') inner = `<circle cx="5" cy="6" r="1.6" fill="${c.decoColor}"/><circle cx="13" cy="11" r="1.4" fill="${c.decoColor}"/><circle cx="10" cy="2" r="1.2" fill="${c.decoColor}"/>`;
    else if (c.deco === 'stripe') inner = `<line x1="0" y1="5" x2="20" y2="5" stroke="${c.decoColor}" stroke-width="2"/><line x1="0" y1="15" x2="20" y2="15" stroke="${c.decoColor}" stroke-width="2"/>`;
    else if (c.deco === 'grid') inner = `<path d="M0 .5 H20 M0 10.5 H20 M.5 0 V20 M10.5 0 V20" stroke="${c.decoColor}" stroke-width="1" fill="none"/>`;
    else if (c.deco === 'wave') inner = `<path d="M0 6 Q5 3 10 6 T20 6 M0 14 Q5 11 10 14 T20 14" stroke="${c.decoColor}" stroke-width="1.4" fill="none"/>`;
    s += `<pattern id="cov-${key}" width="20" height="20" patternUnits="userSpaceOnUse"><rect width="20" height="20" fill="${c.fill}"/>${inner}</pattern>`;
  }
  for (const t of (state.textures || [])) {
    s += `<pattern id="${texId(t.id)}" width="56" height="56" patternUnits="userSpaceOnUse"><image href="${t.src}" width="56" height="56" preserveAspectRatio="xMidYMid slice"/></pattern>`;
  }
  return s + '</defs>';
}
const texId = id => 'covtex-' + String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
function coverFillAttr(o) {
  const f = o.fill || { mode: 'preset', value: 'grass' };
  if (f.mode === 'color') return f.value;
  if (f.mode === 'texture') return `url(#${texId(f.value)})`;
  return `url(#cov-${f.value})`;
}
/* заливка строения: без fill — свой цвет; паттерн/текстура — через coverFillAttr */
function buildingFillAttr(o) {
  if (!o.fill) return o.color;
  return coverFillAttr(o);
}
/* заливка основного фона участка */
function bgFillAttr() {
  const bg = (state.plot && state.plot.bg) || { mode: 'default' };
  if (bg.mode === 'color') return bg.value;
  if (bg.mode === 'tex') return `url(#${texId(bg.value)})`;
  if (bg.mode === 'cov') return `url(#cov-${bg.value})`;
  return '#CBDCC0';
}

/* размеры сторон полигона (в метрах) */
function polyDims(o) {
  const c = centroid(o.pts);
  let s = '';
  for (let i = 0; i < o.pts.length; i++) {
    const a = o.pts[i], b = o.pts[(i + 1) % o.pts.length];
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    let dx = mx - c.x, dy = my - c.y;
    const dl = Math.hypot(dx, dy) || 1;
    const ox = mx * PPM + dx / dl * 15, oy = my * PPM + dy / dl * 15;
    s += `<text x="${ox.toFixed(1)}" y="${oy.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="10.5" font-weight="600" font-family="Manrope,sans-serif" fill="rgba(31,42,30,.8)" pointer-events="none">${fmt(Math.hypot(b.x - a.x, b.y - a.y))} м</text>`;
  }
  return s;
}

function filterStyle(o) {
  const h = o.hue || 0, s = (o.sat != null ? o.sat : 1), b = (o.bright != null ? o.bright : 1);
  return (h || s !== 1 || b !== 1) ? `style="filter:hue-rotate(${h}deg) saturate(${s}) brightness(${b})"` : '';
}

function objectMarkup(o) {
  if (o.type === 'cover') {
    const sk = o.stroke != null ? o.stroke : 1.5;
    return `<g class="obj" data-id="${o.id}">
      <path d="${coverPath(o)}" fill="${coverFillAttr(o)}" stroke="${sk > 0 ? 'rgba(40,50,35,.45)' : 'none'}" stroke-width="${sk}" stroke-linejoin="round"/>
    </g>`;
  }
  if (o.type === 'building' && o.shape === 'circle') {
    const r = o.r * PPM;
    const sk = o.stroke != null ? o.stroke : 2;
    return `<g class="obj" data-id="${o.id}" transform="translate(${(o.x * PPM).toFixed(2)},${(o.y * PPM).toFixed(2)})" ${filterStyle(o)}>
      <circle r="${r.toFixed(2)}" fill="${o.color}" stroke="${sk > 0 ? 'rgba(20,25,18,.45)' : 'none'}" stroke-width="${sk}"/>
    </g>`;
  }
  if (o.type === 'prop') {
    const p = getProp(o.plantId || o.propId);
    if (!p) return '';
    const kx = (o.scaleX != null ? o.scaleX : 1) * (o.scale || 1);
    const ky = (o.scaleY != null ? o.scaleY : 1) * (o.scale || 1);
    const wPx = p.size * kx * PPM, hPx = p.size * ky * PPM;
    const showLabel = o.label !== undefined ? !!o.label : true;
    const labelText = (o.labelText != null && o.labelText !== '') ? o.labelText : p.name;
    return `<g class="obj" data-id="${o.id}" transform="translate(${(o.x * PPM).toFixed(2)},${(o.y * PPM).toFixed(2)}) rotate(${o.rot || 0})" ${filterStyle(o)}>
      <g transform="scale(${(kx * p.size * PPM / 100).toFixed(4)},${(ky * p.size * PPM / 100).toFixed(4)}) translate(-50,-50)">${propIconContent(p)}</g>
      ${showLabel ? `<text x="0" y="${(hPx / 2 + 14).toFixed(1)}" text-anchor="middle" font-size="12" font-weight="600" font-family="Manrope,sans-serif" fill="rgba(31,42,30,.75)" pointer-events="none">${esc(labelText)}</text>` : ''}
    </g>`;
  }
  if (o.type === 'building' && o.shape === 'poly') {
    const c = centroid(o.pts);
    const cx = c.x * PPM, cy = c.y * PPM;
    const sk = o.stroke != null ? o.stroke : 2;
    return `<g class="obj" data-id="${o.id}" transform="rotate(${o.rot || 0},${cx},${cy})" ${filterStyle(o)}>
      <path d="${pathFromPts(o.pts)}" fill="${buildingFillAttr(o)}" stroke="${sk > 0 ? 'rgba(20,25,18,.45)' : 'none'}" stroke-width="${sk}" stroke-linejoin="round"/>
      ${o.dim ? polyDims(o) : ''}
    </g>`;
  }
  if (o.type === 'text') {
    return textMarkup(o);
  }
  const t = `translate(${o.x * PPM},${o.y * PPM}) rotate(${o.rot || 0})`;
  if (o.type === 'building') {
    const w = o.w * PPM, h = o.h * PPM;
    const fs = clamp(Math.min(w, h) * 0.26, 10, 30);
    const sk = o.stroke != null ? o.stroke : 2;
    return `<g class="obj" data-id="${o.id}" transform="${t}" ${filterStyle(o)}>
      <rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="4" fill="${buildingFillAttr(o)}" stroke="${sk > 0 ? 'rgba(20,25,18,.4)' : 'none'}" stroke-width="${sk}"/>
    </g>`;
  }
  const p = getPlant(o.plantId);
  if (!p) return '';
  const kx = (o.scaleX != null ? o.scaleX : 1) * (o.scale || 1);
  const ky = (o.scaleY != null ? o.scaleY : 1) * (o.scale || 1);
  const wPx = p.size * kx * PPM, hPx = p.size * ky * PPM;
  const showLabel = o.label !== undefined ? !!o.label : !!p.showLabel;
  const labelText = (o.labelText != null && o.labelText !== '') ? o.labelText : p.name;
  const label = showLabel ? `<text x="0" y="${(hPx / 2 + 14).toFixed(1)}" text-anchor="middle" font-size="12" font-weight="600" font-family="Manrope,sans-serif" fill="rgba(31,42,30,.75)" pointer-events="none">${esc(labelText)}</text>` : '';
  return `<g class="obj" data-id="${o.id}" transform="${t}" ${filterStyle(o)}>
    <g transform="scale(${(kx * p.size * PPM / 100).toFixed(4)},${(ky * p.size * PPM / 100).toFixed(4)}) translate(-50,-50)">${iconContent(p)}</g>${label}
  </g>`;
}

function selectionMarkup(o) {
  const hs = 5.5 / view.zoom, sw = 1.5 / view.zoom, dash = `${5 / view.zoom} ${4 / view.zoom}`;
  if (o.type === 'building' && o.shape === 'circle') {
    const cx = o.x * PPM, cy = o.y * PPM, r = o.r * PPM;
    return `<g pointer-events="none">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#C07A1F" stroke-width="${sw}" stroke-dasharray="${dash}"/>
      <circle data-handle="scale" data-id="${o.id}" cx="${cx + r}" cy="${cy}" r="${hs}" fill="#fff" stroke="#C07A1F" stroke-width="${sw * 1.4}" pointer-events="all" cursor="ew-resize"/>
    </g>`;
  }
  if (o.type === 'text') {
    const fs = (o.size || 0.8) * PPM;
    const wEst = Math.max(fs * String(o.text || '').length * 0.55, fs);
    const hEst = fs * 1.3;
    return `<g transform="translate(${o.x * PPM},${o.y * PPM}) rotate(${o.rot || 0})" pointer-events="none">
      <rect x="${-wEst / 2}" y="${-hEst / 2}" width="${wEst}" height="${hEst}" fill="none" stroke="#C07A1F" stroke-width="${sw}" stroke-dasharray="${dash}"/>
      <line x1="0" y1="${-hEst / 2}" x2="0" y2="${-hEst / 2 - 22 / view.zoom}" stroke="#C07A1F" stroke-width="${sw}"/>
      <circle data-handle="rotate" data-id="${o.id}" cx="0" cy="${-hEst / 2 - 22 / view.zoom}" r="${hs}" fill="#fff" stroke="#C07A1F" stroke-width="${sw * 1.4}" pointer-events="all" cursor="grab"/>
    </g>`;
  }
  const isPoly = o.type === 'cover' || (o.type === 'building' && o.shape === 'poly');
  if (isPoly) {
    const pts = o.pts.map(p => ({ x: p.x * PPM, y: p.y * PPM }));
    const c = centroid(pts);
    let minY = Infinity;
    for (const p of pts) minY = Math.min(minY, p.y);
    const ry = minY - 24 / view.zoom;
    let s = `<g transform="rotate(${o.rot || 0},${c.x},${c.y})">`;
    s += `<path d="M${pts.map(p => p.x + ',' + p.y).join(' L')} Z" fill="none" stroke="#C07A1F" stroke-width="${sw}" stroke-dasharray="${dash}" pointer-events="none"/>`;
    s += `<line x1="${c.x}" y1="${minY}" x2="${c.x}" y2="${ry}" stroke="#C07A1F" stroke-width="${sw}" pointer-events="none"/>`;
    s += `<circle data-handle="rotate" data-id="${o.id}" cx="${c.x}" cy="${ry}" r="${hs}" fill="#fff" stroke="#C07A1F" stroke-width="${sw * 1.4}" pointer-events="all" cursor="grab"/>`;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      s += `<rect data-handle="mid" data-id="${o.id}" data-mi="${i}" x="${(a.x + b.x) / 2 - hs * 0.8}" y="${(a.y + b.y) / 2 - hs * 0.8}" width="${hs * 1.6}" height="${hs * 1.6}" rx="2" fill="#F7F8F2" stroke="#C07A1F" stroke-width="${sw}" pointer-events="all" cursor="copy"/>`;
    }
    for (let i = 0; i < pts.length; i++) {
      s += `<circle data-handle="vertex" data-id="${o.id}" data-vi="${i}" cx="${pts[i].x}" cy="${pts[i].y}" r="${hs}" fill="#fff" stroke="#C07A1F" stroke-width="${sw * 1.4}" pointer-events="all" cursor="move"/>`;
    }
    s += '</g>';
    return s;
  }
  const t = `translate(${o.x * PPM},${o.y * PPM}) rotate(${o.rot || 0})`;
  let hw, hh;
  if (o.type === 'building') { hw = o.w * PPM / 2; hh = o.h * PPM / 2; }
  else {
    const p = o.plantId ? getPlant(o.plantId) : getProp(o.propId);
    if (!p) return '';
    const kx = (o.scaleX != null ? o.scaleX : 1) * (o.scale || 1);
    const ky = (o.scaleY != null ? o.scaleY : 1) * (o.scale || 1);
    hw = p.size * kx * PPM / 2; hh = p.size * ky * PPM / 2;
  }
  const hR = hs / view.zoom;
  return `<g transform="${t}" pointer-events="none">
    <rect x="${-hw}" y="${-hh}" width="${hw * 2}" height="${hh * 2}" fill="none" stroke="var(--sel,#C07A1F)" stroke-width="${sw}" stroke-dasharray="${dash}"/>
    <line x1="0" y1="${-hh}" x2="0" y2="${-hh - 22 / view.zoom}" stroke="#C07A1F" stroke-width="${sw}"/>
    <circle data-handle="rotate" data-id="${o.id}" cx="0" cy="${-hh - 22 / view.zoom}" r="${hs}" fill="#fff" stroke="#C07A1F" stroke-width="${sw * 1.4}" pointer-events="all" cursor="grab"/>
    <circle data-handle="scale" data-id="${o.id}" cx="${hw}" cy="${hh}" r="${hs}" fill="#fff" stroke="#C07A1F" stroke-width="${sw * 1.4}" pointer-events="all" cursor="nwse-resize"/>
    <rect data-handle="sx" data-id="${o.id}" x="${hw}" y="${-hR}" width="${hR * 2}" height="${hR * 2}" rx="${hR * 0.4}" fill="#fff" stroke="#C07A1F" stroke-width="${sw}" pointer-events="all" cursor="ew-resize"/>
    <rect data-handle="sy" data-id="${o.id}" x="${-hR}" y="${hh}" width="${hR * 2}" height="${hR * 2}" rx="${hR * 0.4}" fill="#fff" stroke="#C07A1F" stroke-width="${sw}" pointer-events="all" cursor="ns-resize"/>
  </g>`;
}

/* свободная трансформация: привязка локальной оси иконки к экранной (учёт поворота) */
function screenLocalAxis(o, dx, dy) {   // px → локальные оси повёрнутого объекта, px
  const rot = (o.rot || 0) * Math.PI / 180;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  return { lx: dx * cos + dy * sin, ly: -dx * sin + dy * cos };
}

function gridMarkup() {
  const { w: W, d: D } = state.plot;
  let s = '';
  for (let m = 0; m <= Math.round(W); m++) {
    const maj = m % 5 === 0;
    s += `<line x1="${m * PPM}" y1="0" x2="${m * PPM}" y2="${D * PPM}" stroke="${maj ? 'rgba(31,42,30,.16)' : 'rgba(31,42,30,.07)'}" stroke-width="${maj ? 1.2 : .8}"/>`;
  }
  for (let m = 0; m <= Math.round(D); m++) {
    const maj = m % 5 === 0;
    s += `<line x1="0" y1="${m * PPM}" x2="${W * PPM}" y2="${m * PPM}" stroke="${maj ? 'rgba(31,42,30,.16)' : 'rgba(31,42,30,.07)'}" stroke-width="${maj ? 1.2 : .8}"/>`;
  }
  // подписи метров по краям
  for (let m = 5; m <= Math.round(W); m += 5)
    s += `<text x="${m * PPM}" y="-8" text-anchor="middle" font-size="11" fill="rgba(31,42,30,.55)" font-family="Manrope,sans-serif">${m}</text>`;
  for (let m = 5; m <= Math.round(D); m += 5)
    s += `<text x="-8" y="${m * PPM + 4}" text-anchor="end" font-size="11" fill="rgba(31,42,30,.55)" font-family="Manrope,sans-serif">${m}</text>`;
  // габариты участка
  s += `<text x="${W * PPM / 2}" y="-30" text-anchor="middle" font-size="14" font-weight="700" fill="#1F2A1E" font-family="Manrope,sans-serif">${fmt(state.plot.w)} × ${fmt(state.plot.d)} м</text>`;
  return s;
}
function textMarkup(o) {
  return `<g class="obj" data-id="${o.id}" transform="translate(${(o.x * PPM).toFixed(2)},${(o.y * PPM).toFixed(2)}) rotate(${o.rot || 0})">
    <text text-anchor="middle" dominant-baseline="middle" font-size="${((o.size || 0.8) * PPM).toFixed(1)}" font-weight="700" font-family="Manrope,sans-serif" fill="${o.color || '#1F2A1E'}" pointer-events="all" style="cursor:move">${esc(o.text || '')}</text>
  </g>`;
}
const fmt = n => (Math.round(n * 10) / 10).toString().replace('.', ',');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderWorld() {
  const { w: W, d: D } = state.plot;
  let s = `<g style="--sel:#C07A1F" transform="translate(${view.panX},${view.panY}) scale(${view.zoom})">`;
  s += coverDefs();
  s += `<rect x="-6" y="-6" width="${W * PPM + 12}" height="${D * PPM + 12}" rx="10" fill="#B9AE93"/>`;
  s += `<rect x="0" y="0" width="${W * PPM}" height="${D * PPM}" fill="${bgFillAttr()}"/>`;
  s += gridMarkup();
  /* слои: верх списка — самый верхний на холсте */
  for (let li = state.layers.length - 1; li >= 0; li--) {
    const l = state.layers[li];
    if (!l.visible) continue;
    for (const o of state.objects) {
      if (o.type !== 'text' && o.layerId === l.id) s += objectMarkup(o);
    }
  }
  /* текст — поверх всего */
  for (const o of state.objects) if (o.type === 'text') s += textMarkup(o);
  if (polyDraft && polyDraft.pts.length) {
    const cov = polyDraft.kind !== 'poly';
    const stroke = cov ? '#3F6B34' : '#8A6242';
    const fill = cov ? 'rgba(120,170,95,.45)' : 'rgba(169,128,91,.35)';
    let d = 'M' + polyDraft.pts.map(p => `${(p.x * PPM).toFixed(1)},${(p.y * PPM).toFixed(1)}`).join(' L');
    if (polyDraft.cur) d += ` L${(polyDraft.cur.x * PPM).toFixed(1)},${(polyDraft.cur.y * PPM).toFixed(1)}`;
    if (polyDraft.pts.length >= 3) d += ' Z';
    s += `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="2" stroke-dasharray="6 4" pointer-events="none"/>`;
    for (const p of polyDraft.pts) {
      s += `<circle cx="${p.x * PPM}" cy="${p.y * PPM}" r="${4.5 / view.zoom}" fill="#fff" stroke="${stroke}" stroke-width="${2 / view.zoom}" pointer-events="none"/>`;
    }
    if (polyDraft.pts.length >= 2 && polyDraft.cur) {
      s += `<text x="${(polyDraft.cur.x * PPM).toFixed(1)}" y="${(polyDraft.cur.y * PPM - 14 / view.zoom).toFixed(1)}" text-anchor="middle" font-size="${11 / view.zoom}" font-weight="600" font-family="Manrope,sans-serif" fill="#1F2A1E" pointer-events="none">${polyDraft.pts.length >= 3 ? fmt(polyArea(polyDraft.pts)) + ' м²' : 'точек: ' + polyDraft.pts.length}</text>`;
    }
  }
  if (ghost && (placingPlantId || placingPropId)) {
    const isProp = !!placingPropId && !placingPlantId;
    const p = isProp ? getProp(placingPropId) : getPlant(placingPlantId);
    const ic = p ? (isProp ? propIconContent(p) : iconContent(p)) : null;
    if (ic) {
      const k = p.size * PPM / 100;
      s += `<g transform="translate(${ghost.x * PPM},${ghost.y * PPM})" opacity=".6" pointer-events="none">
        <g transform="scale(${k}) translate(-50,-50)">${ic}</g></g>`;
    }
  }
  if (circDraft) {
    const cx = circDraft.x * PPM, cy = circDraft.y * PPM;
    const r = (circDraft.r != null ? circDraft.r : (circDraft.cur ? Math.hypot(circDraft.cur.x - circDraft.x, circDraft.cur.y - circDraft.y) : 0)) * PPM;
    s += `<g pointer-events="none">
      <circle cx="${cx}" cy="${cy}" r="${Math.max(r, 0)}" fill="rgba(169,128,91,.3)" stroke="#8A6242" stroke-width="2" stroke-dasharray="6 4"/>
      <circle cx="${cx}" cy="${cy}" r="${4 / view.zoom}" fill="#8A6242"/>
      ${r > 10 ? `<text x="${cx + r + 12 / view.zoom}" y="${cy}" font-size="${11 / view.zoom}" font-weight="600" font-family="Manrope,sans-serif" fill="#1F2A1E">R = ${fmt(r / PPM)} м</text>` : ''}
    </g>`;
  }
  if (measure) {
    const { a, b } = measure;
    const x1 = a.x * PPM, y1 = a.y * PPM, x2 = b.x * PPM, y2 = b.y * PPM;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const nx = Math.sin(ang) * 7 / view.zoom, ny = -Math.cos(ang) * 7 / view.zoom;
    s += `<g pointer-events="none" stroke="#B03A66" fill="#B03A66">
      <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke-width="${1.6 / view.zoom}" stroke-dasharray="${6 / view.zoom} ${4 / view.zoom}"/>
      <line x1="${x1 - nx}" y1="${y1 - ny}" x2="${x1 + nx}" y2="${y1 + ny}" stroke-width="${2 / view.zoom}"/>
      <line x1="${x2 - nx}" y1="${y2 - ny}" x2="${x2 + nx}" y2="${y2 + ny}" stroke-width="${2 / view.zoom}"/>
      <text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 8 / view.zoom}" text-anchor="middle" font-size="${13 / view.zoom}" font-weight="700" font-family="Manrope,sans-serif" stroke="none">${fmt(dist)} м</text>
    </g>`;
  }
  if (lastSnap) {
    const sx = lastSnap.x * PPM, sy = lastSnap.y * PPM, r = 7 / view.zoom;
    s += `<g pointer-events="none">
      <rect x="${(sx - r).toFixed(1)}" y="${(sy - r).toFixed(1)}" width="${(r * 2).toFixed(1)}" height="${(r * 2).toFixed(1)}" fill="none" stroke="#2E6B3E" stroke-width="${2.2 / view.zoom}"/>
      <text x="${sx.toFixed(1)}" y="${(sy - r - 5 / view.zoom).toFixed(1)}" text-anchor="middle" font-size="${10.5 / view.zoom}" font-weight="700" font-family="Manrope,sans-serif" fill="#2E6B3E">${SNAP_LABELS[lastSnap.kind] || ''}</text>
    </g>`;
  }
  const sel = selectedId ? getObj(selectedId) : null;
  if (sel && layerVisible(sel.layerId) && !layerLocked(sel.layerId)) s += selectionMarkup(sel);
  s += '</g>';
  stage.innerHTML = s;
}

/* ================================================================
   Рендер панелей
   ================================================================ */
function renderTop() {
  $('#projectName').value = state.name;
  $('#plotChip').textContent = `${fmt(state.plot.w)} × ${fmt(state.plot.d)} м`;
}

function renderLayers() {
  const ul = $('#layerList');
  ul.innerHTML = '';
  for (const l of state.layers) {
    const count = state.objects.filter(o => o.layerId === l.id).length;
    const li = document.createElement('li');
    li.className = 'layer-item' + (l.id === state.activeLayer ? ' active' : '') + (l.visible ? '' : ' hidden-layer') + (l.locked ? ' locked-layer' : '');
    li.innerHTML = `
      <button class="eye" title="Показать/скрыть слой">${l.visible ? '👁' : '—'}</button>
      <span class="lname" title="Двойной клик — переименовать">${esc(l.name)}</span>
      <span class="lcount">${count}</span>
      <button class="lbtn lock" title="${l.locked ? 'Разблокировать слой' : 'Заблокировать слой — защита от правок'}">${l.locked ? '🔒' : '🔓'}</button>
      <button class="lbtn up" title="Вверх">↑</button>
      <button class="lbtn down" title="Вниз">↓</button>
      <button class="lbtn del" title="Удалить слой">✕</button>`;
    li.querySelector('.eye').onclick = () => { pushHistory(); l.visible = !l.visible; afterStateChange(); };
    li.querySelector('.lock').onclick = () => { pushHistory(); l.locked = !l.locked; afterStateChange(); };
    const nameEl = li.querySelector('.lname');
    /* клик выбирает слой без полной перерисовки — иначе двойной клик не успевает сработать */
    nameEl.onclick = () => {
      state.activeLayer = l.id;
      ul.querySelectorAll('.layer-item.active').forEach(el => el.classList.remove('active'));
      li.classList.add('active');
      save();
    };
    nameEl.ondblclick = () => startRename(li, l);
    li.querySelector('.up').onclick = () => moveLayer(l.id, -1);
    li.querySelector('.down').onclick = () => moveLayer(l.id, 1);
    li.querySelector('.del').onclick = () => deleteLayer(l.id);
    li.draggable = true;
    li.ondragstart = ev => { dragLayerId = l.id; li.classList.add('dragging'); ev.dataTransfer.effectAllowed = 'move'; };
    li.ondragend = () => { dragLayerId = null; li.classList.remove('dragging'); };
    li.ondragover = ev => { ev.preventDefault(); li.classList.add('dragover'); };
    li.ondragleave = () => li.classList.remove('dragover');
    li.ondrop = ev => { ev.preventDefault(); li.classList.remove('dragover'); reorderLayers(dragLayerId, l.id); };
    ul.appendChild(li);
  }
}
function reorderLayers(fromId, toId) {
  if (!fromId || fromId === toId) return;
  const from = state.layers.findIndex(x => x.id === fromId);
  const to = state.layers.findIndex(x => x.id === toId);
  if (from < 0 || to < 0) return;
  pushHistory();
  const [m] = state.layers.splice(from, 1);
  state.layers.splice(to, 0, m);
  afterStateChange();
}
function startRename(li, layer) {
  const span = li.querySelector('.lname');
  const inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'lrename'; inp.value = layer.name;
  span.replaceWith(inp); inp.focus(); inp.select();
  let finished = false;
  const done = ok => {
    if (finished) return;   // Enter/Escape вызывают blur повторно — не применять дважды
    finished = true;
    if (ok && inp.value.trim()) { pushHistory(); layer.name = inp.value.trim(); }
    afterStateChange();
  };
  inp.onblur = () => done(true);
  inp.onkeydown = e => {
    if (e.key === 'Enter') done(true);
    if (e.key === 'Escape') done(false);
    e.stopPropagation();
  };
}
function moveLayer(id, dir) {
  const i = state.layers.findIndex(l => l.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= state.layers.length) return;
  pushHistory();
  [state.layers[i], state.layers[j]] = [state.layers[j], state.layers[i]];
  afterStateChange();
}
function deleteLayer(id) {
  const objs = state.objects.filter(o => o.layerId === id);
  if (objs.length && !confirm(`Удалить слой «${getLayer(id).name}» и ${objs.length} объект(ов) на нём?`)) return;
  pushHistory();
  state.objects = state.objects.filter(o => o.layerId !== id);
  state.layers = state.layers.filter(l => l.id !== id);
  if (state.activeLayer === id) state.activeLayer = state.layers[0]?.id || null;
  if (selectedId && objs.some(o => o.id === selectedId)) selectedId = null;
  afterStateChange();
}

function renderLibrary() {
  const box = $('#library');
  box.innerHTML = '';
  for (const p of state.plants) {
    const card = document.createElement('button');
    card.className = 'lib-card' + (p.id === placingPlantId ? ' active' : '');
    card.title = `${p.name} · ${p.cat} · ${fmt(p.size)} м`;
    card.innerHTML = `<span class="licon">${plantThumbSVG(p, 42)}</span>
      <span class="lname">${esc(p.name)}</span>
      <span class="lsize">${fmt(p.size)} м</span>`;
    card.onclick = () => startPlacing(p.id);
    box.appendChild(card);
  }
}

/* редактор длин сторон полигона */
function edgeLengthsMarkup(o) {
  const n = o.pts.length;
  let cells = '';
  for (let i = 0; i < n; i++) {
    const a = o.pts[i], b = o.pts[(i + 1) % n];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    cells += `<label class="edge-cell">ст.${i + 1}<input type="number" data-edge="${i}" min="0.1" max="500" step="0.1" value="${Math.round(len * 100) / 100}"></label>`;
  }
  return `<div class="edge-box">Длины сторон, м<div class="edge-grid">${cells}</div></div>`;
}
function bindEdgeInputs(o) {
  document.querySelectorAll('#props [data-edge]').forEach(inp => {
    inp.onchange = e => {
      const i = +inp.dataset.edge, n = o.pts.length;
      const L = clamp(parseFloat(e.target.value) || 0.1, 0.1, 500);
      const a = o.pts[i], b = o.pts[(i + 1) % n];
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 1;
      pushHistory();
      b.x = Math.round((a.x + dx / d * L) * 1000) / 1000;
      b.y = Math.round((a.y + dy / d * L) * 1000) / 1000;
      afterStateChange();
    };
  });
}

function renderProps() {
  const box = $('#props');
  const panel = $('#propsPanel');
  const o = selectedId ? getObj(selectedId) : null;
  if (!o) {
    if (panel) panel.hidden = true;
    box.innerHTML = '';
    return;
  }
  if (panel) panel.hidden = false;
  if (o.type === 'building' && o.shape === 'poly') {
    box.innerHTML = `
      <div class="prop-grid">
        <div class="prop-stats">Площадь: <b>${fmt(polyArea(o.pts))} м²</b> · Периметр: <b>${fmt(polyPerim(o.pts))} м</b> · Вершин: ${o.pts.length}</div>
        ${edgeLengthsMarkup(o)}
        <div class="row2">
          <label>Цвет <input type="color" id="pColor" value="${o.color}"></label>
          <label>Поворот, ° <input type="number" id="pRot" min="-180" max="180" step="1" value="${Math.round(o.rot || 0)}"></label>
        </div>
        <label>Толщина линий, px <input type="number" id="pStroke" min="0" max="24" step="0.5" value="${o.stroke != null ? o.stroke : 2}"></label>
        ${buildingFillRow(o)}
        <label class="check-row"><input type="checkbox" id="pDim" ${o.dim ? 'checked' : ''}> Размеры сторон на плане</label>
        <label>Слой ${layerOptions(o.layerId)}</label>
        <p class="hint-text">Форму можно менять на холсте: вершины перетаскиваются, квадратная ручка добавляет точку, правый клик по вершине — удаляет. Текст на плане добавляется инструментом «Текст» (T).</p>
        <div class="prop-btn-row">
          <button class="btn ghost" id="pDup">Дублировать</button>
          <button class="btn ghost danger" id="pDel">Удалить</button>
        </div>
      </div>`;
    $('#pColor').oninput = e => { beginLive(); o.color = e.target.value; renderWorld(); };
    $('#pColor').onchange = commitLive;
    $('#pRot').onchange = e => { pushHistory(); o.rot = parseFloat(e.target.value) || 0; afterStateChange(); };
    $('#pStroke').onchange = e => { const v = parseFloat(e.target.value); pushHistory(); o.stroke = Number.isFinite(v) ? clamp(v, 0, 24) : 2; afterStateChange(); };
    $('#pDim').onchange = e => { pushHistory(); o.dim = e.target.checked; afterStateChange(); };
    bindBuildingFill(o);
    bindEdgeInputs(o);
    $('#pLayer').onchange = e => { pushHistory(); o.layerId = e.target.value; afterStateChange(); };
    $('#pDup').onclick = duplicateSelected;
    $('#pDel').onclick = deleteSelected;
    return;
  }
  if (o.type === 'building') {
    box.innerHTML = `
      <div class="prop-grid">
        <div class="row2">
          <label>Ширина, м <input type="number" id="pW" min="0.3" max="200" step="0.1" value="${o.w}"></label>
          <label>Глубина, м <input type="number" id="pD" min="0.3" max="200" step="0.1" value="${o.h}"></label>
        </div>
        <div class="row2">
          <label>Цвет <input type="color" id="pColor" value="${o.color}"></label>
          <label>Поворот, ° <input type="number" id="pRot" min="-180" max="180" step="1" value="${Math.round(o.rot || 0)}"></label>
        </div>
        ${buildingFillRow(o)}
        <label>Слой ${layerOptions(o.layerId)}</label>
        <div class="prop-btn-row">
          <button class="btn ghost" id="pDup">Дублировать</button>
          <button class="btn ghost danger" id="pDel">Удалить</button>
        </div>
      </div>`;
    $('#pW').onchange = e => { pushHistory(); o.w = clamp(parseFloat(e.target.value) || 1, .3, 200); afterStateChange(); };
    $('#pD').onchange = e => { pushHistory(); o.h = clamp(parseFloat(e.target.value) || 1, .3, 200); afterStateChange(); };
    $('#pColor').oninput = e => { beginLive(); o.color = e.target.value; renderWorld(); };
    $('#pColor').onchange = commitLive;
    $('#pRot').onchange = e => { pushHistory(); o.rot = parseFloat(e.target.value) || 0; afterStateChange(); };
    bindBuildingFill(o);
    $('#pLayer').onchange = e => { pushHistory(); o.layerId = e.target.value; afterStateChange(); };
    $('#pDup').onclick = duplicateSelected;
    $('#pDel').onclick = deleteSelected;
    return;
  }
  if (o.type === 'cover') {
    const cur = o.fill || { mode: 'preset', value: 'grass' };
    box.innerHTML = `
      <div class="prop-grid">
        <div class="prop-stats">Площадь: <b>${fmt(polyArea(o.pts))} м²</b> · Вершин: ${o.pts.length}</div>
        ${edgeLengthsMarkup(o)}
        <label>Заполнение <select id="pFill">
          ${Object.entries(COVERS).map(([k, c]) => `<option value="${k}" ${cur.mode !== 'color' && cur.value === k ? 'selected' : ''}>${c.name}</option>`).join('')}
          ${(state.textures || []).map(t => `<option value="tex:${t.id}" ${cur.mode === 'texture' && cur.value === t.id ? 'selected' : ''}>${esc(t.name)} (текстура)</option>`).join('')}
          <option value="color" ${cur.mode === 'color' ? 'selected' : ''}>Свой цвет…</option>
        </select></label>
        <label id="pFillColorRow" ${cur.mode === 'color' ? '' : 'hidden'}>Цвет покрытия <input type="color" id="pFillColor" value="${cur.mode === 'color' ? cur.value : '#8FBF77'}"></label>
        <label>Толщина линий, px <input type="number" id="pStroke" min="0" max="24" step="0.5" value="${o.stroke != null ? o.stroke : 1.5}"></label>
        <label class="check-row"><input type="checkbox" id="pSmooth" ${o.smooth ? 'checked' : ''}> Кривая Безье</label>
        <label>Слой ${layerOptions(o.layerId)}</label>
        <p class="hint-text">Форму можно менять на холсте: вершины перетаскиваются, квадратная ручка добавляет точку, правый клик по вершине — удаляет.</p>
        <div class="prop-btn-row">
          <button class="btn ghost" id="pDup">Дублировать</button>
          <button class="btn ghost danger" id="pDel">Удалить</button>
        </div>
      </div>`;
    $('#pFill').onchange = e => {
      pushHistory();
      const v = e.target.value;
      if (v === 'color') o.fill = { mode: 'color', value: $('#pFillColor').value };
      else if (v.startsWith('tex:')) o.fill = { mode: 'texture', value: v.slice(4) };
      else o.fill = { mode: 'preset', value: v };
      $('#pFillColorRow').hidden = v !== 'color';
      afterStateChange();
    };
    $('#pFillColor').oninput = e => { beginLive(); if (!o.fill || o.fill.mode !== 'color') o.fill = { mode: 'color', value: e.target.value }; else o.fill.value = e.target.value; renderWorld(); };
    $('#pFillColor').onchange = commitLive;
    $('#pStroke').onchange = e => { const v = parseFloat(e.target.value); pushHistory(); o.stroke = Number.isFinite(v) ? clamp(v, 0, 24) : 1.5; afterStateChange(); };
    $('#pSmooth').onchange = e => { pushHistory(); o.smooth = e.target.checked; afterStateChange(); };
    bindEdgeInputs(o);
    $('#pLayer').onchange = e => { pushHistory(); o.layerId = e.target.value; afterStateChange(); };
    $('#pDup').onclick = duplicateSelected;
    $('#pDel').onclick = deleteSelected;
    return;
  }
  if (o.type === 'text') {
    box.innerHTML = `
      <div class="prop-grid">
        <label>Текст <input type="text" id="pText" value="${esc(o.text || '')}" maxlength="60" spellcheck="false"></label>
        <label>Размер текста, м <input type="number" id="pTextSize" min="0.1" max="20" step="0.1" value="${o.size || 0.8}"></label>
        <div class="row2">
          <label>Цвет <input type="color" id="pTextColor" value="${o.color || '#1F2A1E'}"></label>
          <label>Поворот, ° <input type="number" id="pRot" min="-180" max="180" step="1" value="${Math.round(o.rot || 0)}"></label>
        </div>
        <p class="hint-text">Текст всегда поверх всех слоёв. Перетащите мышью, поверните за ручку над рамкой.</p>
        <div class="prop-btn-row">
          <button class="btn ghost" id="pDup">Дублировать</button>
          <button class="btn ghost danger" id="pDel">Удалить</button>
        </div>
      </div>`;
    $('#pText').onchange = e => { pushHistory(); o.text = e.target.value; afterStateChange(); };
    $('#pTextSize').onchange = e => { const v = parseFloat(e.target.value); pushHistory(); o.size = Number.isFinite(v) ? clamp(v, 0.1, 20) : 0.8; afterStateChange(); };
    $('#pTextColor').oninput = e => { beginLive(); o.color = e.target.value; renderWorld(); };
    $('#pTextColor').onchange = commitLive;
    $('#pRot').onchange = e => { pushHistory(); o.rot = parseFloat(e.target.value) || 0; afterStateChange(); };
    $('#pDup').onclick = duplicateSelected;
    $('#pDel').onclick = deleteSelected;
    return;
  }
  if (o.type === 'prop') {
    const p = getProp(o.propId);
    if (!p) { box.innerHTML = ''; return; }
    const labelOn = o.label !== undefined ? !!o.label : true;
    const labelText = (o.labelText != null && o.labelText !== '') ? o.labelText : p.name;
    box.innerHTML = `
    <div class="prop-plant-head"><span class="picon">${propThumbSVG(p, 40)}</span>
      <span><div class="pname">${esc(p.name)}</div><div class="pcat">Объект · ${fmt(p.size)} м</div></span>
    </div>
    <div class="prop-grid">
      <label>Объект ${propOptions(o.propId)}</label>
      <div class="row2">
        <label>Поворот, ° <input type="number" id="pRot" min="-180" max="180" step="5" value="${Math.round(o.rot || 0)}"></label>
        <label>Пропорции, % <input type="number" id="pScale" min="10" max="1000" step="5" value="${Math.round((o.scale || 1) * 100)}"></label>
      </div>
      <div class="row2">
        <label>Ширина × <input type="number" id="pScaleX" min="5" max="1200" step="5" value="${Math.round((o.scaleX != null ? o.scaleX : 1) * 100)}"></label>
        <label>Высота × <input type="number" id="pScaleY" min="5" max="1200" step="5" value="${Math.round((o.scaleY != null ? o.scaleY : 1) * 100)}"></label>
      </div>
      <label class="check-row"><input type="checkbox" id="pLabel" ${labelOn ? 'checked' : ''}> Подпись названия</label>
      <label id="pLabelTextRow" ${labelOn ? '' : 'hidden'}>Текст подписи <input type="text" id="pLabelText" maxlength="40" spellcheck="false" value="${esc(labelText)}"></label>
      <p class="hint-text">Свободное растягивание — у рамки два отдельных квадратика: правый по центру (ширина) и нижний по центру (высота). Угловой — пропорционально.</p>
      <label>Слой ${layerOptions(o.layerId)}</label>
      <div class="prop-btn-row">
        <button class="btn ghost" id="pDup">Дублировать</button>
        <button class="btn ghost danger" id="pDel">Удалить</button>
      </div>
    </div>`;
    $('#pPlant').onchange = e => { pushHistory(); o.propId = e.target.value; afterStateChange(); };
    $('#pRot').onchange = e => { pushHistory(); o.rot = parseFloat(e.target.value) || 0; afterStateChange(); };
    $('#pScale').onchange = e => { pushHistory(); o.scale = clamp((parseFloat(e.target.value) || 100) / 100, .1, 10); afterStateChange(); };
    $('#pScaleX').onchange = e => { pushHistory(); o.scaleX = clamp((parseFloat(e.target.value) || 100) / 100, .05, 12); afterStateChange(); };
    $('#pScaleY').onchange = e => { pushHistory(); o.scaleY = clamp((parseFloat(e.target.value) || 100) / 100, .05, 12); afterStateChange(); };
    $('#pLabel').onchange = e => { pushHistory(); o.label = e.target.checked; afterStateChange(); };
    $('#pLabelText').onchange = e => { pushHistory(); o.labelText = e.target.value.trim(); afterStateChange(); };
    $('#pLayer').onchange = e => { pushHistory(); o.layerId = e.target.value; afterStateChange(); };
    $('#pDup').onclick = duplicateSelected;
    $('#pDel').onclick = deleteSelected;
    return;
  }
  const p = getPlant(o.plantId);
  if (!p) { box.innerHTML = ''; return; }
  const labelOn = o.label !== undefined ? !!o.label : !!p.showLabel;
  const labelText = (o.labelText != null && o.labelText !== '') ? o.labelText : p.name;
  box.innerHTML = `
    <div class="prop-plant-head"><span class="picon">${plantThumbSVG(p, 40)}</span>
      <span><div class="pname">${esc(p.name)}</div><div class="pcat">${esc(p.cat)}</div></span>
    </div>
    <div class="prop-grid">
      <label>Сорт ${plantOptions(o.plantId)}</label>
      <div class="row2">
        <label>Поворот, ° <input type="number" id="pRot" min="-180" max="180" step="5" value="${Math.round(o.rot || 0)}"></label>
        <label>Пропорции, % <input type="number" id="pScale" min="10" max="1000" step="5" value="${Math.round((o.scale || 1) * 100)}"></label>
      </div>
      <div class="row2">
        <label>Ширина × <input type="number" id="pScaleX" min="5" max="1200" step="5" value="${Math.round((o.scaleX != null ? o.scaleX : 1) * 100)}"></label>
        <label>Высота × <input type="number" id="pScaleY" min="5" max="1200" step="5" value="${Math.round((o.scaleY != null ? o.scaleY : 1) * 100)}"></label>
      </div>
      <label class="check-row"><input type="checkbox" id="pLabel" ${labelOn ? 'checked' : ''}> Подпись названия</label>
      <label id="pLabelTextRow" ${labelOn ? '' : 'hidden'}>Текст подписи <input type="text" id="pLabelText" maxlength="40" spellcheck="false" value="${esc(labelText)}"></label>
      <p class="hint-text">Свободное растягивание — у рамки два отдельных квадратика: правый по центру (ширина) и нижний по центру (высота). Угловой — пропорционально.</p>
      <label>Оттенок <span class="range-val" id="hueVal">${o.hue || 0}°</span>
        <input type="range" id="pHue" min="-180" max="180" step="1" value="${o.hue || 0}"></label>
      <label>Насыщенность <span class="range-val" id="satVal">${Math.round((o.sat ?? 1) * 100)}%</span>
        <input type="range" id="pSat" min="0" max="250" step="1" value="${Math.round((o.sat ?? 1) * 100)}"></label>
      <label>Яркость <span class="range-val" id="brVal">${Math.round((o.bright ?? 1) * 100)}%</span>
        <input type="range" id="pBright" min="40" max="160" step="1" value="${Math.round((o.bright ?? 1) * 100)}"></label>
      <label>Слой ${layerOptions(o.layerId)}</label>
      <div class="prop-btn-row">
        <button class="btn ghost" id="pDup">Дублировать</button>
        <button class="btn ghost danger" id="pDel">Удалить</button>
      </div>
    </div>`;
  $('#pPlant').onchange = e => { pushHistory(); o.plantId = e.target.value; afterStateChange(); };
  $('#pLayer').onchange = e => { pushHistory(); o.layerId = e.target.value; afterStateChange(); };
  $('#pLabel').onchange = e => { pushHistory(); o.label = e.target.checked; afterStateChange(); };
  $('#pLabelText').onchange = e => { pushHistory(); o.labelText = e.target.value.trim(); afterStateChange(); };
  $('#pRot').onchange = e => { pushHistory(); o.rot = parseFloat(e.target.value) || 0; afterStateChange(); };
  $('#pScale').onchange = e => { pushHistory(); o.scale = clamp((parseFloat(e.target.value) || 100) / 100, .1, 10); afterStateChange(); };
  $('#pScaleX').onchange = e => { pushHistory(); o.scaleX = clamp((parseFloat(e.target.value) || 100) / 100, .05, 12); afterStateChange(); };
  $('#pScaleY').onchange = e => { pushHistory(); o.scaleY = clamp((parseFloat(e.target.value) || 100) / 100, .05, 12); afterStateChange(); };
  bindRange('#pHue', '#hueVal', v => v + '°', val => { o.hue = val; }, commitLive);
  bindRange('#pSat', '#satVal', v => v + '%', val => { o.sat = val / 100; }, commitLive);
  bindRange('#pBright', '#brVal', v => v + '%', val => { o.bright = val / 100; }, commitLive);
  $('#pDup').onclick = duplicateSelected;
  $('#pDel').onclick = deleteSelected;
}
function bindRange(sel, valSel, labelFn, apply, commit) {
  const el = $(sel);
  if (!el) return;
  el.oninput = e => { beginLive(); $(valSel).textContent = labelFn(e.target.value); apply(parseFloat(e.target.value)); renderWorld(); };
  el.onchange = commit;
}
function layerOptions(activeId) {
  return '<select id="pLayer">' + state.layers.map(l =>
    `<option value="${l.id}" ${l.id === activeId ? 'selected' : ''}>${esc(l.name)}</option>`).join('') + '</select>';
}
function propOptions(activeId) {
  return '<select id="pPlant">' + (state.props || []).map(p =>
    `<option value="${p.id}" ${p.id === activeId ? 'selected' : ''}>${esc(p.name)}</option>`).join('') + '</select>';
}
function plantOptions(activeId) {
  return '<select id="pPlant">' + state.plants.map(p =>
    `<option value="${p.id}" ${p.id === activeId ? 'selected' : ''}>${esc(p.name)}</option>`).join('') + '</select>';
}

function renderStatus(e) {
  $('#stZoom').textContent = Math.round(view.zoom * 100) + '%';
  $('#stObjects').textContent = `Объектов: ${state.objects.length} · Растений в базе: ${state.plants.length}`;
}
function renderCoords(m) {
  const note = lastSnap ? ' · привязка: ' + (SNAP_LABELS[lastSnap.kind] || '') : '';
  $('#stCoords').textContent = m ? `${fmt(m.x)} м, ${fmt(m.y)} м${note}` : '—';
}

function render() {
  renderTop(); renderWorld(); renderLayers(); renderLibrary(); renderPropLib(); renderProps(); renderTextureLib(); renderCoverTex(); renderStatus(); updateUndoRedo();
}

/* мини-иконки текстур библиотеки на вкладке «Покрытия» */
function renderCoverTex() {
  const box = $('#coverTex');
  if (!box) return;
  const pc = normPending();
  box.innerHTML = TexLib.entries.length ? TexLib.entries.map(t =>
    `<button class="cov-mini${pc.kind === 'texture' && pc.val === t.id ? ' active' : ''}" data-covtex="${t.id}" title="${esc(t.name + (t.desc ? ' — ' + t.desc : ''))}">
      <span class="cmini" style="background-image:url('${t.src}')"></span>
      <span class="cname">${esc(t.name)}</span>
    </button>`).join('')
    : '<p class="empty-note" style="grid-column:1/-1">Текстур пока нет — добавьте их во вкладке «Библиотека текстур» сверху.</p>';
  box.querySelectorAll('[data-covtex]').forEach(b => {
    b.onclick = () => {
      const id = ensureTextureLinked(b.dataset.covtex);
      if (!id) return;
      state.pendingCover = { kind: 'texture', val: id };
      applyPendingFillToSelected();
    };
  });
}

function updateUndoRedo() {
  const u = $('#btnUndo'), r = $('#btnRedo');
  if (u) u.disabled = !undoStack.length;
  if (r) r.disabled = !redoStack.length;
}

/* ================================================================
   Зум и панорамирование
   ================================================================ */
function fitView() {
  const r = stage.getBoundingClientRect();
  const pw = state.plot.w * PPM, ph = state.plot.d * PPM;
  view.zoom = clamp(Math.min((r.width - 120) / pw, (r.height - 120) / ph), .05, 8);
  view.panX = (r.width - pw * view.zoom) / 2;
  view.panY = (r.height - ph * view.zoom) / 2;
  renderWorld(); renderStatus();
}
function zoomAt(cx, cy, factor) {
  const z2 = clamp(view.zoom * factor, .08, 8);
  const k = z2 / view.zoom;
  view.panX = cx - (cx - view.panX) * k;
  view.panY = cy - (cy - view.panY) * k;
  view.zoom = z2;
  renderWorld(); renderStatus();
}
stage.addEventListener('wheel', e => {
  e.preventDefault();
  const r = stage.getBoundingClientRect();
  zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0012));
}, { passive: false });

/* ================================================================
   Взаимодействие с холстом
   ================================================================ */
stage.addEventListener('pointerdown', e => {
  if (e.button === 1 || (e.button === 0 && e.altKey)) {   // панорама
    drag = { type: 'pan', sx: e.clientX, sy: e.clientY, px: view.panX, py: view.panY };
    stage.classList.add('panning');
    stage.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  if (e.button === 2) {   // правая кнопка в любом режиме: правый клик по вершине — удалить точку
    const v = e.target.closest('[data-handle="vertex"]');
    if (v) {
      const o = getObj(v.dataset.id);
      if (o && !layerLocked(o.layerId)) {
        if (o.pts.length > 3) { pushHistory(); o.pts.splice(+v.dataset.vi, 1); afterStateChange(); }
        else alert('У фигуры должно оставаться минимум 3 вершины.');
      }
    }
    e.preventDefault();
    return;
  }
  if (e.button !== 0) return;
  const handle = e.target.closest('[data-handle]');
  if (handle) {
    const o = getObj(handle.dataset.id);
    if (o && layerLocked(o.layerId)) return;   // слой заблокирован — правки запрещены
    if (o) {
      const c = clientToPx(e);
      const ctr = objCenterPx(o);
      const kind = handle.dataset.handle;
      if (kind === 'vertex') {
        drag = { type: 'vmove', id: o.id, vi: +handle.dataset.vi, moved: false };
        stage.setPointerCapture(e.pointerId);
      } else if (kind === 'mid') {
        const mi = +handle.dataset.mi;
        const a = o.pts[mi], b = o.pts[(mi + 1) % o.pts.length];
        pushHistory();
        o.pts.splice(mi + 1, 0, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
        drag = { type: 'vmove', id: o.id, vi: mi + 1, moved: true };
        renderWorld(); renderProps();
        stage.setPointerCapture(e.pointerId);
      } else if (kind === 'rotate') {
        drag = { type: 'rotate', id: o.id, startRot: o.rot || 0, startAng: Math.atan2(c.y - ctr.y, c.x - ctr.x), moved: false };
        stage.setPointerCapture(e.pointerId);
      } else if (kind === 'sx' || kind === 'sy') {
        const p0 = o.plantId ? getPlant(o.plantId) : getProp(o.propId);
        drag = {
          type: kind, id: o.id, moved: false,
          startScaleX: o.scaleX != null ? o.scaleX : 1,
          startScaleY: o.scaleY != null ? o.scaleY : 1,
          startDist: Math.hypot(c.x - ctr.x, c.y - ctr.y) || 1,
        };
        stage.setPointerCapture(e.pointerId);
      } else if (kind === 'scale') {
        if (o.shape === 'circle') {
          drag = { type: 'scircle', id: o.id, startR: o.r, startDist: Math.hypot(c.x - ctr.x, c.y - ctr.y), moved: false };
        } else {
          drag = { type: 'scale', id: o.id, startScale: o.scale || 1, startDist: Math.hypot(c.x - ctr.x, c.y - ctr.y), moved: false };
        }
        stage.setPointerCapture(e.pointerId);
      }
    }
    return;
  }
  const objEl = e.target.closest('[data-id]');
  if (tool === 'select' && objEl) {
    const o = getObj(objEl.dataset.id);
    if (!o) return;
    if (layerLocked(o.layerId)) return;        // замок слоя: объект не выделяется и не двигается
    selectedId = o.id;
    const c = clientToPx(e);
    const isPoly = o.type === 'cover' || (o.type === 'building' && o.shape === 'poly');
    drag = {
      type: 'move', id: o.id, ox: o.x, oy: o.y, sx: c.x, sy: c.y, moved: false,
      snap0: isPoly ? o.pts.map(p => ({ ...p })) : null,
    };
    stage.setPointerCapture(e.pointerId);
    render();
    return;
  }
  // пустое место / инструменты
  if (tool === 'circle') {
    const m = pxToM(clientToPx(e));
    if (!circDraft) { const c = snapWorld(m); circDraft = { x: c.x, y: c.y, cur: c, r: null }; }
    else commitCircle();
    return;
  }
  if (tool === 'poly' || tool === 'cover' || tool === 'coverb') {
    if (!state.activeLayer) { alert('Сначала создайте слой.'); return; }
    if (layerLocked(state.activeLayer)) { alert('Активный слой заблокирован — разблокируйте его в списке слоёв (🔓).'); return; }
    const m = pxToM(clientToPx(e));
    const p = snapWorld(m);
    const now = performance.now();
    const nearPrev = Math.hypot(m.x - lastPolyClick.x, m.y - lastPolyClick.y) * PPM * view.zoom < 12;
    if (now - lastPolyClick.t < 350 && nearPrev) { lastPolyClick.t = 0; commitDraft(); return; }
    lastPolyClick = { t: now, x: m.x, y: m.y };
    /* TAB-режим: точка ставится на точной длине вдоль текущего направления */
    const Lv = parseFloat(dimBuf);
    if (tabLock && Lv > 0 && polyDraft && polyDraft.pts.length) {
      const lp = polyDraft.pts[polyDraft.pts.length - 1];
      let dx = m.x - lp.x, dy = m.y - lp.y;
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-6) {
        polyDraft.pts.push({ x: Math.round((lp.x + dx / dl * Lv) * 1000) / 1000, y: Math.round((lp.y + dy / dl * Lv) * 1000) / 1000 });
        polyDraft.cur = { x: m.x, y: m.y };
        renderWorld();
        return;
      }
    }
    if (!polyDraft) polyDraft = { kind: tool, pts: [p], cur: p };
    else {
      if (polyDraft.pts.length >= 3) {
        const f = polyDraft.pts[0];
        if (Math.hypot(f.x - p.x, f.y - p.y) * PPM * view.zoom < 14) { commitDraft(); return; }
      }
      polyDraft.pts.push(p);
      polyDraft.cur = p;
    }
    renderWorld();
    return;
  }
  if (tool === 'text') {
    const m = snapWorld(pxToM(clientToPx(e)));
    addObject({ type: 'text', x: m.x, y: m.y, text: 'Текст', size: 0.8, color: '#1F2A1E', rot: 0 });
    setTool('select');
    return;
  }
  if (tool === 'measure') {
    const m = snapWorld(pxToM(clientToPx(e)));
    if (!measure || measure.done) measure = { a: m, b: m, done: false };
    else { measure.b = m; measure.done = true; }
    renderWorld();
    return;
  }
  if (tool === 'place') {
    if (state.activeLayer && layerLocked(state.activeLayer)) { alert('Активный слой заблокирован — разблокируйте его, чтобы размещать объекты.'); return; }
    const m = snapWorld(pxToM(clientToPx(e)));
    if (placingPropId) addObject({ type: 'prop', propId: placingPropId, x: m.x, y: m.y, rot: 0, scale: 1 });
    else addObject({ type: 'plant', plantId: placingPlantId, x: m.x, y: m.y, rot: 0, scale: 1 });
    if (!e.shiftKey) stopPlacing(); else render();
    return;
  }
  // инструмент выбора — клик по пустому месту: снимаем выделение
  if (tool === 'select') {
    if (selectedId) { selectedId = null; render(); }
    drag = { type: 'pan', sx: e.clientX, sy: e.clientY, px: view.panX, py: view.panY, maybeDeselect: true };
    stage.setPointerCapture(e.pointerId);
  }
});

stage.addEventListener('pointermove', e => {
  const m = pxToM(clientToPx(e));
  renderCoords(m);
  if (tool === 'place' && (placingPlantId || placingPropId)) {
    ghost = snapWorld(m);
    renderCoords(ghost);
    if (!drag) renderWorld();
    return;
  }
  if (tool === 'measure' && measure && !measure.done) {
    measure.b = snapWorld(m);
    renderCoords(measure.b);
    renderWorld();
    return;
  }
  if (tool === 'circle' && circDraft) {
    circDraft.cur = snapWorld(m);
    renderCoords(circDraft.cur);
    if (!drag) renderWorld();
    return;
  }
  if ((tool === 'poly' || tool === 'cover' || tool === 'coverb') && polyDraft) {
    let p = snapWorld(m);
    if (e.shiftKey && polyDraft.pts.length) {   // привязка углов 15° от последней точки
      const lp = polyDraft.pts[polyDraft.pts.length - 1];
      const dx = p.x - lp.x, dy = p.y - lp.y;
      const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * (Math.PI / 12);
      const len = Math.hypot(dx, dy);
      p = { x: lp.x + len * Math.cos(ang), y: lp.y + len * Math.sin(ang) };
      lastSnap = null;   // угловая привязка важнее точечной
    }
    polyDraft.cur = p;
    renderCoords(p);
    if (!drag) renderWorld();
    return;
  }
  if (!drag) return;
  const c = clientToPx(e);
  if (drag.type === 'pan') {
    view.panX = drag.px + (e.clientX - drag.sx);
    view.panY = drag.py + (e.clientY - drag.sy);
    renderWorld();
    return;
  }
  const o = getObj(drag.id);
  if (!o) return;
  if (drag.type === 'move') {
    if (!drag.moved && Math.hypot(c.x - drag.sx, c.y - drag.sy) < 2) return;
    if (!drag.moved) { pushHistory(); drag.moved = true; }
    const dx = (c.x - drag.sx) / PPM, dy = (c.y - drag.sy) / PPM;
    if (drag.snap0) {
      const pts = drag.snap0.map(p => ({ x: p.x + dx, y: p.y + dy }));
      const ctr = centroid(pts);
      const sp = snapWorld(ctr, { excludeId: o.id });
      const ax = sp.x - ctr.x, ay = sp.y - ctr.y;
      o.pts = pts.map(p => ({ x: Math.round((p.x + ax) * 1000) / 1000, y: Math.round((p.y + ay) * 1000) / 1000 }));
    } else {
      const sp = snapWorld({ x: drag.ox + dx, y: drag.oy + dy }, { excludeId: o.id });
      o.x = clamp(sp.x, -2, state.plot.w + 2);
      o.y = clamp(sp.y, -2, state.plot.d + 2);
    }
    renderWorld();
  } else if (drag.type === 'vmove') {
    if (!drag.moved) { pushHistory(); drag.moved = true; }
    const t = snapWorld(m, { excludePt: { id: o.id, vi: drag.vi } });   // не липнуть к самой себе
    const lp = placeRotatedVertex(o, drag.vi, t);                      // учёт поворота полигона
    o.pts[drag.vi] = { x: Math.round(lp.x * 1000) / 1000, y: Math.round(lp.y * 1000) / 1000 };
    renderWorld();
  } else if (drag.type === 'rotate') {
    const ctr = objCenterPx(o);
    const ang = Math.atan2(c.y - ctr.y, c.x - ctr.x);
    if (!drag.moved) { pushHistory(); drag.moved = true; }
    let deg = drag.startRot + (ang - drag.startAng) * 180 / Math.PI;
    if (e.shiftKey) deg = Math.round(deg / 15) * 15;
    o.rot = ((deg + 540) % 360) - 180;
    renderWorld(); renderProps();
  } else if (drag.type === 'scale') {
    const cx = o.x * PPM, cy = o.y * PPM;
    const dist = Math.hypot(c.x - cx, c.y - cy);
    if (!drag.moved && dist < 3) return;
    if (!drag.moved) { pushHistory(); drag.moved = true; }
    o.scale = clamp(drag.startScale * dist / Math.max(drag.startDist, 1), .1, 10);
    renderWorld();
  } else if (drag.type === 'sx' || drag.type === 'sy') {
    const ctr = objCenterPx(o);
    const { lx, ly } = screenLocalAxis(o, c.x - ctr.x, c.y - ctr.y);
    if (!drag.moved && Math.hypot(c.x - ctr.x, c.y - ctr.y) < 3) return;
    if (!drag.moved) { pushHistory(); drag.moved = true; }
    const raw = drag.type === 'sx' ? drag.startScaleX * lx / drag.startDist : drag.startScaleY * ly / drag.startDist;
    const v = clamp(Math.round(raw * 100) / 100, .05, 12);
    if (drag.type === 'sx') o.scaleX = v; else o.scaleY = v;
    renderWorld(); renderProps();
  } else if (drag.type === 'scircle') {
    const ctr = objCenterPx(o);
    const dist = Math.hypot(c.x - ctr.x, c.y - ctr.y);
    if (!drag.moved) { pushHistory(); drag.moved = true; }
    o.r = clamp(Math.round(drag.startR * dist / Math.max(drag.startDist, 1) * 100) / 100, .2, 60);
    renderWorld();
  }
});

stage.addEventListener('pointerup', e => {
  stage.classList.remove('panning');
  const hadSnap = !!lastSnap;
  if (!drag) { if (hadSnap) { lastSnap = null; renderWorld(); } return; }
  const d = drag; drag = null;
  if (d.moved) { lastSnap = null; save(); render(); }
  else if (hadSnap) { lastSnap = null; renderWorld(); }
});
stage.addEventListener('pointerleave', () => {
  renderCoords(null);
  if (lastSnap && !drag) { lastSnap = null; renderWorld(); }
});
stage.addEventListener('contextmenu', e => e.preventDefault());
stage.addEventListener('dblclick', e => {
  const v = e.target.closest('[data-handle="vertex"]');
  if (v) {
    const o = getObj(v.dataset.id);
    if (o && !layerLocked(o.layerId) && o.pts && o.pts.length > 3) { pushHistory(); o.pts.splice(+v.dataset.vi, 1); afterStateChange(); }
  }
});

/* ---------------- добавление / операции с объектами ---------------- */
function addObject(partial) {
  if (!state.activeLayer) state.activeLayer = state.layers[0]?.id;
  if (!state.activeLayer) { alert('Сначала создайте слой.'); return; }
  if (layerLocked(state.activeLayer)) { alert('Активный слой заблокирован — разблокируйте его в списке слоёв (🔓).'); return; }
  pushHistory();
  const o = { id: uid(), layerId: state.activeLayer, ...partial };
  state.objects.push(o);
  selectedId = o.id;
  afterStateChange();
}
function deleteSelected() {
  if (!selectedId) return;
  const o = getObj(selectedId);
  if (o && layerLocked(o.layerId)) { alert('Слой объекта заблокирован — разблокируйте его (🔓), чтобы удалить.'); return; }
  pushHistory();
  state.objects = state.objects.filter(o => o.id !== selectedId);
  selectedId = null;
  afterStateChange();
}
function duplicateSelected() {
  const o = selectedId && getObj(selectedId);
  if (!o) return;
  if (layerLocked(o.layerId)) { alert('Слой объекта заблокирован — разблокируйте его (🔓), чтобы дублировать.'); return; }
  pushHistory();
  const copy = { ...o, id: uid() };
  if (o.pts) copy.pts = o.pts.map(p => ({ x: p.x + 1, y: p.y + 1 }));   // контур тоже смещаем
  if (typeof o.x === 'number') { copy.x = o.x + 1; copy.y = o.y + 1; }  // у полигонов x/y нет — не плодить NaN
  state.objects.push(copy);
  selectedId = copy.id;
  afterStateChange();
}
/* ---------------- копирование / вставка ---------------- */
function copySelected() {
  const o = selectedId && getObj(selectedId);
  if (!o || layerLocked(o.layerId)) return;
  clipboard = JSON.parse(JSON.stringify(o));
}
function pasteClipboard() {
  if (!clipboard) return;
  if (!state.activeLayer || layerLocked(state.activeLayer)) { alert('Активный слой заблокирован или не существует.'); return; }
  pushHistory();
  const copy = JSON.parse(JSON.stringify(clipboard));
  copy.id = uid();
  if (copy.pts) copy.pts = copy.pts.map(p => ({ x: p.x + 1, y: p.y + 1 }));
  else { copy.x = (copy.x || 0) + 1; copy.y = (copy.y || 0) + 1; }
  copy.layerId = (!getLayer(copy.layerId) || layerLocked(copy.layerId)) ? state.activeLayer : copy.layerId;
  state.objects.push(copy);
  selectedId = copy.id;
  afterStateChange();
}

/* ---------------- инструменты ---------------- */
function setTool(t) {
  tool = t;
  $('#toolSelect').classList.toggle('active', t === 'select');
  $('#toolPoly').classList.toggle('active', t === 'poly');
  $('#toolCircle').classList.toggle('active', t === 'circle');
  $('#toolCover').classList.toggle('active', t === 'cover');
  $('#toolCoverB').classList.toggle('active', t === 'coverb');
  $('#toolMeasure').classList.toggle('active', t === 'measure');
  $('#toolText').classList.toggle('active', t === 'text');
  stage.classList.toggle('tool-place', t === 'place' || t === 'text');
  stage.classList.toggle('tool-rect', t === 'poly' || t === 'cover' || t === 'coverb' || t === 'circle');
  if (t !== 'place') { placingPlantId = null; placingPropId = null; ghost = null; }
  if (t !== 'poly' && t !== 'cover' && t !== 'coverb') polyDraft = null;
  lastSnap = null;
  if (t !== 'circle') circDraft = null;
  if (t !== 'measure') measure = null;
  dimBuf = '';
  tabLock = false;
  const hint = $('#hint');
  if (t === 'place') {
    hint.innerHTML = 'Кликните на холсте, чтобы разместить · <kbd>Shift</kbd> — несколько подряд · <kbd>Esc</kbd> — отмена · привязка к точкам объектов';
    hint.hidden = false;
  } else if (t === 'poly' || t === 'cover' || t === 'coverb') {
    const what = t === 'poly' ? 'строения' : 'покрытия';
    const curve = t === 'coverb' ? 'кривой Безье (контур сразу плавный)' : 'контура';
    hint.innerHTML = `Клик — точка ${curve} · цифры — длина стороны · <kbd>TAB</kbd> — закрепить направление: введите длину и ставьте точки кликом · <kbd>Enter</kbd> без числа — завершить · <kbd>Esc</kbd> — отмена <span id="dimEcho" class="dim-echo"></span>`;
    hint.hidden = false;
  } else if (t === 'circle') {
    hint.innerHTML = `Клик — центр круга · цифры — радиус, <kbd>Enter</kbd> — создать · клик — размер на глаз · <kbd>Esc</kbd> — отмена <span id="dimEcho" class="dim-echo"></span>`;
    hint.hidden = false;
  } else if (t === 'measure') {
    hint.innerHTML = 'Линейка: клик — начало, клик — конец измерения · следующий клик — новое измерение · <kbd>Esc</kbd> — сбросить · измерения не сохраняются в проект';
    hint.hidden = false;
  } else hint.hidden = true;
  renderCoverPresets();
  renderLibrary();
  renderPropLib();
  renderWorld();
}
function updateDimEcho() {
  const el = $('#dimEcho');
  if (!el) return;
  let t = dimBuf ? `сторона: ${dimBuf.replace('.', ',')} м` : '';
  if (tabLock) t += t ? ' · направление закреплено (TAB)' : 'TAB: закрепите направление — введите длину цифрами';
  el.textContent = t;
}
function applyDim() {
  const L = parseFloat(dimBuf);
  dimBuf = '';
  updateDimEcho();
  if (!(L > 0)) {
    if (polyDraft) commitDraft();
    else if (circDraft) commitCircle();
    return;
  }
  if (tool === 'circle' && circDraft) { circDraft.r = L; commitCircle(); return; }
  if (polyDraft && polyDraft.pts.length) {
    const pts = polyDraft.pts;
    const lp = pts[pts.length - 1];
    let dx = 1, dy = 0;
    if (polyDraft.cur) { dx = polyDraft.cur.x - lp.x; dy = polyDraft.cur.y - lp.y; }
    let d = Math.hypot(dx, dy);
    if (d < 1e-9 && pts.length > 1) {
      const prev = pts[pts.length - 2];
      dx = lp.x - prev.x; dy = lp.y - prev.y; d = Math.hypot(dx, dy);
    }
    if (d < 1e-9) { dx = 1; dy = 0; d = 1; }
    pts.push({ x: Math.round((lp.x + dx / d * L) * 1000) / 1000, y: Math.round((lp.y + dy / d * L) * 1000) / 1000 });
    renderWorld();
  }
}
function commitCircle() {
  if (!circDraft) return;
  let r = circDraft.r;
  if (r == null && circDraft.cur) r = Math.hypot(circDraft.cur.x - circDraft.x, circDraft.cur.y - circDraft.y);
  if (!(r >= .2)) { circDraft = null; renderWorld(); return; }
  const lw = parseFloat(($('#lineW') || {}).value);
  const strokeW = Number.isFinite(lw) ? clamp(lw, 0, 24) : 2;
  addObject({ type: 'building', shape: 'circle', x: circDraft.x, y: circDraft.y, r: Math.round(r * 100) / 100, rot: 0, color: '#A9805B', stroke: strokeW });
  circDraft = null;
  setTool('select');
}
function commitDraft() {
  if (!polyDraft || polyDraft.pts.length < 3) return;
  const kind = polyDraft.kind;
  const pts = polyDraft.pts.map(p => ({ ...p }));
  polyDraft = null;
  const lw = parseFloat(($('#lineW') || {}).value);
  const strokeW = Number.isFinite(lw) ? clamp(lw, 0, 24) : 2;
  const pc = normPending();
  if (kind === 'cover' || kind === 'coverb') addObject({ type: 'cover', pts, smooth: kind === 'coverb', stroke: strokeW, fill: pc.kind === 'texture' ? { mode: 'texture', value: pc.val } : { mode: 'preset', value: pc.val || 'grass' } });
  else addObject({ type: 'building', shape: 'poly', pts, rot: 0, color: '#A9805B', dim: true, stroke: strokeW });
  setTool('select');
}
function startPlacing(plantId) {
  placingPropId = null;
  placingPlantId = plantId;
  setTool('place');
}
function startPlacingProp(propId) {
  placingPlantId = null;
  placingPropId = propId;
  setTool('place');
}
function stopPlacing() { setTool('select'); }

$('#toolSelect').onclick = () => setTool('select');
$('#toolPoly').onclick = () => { setTab('builds'); setTool('poly'); };
$('#toolCircle').onclick = () => { setTab('builds'); setTool('circle'); };
$('#toolCover').onclick = () => { setTab('covers'); setTool('cover'); };
$('#toolCoverB').onclick = () => { setTab('covers'); setTool('coverb'); };
$('#toolMeasure').onclick = () => setTool('measure');
$('#toolText').onclick = () => setTool('text');
$('#btnBuildPoly').onclick = () => setTool('poly');
$('#btnBuildCircle').onclick = () => setTool('circle');

function normPending() {
  return typeof state.pendingCover === 'string'
    ? { kind: 'preset', val: state.pendingCover }
    : (state.pendingCover || { kind: 'preset', val: 'grass' });
}
/* если выбрано покрытие — выбранный пресет/текстура сразу применяются к нему */
function applyPendingFillToSelected() {
  const sel = selectedId && getObj(selectedId);
  if (sel && sel.type === 'cover') {
    const pc = normPending();
    pushHistory();
    sel.fill = pc.kind === 'texture' ? { mode: 'texture', value: pc.val } : { mode: 'preset', value: pc.val };
    afterStateChange();
  }
  renderCoverPresets(); renderTextureLib();
}
function renderCoverPresets() {
  const box = $('#coverPresets');
  if (!box) return;
  box.innerHTML = Object.entries(COVERS).map(([k, c]) =>
    `<button class="cov-btn" data-kind="preset" data-val="${k}"><span class="cov-sw" style="background:${c.fill}"></span>${c.name}</button>`).join('');
  box.querySelectorAll('.cov-btn').forEach(b => {
    b.onclick = () => {
      state.pendingCover = { kind: 'preset', val: b.dataset.val };
      applyPendingFillToSelected();
    };
  });
  const pc = normPending();
  const act = box.querySelector(`[data-kind="preset"][data-val="${pc.val}"]`);
  if (act) act.classList.add('active');
}
/* ---- библиотека текстур (правая панель, вкладка «Текстуры») ---- */
function texLibModeText() {
  const where = TexLib.rootName ? ` в «${esc(TexLib.rootName)}»` : '';
  if (TexLib.isOnDisk()) return `папка «Assets»${where} — текстуры сохраняются файлами под вашими названиями`;
  if (TexLib.needGesture) return `папка «Assets»${where} — подтвердите доступ, чтобы работать с файлами`;
  return 'внутреннее хранилище браузера — при первом подключении папки в ней будет создана папка Assets';
}
function renderTexStatus() {
  const el = $('#texLibStatus');
  if (!el) return;
  el.innerHTML = `
    <span>${TexLib.created ? '<b>Библиотека текстур создана при первом запуске.</b> ' : ''}Хранилище: ${texLibModeText()} · текстур: ${TexLib.entries.length}.</span>
    <button id="texPickDir" class="btn tiny">${TexLib.dir ? (TexLib.isOnDisk() ? 'Сменить папку' : 'Подключить папку') : 'Подключить папку на диске'}</button>`;
  const b = $('#texPickDir');
  if (b) b.onclick = async () => {
    try {
      await TexLib.connectFolder();
      relinkProjectTextures();
      render();
      if (TexLib.isOnDisk()) flashSaveNote('Библиотека подключена: папка «Assets»' + (TexLib.rootName ? ' в «' + TexLib.rootName + '»' : '') + ' — текстуры сохраняются файлами');
    } catch (err) {
      if (err && err.name !== 'AbortError') alert('Не удалось подключить папку: ' + err.message);
    }
  };
}
function renderTextureLib() {
  const box = $('#textureLib');
  if (!box) return;
  renderTexStatus();
  const pc = normPending();
  box.innerHTML = TexLib.entries.length ? TexLib.entries.map(t => {
    const inProject = (state.textures || []).some(x => x.libId === t.id);
    return `<button class="lib-card tex-card${pc.kind === 'texture' && pc.val === t.id ? ' active' : ''}" data-tex="${t.id}" title="${esc(t.name + (t.desc ? ' — ' + t.desc : ''))}">
      <span class="licon" style="background-image:url('${t.src}');background-size:cover;background-color:#C9C2B4"></span>
      <span class="lname">${esc(t.name)}</span>
      ${t.desc ? `<span class="lsize" style="max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.desc)}</span>` : ''}
      ${inProject ? '<span class="lib-badge">в проекте</span>' : ''}
      <span class="cov-del" data-deltex="${t.id}" title="Удалить из библиотеки">✕</span>
    </button>`;
  }).join('')
    : '<p class="empty-note" style="grid-column:1/-1">В библиотеке пока нет текстур.<br>Нажмите «＋ Загрузить».</p>';
  box.querySelectorAll('[data-tex]').forEach(b => {
    b.onclick = () => {
      const id = ensureTextureLinked(b.dataset.tex);
      if (!id) return;
      state.pendingCover = { kind: 'texture', val: id };
      applyPendingFillToSelected();
    };
  });
  box.querySelectorAll('[data-deltex]').forEach(dEl => {
    dEl.onclick = e => { e.stopPropagation(); deleteLibTexture(dEl.dataset.deltex); };
  });
}
async function deleteLibTexture(id) {
  const t = TexLib.entries.find(e => e.id === id);
  if (!t) return;
  const inProject = (state.textures || []).some(x => x.libId === id);
  if (inProject) {
    if (!confirm(`Текстура «${t.name}» используется в проекте. Удалить её из библиотеки?\nКопия в текущем проекте сохранится (если проект сохранён в файл — копия будет в файле).`)) return;
  } else if (!confirm(`Удалить текстуру «${t.name}» из библиотеки?`)) return;
  try { await TexLib.remove(id); } catch (e) { alert('Не удалось удалить: ' + e.message); return; }
  render();
  flashSaveNote('Текстура удалена из библиотеки');
}
/* ---- Fill строений: паттерны, текстуры, цвет ---- */
function buildingFillRow(o) {
  const cur = o.fill || { mode: 'color', value: o.color || '#A9805B' };
  return `
        <label>Заполнение <select id="pBFill">
          <option value="color" ${cur.mode === 'color' ? 'selected' : ''}>Свой цвет…</option>
          ${Object.entries(COVERS).map(([k, c]) => `<option value="${k}" ${cur.mode === 'preset' && cur.value === k ? 'selected' : ''}>${c.name} (паттерн)</option>`).join('')}
          ${(state.textures || []).map(t => `<option value="tex:${t.id}" ${cur.mode === 'texture' && cur.value === t.id ? 'selected' : ''}>${esc(t.name)} (текстура)</option>`).join('')}
        </select></label>`;
}
function bindBuildingFill(o) {
  const sel = $('#pBFill');
  if (!sel) return;
  sel.onchange = e => {
    pushHistory();
    const v = e.target.value;
    if (v === 'color') { o.fill = undefined; o.color = $('#pColor') ? $('#pColor').value : o.color; }
    else if (v.startsWith('tex:')) o.fill = { mode: 'texture', value: v.slice(4) };
    else o.fill = { mode: 'preset', value: v };
    afterStateChange();
  };
}

/* ---- текстуры: загрузка через модалку (название + описание) ---- */
let pendingTexSrc = null;
$('#texUpload').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  compressImage(f, 400).then(src => {
    pendingTexSrc = src;
    $('#texPrev').style.backgroundImage = `url('${src}')`;
    $('#inTexName').value = f.name.replace(/\.[^.]+$/, '') || 'Текстура';
    $('#inTexDesc').value = '';
    $('#texNote').textContent = 'Файл сохраняется в библиотеку текстур: ' + (TexLib.isOnDisk()
      ? `папка «Assets»${TexLib.rootName ? ' в «' + TexLib.rootName + '»' : ''} — файлом с именем, которое вы укажете ниже`
      : 'внутреннее хранилище браузера (папку Assets на диске можно подключить вкладкой «Библиотека текстур» сверху)');
    $('#texModal').hidden = false;
    $('#inTexName').focus();
  }).catch(err => alert('Не удалось прочитать изображение: ' + err.message));
});
$('#texCancel').onclick = () => { $('#texModal').hidden = true; pendingTexSrc = null; };
$('#texSave').onclick = async () => {
  if (!pendingTexSrc) { $('#texModal').hidden = true; return; }
  const name = $('#inTexName').value.trim() || 'Текстура';
  const desc = $('#inTexDesc').value.trim();
  const btn = $('#texSave');
  btn.disabled = true;
  try {
    const t = await TexLib.add(name, desc, pendingTexSrc);   // сохранить в библиотеку (папку/хранилище)
    const id = ensureTextureLinked(t.id);                    // и подключить к текущему проекту
    if (id) state.pendingCover = { kind: 'texture', val: id };
    pendingTexSrc = null;
    $('#texModal').hidden = true;
    afterStateChange();
    flashSaveNote(TexLib.isOnDisk() && t.fileName
      ? `Текстура сохранена в папку «${TexLib.dirName}» файлом «${t.fileName}»`
      : 'Текстура добавлена в библиотеку');
  } catch (err) {
    alert('Не удалось сохранить текстуру: ' + err.message);
  } finally {
    btn.disabled = false;
  }
};
$('#texModal').addEventListener('pointerdown', e => { if (e.target === $('#texModal')) { $('#texModal').hidden = true; pendingTexSrc = null; } });

$('#btnAddLayer').onclick = () => {
  pushHistory();
  const l = { id: uid(), name: 'Слой ' + (state.layers.length + 1), visible: true };
  state.layers.push(l);
  state.activeLayer = l.id;
  afterStateChange();
};

/* ================================================================
   Редактор базы растений
   ================================================================ */
let dbEditingId = null;
let dbForm = { iconType: 'builtin', icon: 'birch' };

function openDB() {
  $('#dbModal').hidden = false;
  showDBList();
}
function closeDB() { $('#dbModal').hidden = true; }
function showDBList() {
  $('#dbForm').hidden = true;
  $('#dbList').hidden = false;
  const rows = $('#dbRows');
  rows.innerHTML = '';
  if (!state.plants.length) rows.innerHTML = '<p class="empty-note muted">База пуста. Добавьте первое растение.</p>';
  for (const p of state.plants) {
    const row = document.createElement('div');
    row.className = 'db-row';
    row.innerHTML = `<span class="dicon">${plantThumbSVG(p, 34)}</span>
      <span class="dinfo"><div class="dname">${esc(p.name)}</div><div class="dmeta">${esc(p.cat)} · ${fmt(p.size)} м</div></span>
      <button class="dbtn edit" title="Редактировать">✎</button>
      <button class="dbtn del" title="Удалить">✕</button>`;
    row.querySelector('.edit').onclick = () => openDBForm(p.id);
    row.querySelector('.del').onclick = () => {
      const used = state.objects.filter(o => o.plantId === p.id).length;
      if (used && !confirm(`«${p.name}» используется на плане ${used} раз(а). Удалить из базы? Посаженные экземпляры исчезнут.`)) return;
      pushHistory();
      state.plants = state.plants.filter(x => x.id !== p.id);
      afterStateChange(); showDBList();
    };
    rows.appendChild(row);
  }
}
function renderIconPicker() {
  const box = $('#dbIcons');
  box.innerHTML = '';
  for (const key of Object.keys(BUILTIN_ICONS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-pick' + (dbForm.iconType === 'builtin' && dbForm.icon === key ? ' active' : '');
    b.innerHTML = `<svg viewBox="0 0 100 100">${BUILTIN_ICONS[key]($('#dbColor').value)}</svg><span>${BUILTIN_NAMES[key]}</span>`;
    b.onclick = () => { dbForm.iconType = 'builtin'; dbForm.icon = key; $('#dbUploadName').textContent = ''; renderIconPicker(); };
    box.appendChild(b);
  }
  if (dbForm.iconType === 'image' && dbForm.icon) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-pick active';
    b.innerHTML = `<img src="${dbForm.icon}" alt=""><span>Своя</span>`;
    box.prepend(b);
  }
}
function openDBForm(plantId) {
  dbEditingId = plantId || null;
  const p = plantId ? getPlant(plantId) : null;
  $('#dbList').hidden = true;
  $('#dbForm').hidden = false;
  $('#dbModalTitle').textContent = p ? 'Редактирование растения' : 'Новое растение';
  $('#dbName').value = p ? p.name : '';
  $('#dbCat').value = p ? p.cat : 'Дерево';
  $('#dbSize').value = p ? p.size : 3;
  $('#dbColor').value = p ? (p.iconColor || '#4E7A3A') : '#4E7A3A';
  $('#dbLabel').value = p && p.showLabel ? '1' : '0';
  dbForm = p
    ? { iconType: p.iconType, icon: p.icon }
    : { iconType: 'builtin', icon: 'birch' };
  $('#dbUploadName').textContent = dbForm.iconType === 'image' ? 'Загруженная иконка' : '';
  renderIconPicker();
}
$('#dbColor').addEventListener('input', () => {
  if (dbForm.iconType === 'builtin') renderIconPicker();
});
$('#dbUpload').addEventListener('change', e => {
  const f = e.target.files[0];
  if (!f) return;
  compressImage(f, 400).then(src => {
    dbForm.iconType = 'image'; dbForm.icon = src;
    $('#dbUploadName').textContent = f.name;
    renderIconPicker();
  }).catch(err => alert('Не удалось прочитать изображение: ' + err.message));
  e.target.value = '';
});
$('#dbAddNew').onclick = () => openDBForm(null);
$('#dbFormCancel').onclick = showDBList;
$('#dbClose').onclick = closeDB;
$('#btnEditDB').onclick = openDB;
$('#dbSave').onclick = () => {
  const name = $('#dbName').value.trim();
  if (!name) { alert('Укажите название растения.'); $('#dbName').focus(); return; }
  const data = {
    name,
    cat: $('#dbCat').value,
    size: clamp(parseFloat($('#dbSize').value) || 1, .1, 60),
    iconColor: $('#dbColor').value,
    showLabel: $('#dbLabel').value === '1',
    iconType: dbForm.iconType,
    icon: dbForm.icon,
  };
  pushHistory();
  if (dbEditingId) Object.assign(getPlant(dbEditingId), data);
  else state.plants.push({ id: uid(), ...data });
  afterStateChange();
  showDBList();
};
$('#dbModal').addEventListener('pointerdown', e => { if (e.target === $('#dbModal')) closeDB(); });

/* ================================================================
   База объектов (лавочки, фонтаны и т.п.) + редактор
   ================================================================ */
function renderPropLib() {
  const box = $('#propLib');
  if (!box) return;
  box.innerHTML = '';
  for (const p of state.props || []) {
    const card = document.createElement('button');
    card.className = 'lib-card' + (p.id === placingPropId ? ' active' : '');
    card.title = `${p.name} · ${fmt(p.size)} м`;
    card.innerHTML = `<span class="licon">${propThumbSVG(p, 42)}</span>
      <span class="lname">${esc(p.name)}</span>
      <span class="lsize">${fmt(p.size)} м</span>`;
    card.onclick = () => startPlacingProp(p.id);
    box.appendChild(card);
  }
}

let propEditingId = null;
let propForm = { iconType: 'builtin', icon: 'bench' };
function openPropModal() { $('#propModal').hidden = false; showPropList(); }
function closePropModal() { $('#propModal').hidden = true; }
function showPropList() {
  $('#propForm').hidden = true;
  $('#propList').hidden = false;
  const rows = $('#propRows');
  rows.innerHTML = '';
  if (!(state.props || []).length) rows.innerHTML = '<p class="empty-note muted">База пуста. Добавьте первый объект.</p>';
  for (const p of state.props || []) {
    const row = document.createElement('div');
    row.className = 'db-row';
    row.innerHTML = `<span class="dicon">${propThumbSVG(p, 34)}</span>
      <span class="dinfo"><div class="dname">${esc(p.name)}</div><div class="dmeta">${fmt(p.size)} м</div></span>
      <button class="dbtn edit" title="Редактировать">✎</button>
      <button class="dbtn del" title="Удалить">✕</button>`;
    row.querySelector('.edit').onclick = () => openPropForm(p.id);
    row.querySelector('.del').onclick = () => {
      const used = state.objects.filter(o => o.propId === p.id).length;
      if (used && !confirm(`«${p.name}» размещён на плане ${used} раз(а). Удалить из базы? Размещённые экземпляры исчезнут.`)) return;
      pushHistory();
      state.props = state.props.filter(x => x.id !== p.id);
      afterStateChange(); showPropList();
    };
    rows.appendChild(row);
  }
}
function renderPropIcons() {
  const box = $('#propIcons');
  box.innerHTML = '';
  for (const key of Object.keys(BUILTIN_PROP_ICONS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-pick' + (propForm.iconType === 'builtin' && propForm.icon === key ? ' active' : '');
    b.innerHTML = `<svg viewBox="0 0 100 100">${BUILTIN_PROP_ICONS[key]($('#propColor').value)}</svg>`;
    b.onclick = () => { propForm.iconType = 'builtin'; propForm.icon = key; $('#propUploadName').textContent = ''; renderPropIcons(); };
    box.appendChild(b);
  }
  if (propForm.iconType === 'image' && propForm.icon) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-pick active';
    b.innerHTML = `<img src="${propForm.icon}" alt=""><span>Своя</span>`;
    box.prepend(b);
  }
}
function openPropForm(propId) {
  propEditingId = propId || null;
  const p = propId ? getProp(propId) : null;
  $('#propList').hidden = true;
  $('#propForm').hidden = false;
  $('#propModalTitle').textContent = p ? 'Редактирование объекта' : 'Новый объект';
  $('#propName').value = p ? p.name : '';
  $('#propSize').value = p ? p.size : 1.5;
  $('#propColor').value = p ? (p.iconColor || '#8A6B4F') : '#8A6B4F';
  propForm = p ? { iconType: p.iconType, icon: p.icon } : { iconType: 'builtin', icon: 'bench' };
  $('#propUploadName').textContent = propForm.iconType === 'image' ? 'Загруженная иконка' : '';
  renderPropIcons();
}
$('#propColor').addEventListener('input', () => { if (propForm.iconType === 'builtin') renderPropIcons(); });
$('#propUpload').addEventListener('change', e => {
  const f = e.target.files[0];
  if (!f) return;
  compressImage(f, 400).then(src => {
    propForm.iconType = 'image'; propForm.icon = src;
    $('#propUploadName').textContent = f.name;
    renderPropIcons();
  }).catch(err => alert('Не удалось прочитать изображение: ' + err.message));
  e.target.value = '';
});
$('#btnEditProps').onclick = openPropModal;
$('#propClose').onclick = closePropModal;
$('#propAddNew').onclick = () => openPropForm(null);
$('#propFormCancel').onclick = showPropList;
$('#propSave').onclick = () => {
  const name = $('#propName').value.trim();
  if (!name) { alert('Укажите название.'); $('#propName').focus(); return; }
  const data = {
    name,
    size: clamp(parseFloat($('#propSize').value) || 1, .1, 40),
    iconColor: $('#propColor').value,
    iconType: propForm.iconType,
    icon: propForm.icon,
  };
  pushHistory();
  if (propEditingId) Object.assign(getProp(propEditingId), data);
  else state.props.push({ id: uid(), ...data });
  afterStateChange();
  showPropList();
};
$('#propModal').addEventListener('pointerdown', e => { if (e.target === $('#propModal')) closePropModal(); });

/* ---- вкладки баз (справа сверху) ---- */
let currentTab = 'plants';
function setTab(t) {
  currentTab = t;
  document.querySelectorAll('.db-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  const texTab = $('#tabTex');
  if (texTab) texTab.classList.toggle('active', t === 'textures');
  for (const key of ['Plants', 'Covers', 'Textures', 'Builds', 'Props']) {
    const el = $('#tab' + key);
    if (el) el.hidden = key.toLowerCase() !== t;
  }
}
$('#dbTabs').addEventListener('click', e => {
  const b = e.target.closest('.db-tab');
  if (b) setTab(b.dataset.tab);
});
$('#plotModal').addEventListener('pointerdown', e => { if (e.target === $('#plotModal')) closePlotModal(); });

/* ================================================================
   Модал параметров участка / новый проект
   ================================================================ */
let plotMode = 'edit';   // edit | new
function openPlotModal(mode) {
  plotMode = mode;
  $('#plotModalTitle').textContent = mode === 'new' ? 'Новый проект' : 'Параметры участка';
  $('#inProjName').value = mode === 'new' ? 'Новый проект' : state.name;
  $('#inPlotW').value = state.plot.w;
  $('#inPlotD').value = state.plot.d;
  // заливка фона участка
  const bg = (state.plot && state.plot.bg) || { mode: 'default' };
  const curBg = bg.mode === 'color' ? 'color' : bg.mode === 'tex' ? 'tex:' + bg.value : bg.mode === 'cov' ? 'cov:' + bg.value : 'default';
  $('#inBg').innerHTML = '<option value="default">По умолчанию</option>'
    + Object.entries(COVERS).map(([k, c]) => `<option value="cov:${k}">${c.name} (паттерн)</option>`).join('')
    + (state.textures || []).map(t => `<option value="tex:${t.id}">${esc(t.name)} (текстура)</option>`).join('')
    + TexLib.entries.filter(e => !(state.textures || []).some(x => x.libId === e.id)).map(e => `<option value="lib:${e.id}">${esc(e.name)} (из библиотеки)</option>`).join('')
    + '<option value="color">Свой цвет…</option>';
  $('#inBg').value = [...$('#inBg').options].some(o => o.value === curBg) ? curBg : 'default';
  $('#inBgColor').value = bg.mode === 'color' ? bg.value : '#CBDCC0';
  $('#inBgColorRow').hidden = $('#inBg').value !== 'color';
  $('#inBg').onchange = e => { $('#inBgColorRow').hidden = e.target.value !== 'color'; };
  $('#plotApply').textContent = mode === 'new' ? 'Создать' : 'Применить';
  $('#plotModal').hidden = false;
}
function closePlotModal() { $('#plotModal').hidden = true; }
$('#btnPlot').onclick = () => openPlotModal('edit');
$('#plotChip').onclick = () => openPlotModal('edit');
$('#plotCancel').onclick = closePlotModal;
$('#plotApply').onclick = () => {
  const w = clamp(parseFloat($('#inPlotW').value) || 20, 2, 500);
  const d = clamp(parseFloat($('#inPlotD').value) || 15, 2, 500);
  const name = $('#inProjName').value.trim() || 'Мой участок';
  const bgv = $('#inBg') ? $('#inBg').value : 'default';
  let bg;
  if (bgv === 'default') bg = { mode: 'default' };
  else if (bgv === 'color') bg = { mode: 'color', value: $('#inBgColor').value };
  else if (bgv.startsWith('tex:')) bg = { mode: 'tex', value: bgv.slice(4) };
  else if (bgv.startsWith('lib:')) { const id = ensureTextureLinked(bgv.slice(4)); bg = id ? { mode: 'tex', value: id } : { mode: 'default' }; }
  else bg = { mode: 'cov', value: bgv.slice(4) };
  if (plotMode === 'new') {
    state = defaultState();
    state.name = name;
    state.plot = { w, d, bg };
    selectedId = null; undoStack = []; redoStack = [];
  } else {
    pushHistory();
    state.name = name;
    state.plot = { ...state.plot, w, d, bg };
  }
  closePlotModal();
  fitView();
  afterStateChange();
};
$('#projectName').addEventListener('change', e => {
  pushHistory();
  state.name = e.target.value.trim() || 'Без названия';
  afterStateChange();
});

/* ================================================================
   Экспорт / импорт
   ================================================================ */
const exportMenu = $('#exportMenu');
$('#btnExport').onclick = e => { e.stopPropagation(); exportMenu.hidden = !exportMenu.hidden; };
document.addEventListener('click', () => { exportMenu.hidden = true; $('#saveMenu').hidden = true; $('#openMenu').hidden = true; });
exportMenu.addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  exportMenu.hidden = true;
  if (act === 'png') exportPNG();
  if (act === 'spec') openSpec();
});

/* ---- вкладки проектов: Новый / Сохранить / Открыть ---- */
$('#tabNew').onclick = () => {
  if (state.objects.length &&
      confirm('Сохранить текущий проект в браузере перед созданием нового?\n«OK» — сохранить и продолжить, «Отмена» — продолжить без сохранения.')) {
    saveProjectToBrowser();
  }
  openPlotModal('new');
};
$('#tabSave').onclick = e => { e.stopPropagation(); $('#saveMenu').hidden = !$('#saveMenu').hidden; $('#openMenu').hidden = true; };
$('#tabOpen').onclick = e => { e.stopPropagation(); $('#openMenu').hidden = !$('#openMenu').hidden; $('#saveMenu').hidden = true; };
$('#saveMenu').addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  $('#saveMenu').hidden = true;
  if (act === 'browser') saveProjectToBrowser();
  if (act === 'file') { exportJSON(); flashSaveNote('Файл проекта сохранён: ' + fileName('.json')); }
});
$('#openMenu').addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  $('#openMenu').hidden = true;
  if (act === 'browser') openProjectsModal();
  if (act === 'file') $('#importFile').click();
});
$('#projListClose').onclick = closeProjectsModal;
$('#projListCancel').onclick = closeProjectsModal;
$('#projectsModal').addEventListener('pointerdown', e => { if (e.target === $('#projectsModal')) closeProjectsModal(); });

/* ---- вкладка «Библиотека текстур» (верхняя панель) + Undo/Redo + папка Assets ---- */
$('#tabTex').onclick = () => {
  setTab(currentTab === 'textures' ? 'plants' : 'textures');
};
$('#btnUndo').onclick = () => undo();
$('#btnRedo').onclick = () => redo();
$('#propsClose').onclick = () => { selectedId = null; render(); };
$('#assetsConnect').onclick = async () => {
  try {
    await TexLib.connectFolder();
    $('#assetsModal').hidden = true;
    relinkProjectTextures();
    render();
    flashSaveNote('Создана папка «Assets»' + (TexLib.rootName ? ' в «' + TexLib.rootName + '»' : '') + ' — текстуры сохраняются в неё файлами');
  } catch (err) {
    if (err && err.name !== 'AbortError') alert('Не удалось создать папку Assets: ' + err.message);
  }
};
$('#assetsLater').onclick = () => { $('#assetsModal').hidden = true; };
$('#assetsModal').addEventListener('pointerdown', e => { if (e.target === $('#assetsModal')) $('#assetsModal').hidden = true; });

function buildExportSVG() {
  const { w: W, d: D } = state.plot;
  const pad = 60;
  const pw = W * PPM, ph = D * PPM;
  let inner = coverDefs();
  inner += `<rect x="0" y="0" width="${pw}" height="${ph}" fill="${bgFillAttr()}"/>`;
  for (let m = 0; m <= Math.round(W); m++) {
    const maj = m % 5 === 0;
    inner += `<line x1="${m * PPM}" y1="0" x2="${m * PPM}" y2="${ph}" stroke="${maj ? 'rgba(31,42,30,.18)' : 'rgba(31,42,30,.08)'}" stroke-width="${maj ? 1.2 : .8}"/>`;
  }
  for (let m = 0; m <= Math.round(D); m++) {
    const maj = m % 5 === 0;
    inner += `<line x1="0" y1="${m * PPM}" x2="${pw}" y2="${m * PPM}" stroke="${maj ? 'rgba(31,42,30,.18)' : 'rgba(31,42,30,.08)'}" stroke-width="${maj ? 1.2 : .8}"/>`;
  }
  inner += `<rect x="0" y="0" width="${pw}" height="${ph}" fill="none" stroke="#8A7F63" stroke-width="4"/>`;
  // масштабная линейка
  const barM = Math.max(1, Math.round(W / 8));
  const bw = barM * PPM, bx = 0, by = ph - 34;
  inner += `<g transform="translate(${bx},${by})" font-family="Manrope,sans-serif">
    <text x="0" y="-4" font-size="12" font-weight="600" fill="#1F2A1E" stroke="#F4F3EC" stroke-width="3" paint-order="stroke">Масштаб</text>
    <rect x="0" y="4" width="${bw / 2}" height="6" fill="#1F2A1E"/>
    <rect x="${bw / 2}" y="4" width="${bw / 2}" height="6" fill="#F4F3EC" stroke="#1F2A1E" stroke-width="1"/>
    <text x="0" y="${22}" font-size="11" fill="#1F2A1E" stroke="#F4F3EC" stroke-width="3" paint-order="stroke">0</text>
    <text x="${bw}" y="${22}" text-anchor="end" font-size="11" fill="#1F2A1E" stroke="#F4F3EC" stroke-width="3" paint-order="stroke">${barM} м</text>
  </g>`;
  for (let li = state.layers.length - 1; li >= 0; li--) {
    const l = state.layers[li];
    if (!l.visible) continue;
    for (const o of state.objects) if (o.type !== 'text' && o.layerId === l.id) inner += objectMarkup(o);
  }
  /* текст — поверх всего */
  for (const o of state.objects) if (o.type === 'text') inner += textMarkup(o);
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${pw + pad * 2}" height="${ph + pad * 2}" viewBox="0 0 ${pw + pad * 2} ${ph + pad * 2}">
    <rect width="100%" height="100%" fill="#F4F3EC"/>
    <text x="${pw / 2 + pad}" y="38" text-anchor="middle" font-size="20" font-weight="700" font-family="Manrope,sans-serif" fill="#1F2A1E">${esc(state.name)} — ${fmt(W)} × ${fmt(D)} м</text>
    <g transform="translate(${pad},${pad})">${inner}</g>
  </svg>`;
}
function exportPNG() {
  const svgStr = buildExportSVG();
  const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const scale = Math.min(2, 8192 / Math.max(img.width, img.height, 1));   // большие участки не превышают лимит canvas
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.width * scale); cv.height = Math.round(img.height * scale);
    const ctx = cv.getContext('2d');
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    cv.toBlob(b => {
      if (b) downloadBlob(b, fileName('.png'));
      else alert('Не удалось сохранить PNG — попробуйте уменьшить участок.');
    });
  };
  img.onerror = () => { URL.revokeObjectURL(url); alert('Не удалось отрендерить PNG.'); };
  img.src = url;
}
function exportJSON() {
  downloadBlob(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }), fileName('.json'));
}

/* ---------------- спецификация ---------------- */
function specRows() {
  const groups = [];
  const mkGroup = (title, kind) => { const g = { title, kind, rows: [] }; groups.push(g); return g; };
  const gPlants = mkGroup('Растения', 'plants');
  const gProps = mkGroup('Объекты', 'props');
  const gBuild = mkGroup('Строения', 'build');
  const gCover = mkGroup('Покрытия', 'cover');
  const plantMap = new Map(), propMap = new Map();
  for (const o of state.objects) {
    if (o.type === 'plant') {
      const p = getPlant(o.plantId);
      if (!p) continue;
      let r = plantMap.get(p.id);
      if (!r) { r = { name: p.name, cat: p.cat, size: p.size, count: 0, areaTotal: 0 }; plantMap.set(p.id, r); gPlants.rows.push(r); }
      const d = p.size * (o.scale || 1);
      r.count++; r.areaTotal += Math.PI * (d / 2) ** 2;
    } else if (o.type === 'prop') {
      const p = getProp(o.propId);
      if (!p) continue;
      let r = propMap.get(p.id);
      if (!r) { r = { name: p.name, count: 0, areaTotal: 0 }; propMap.set(p.id, r); gProps.rows.push(r); }
      const d = p.size * (o.scale || 1);
      r.count++; r.areaTotal += Math.PI * (d / 2) ** 2;
    } else if (o.type === 'building') {
      const area = o.shape === 'circle' ? Math.PI * o.r * o.r : o.pts ? polyArea(o.pts) : (o.w || 0) * (o.h || 0);
      gBuild.rows.push({ name: o.label || 'Строение', areaTotal: area });
    } else if (o.type === 'cover') {
      gCover.rows.push({ name: o.label || 'Покрытие', areaTotal: o.pts ? polyArea(o.pts) : 0 });
    }
  }
  for (const g of [gPlants, gProps]) if (!g.rows.length) groups.splice(groups.indexOf(g), 1);
  return groups.filter(g => g.rows.length);
}
function openSpec() {
  const groups = specRows();
  const body = $('#specBody');
  if (!groups.length) {
    body.innerHTML = '<p class="empty-note">На плане пока нет растений, объектов и строений — спецификация пуста.</p>';
  } else {
    body.innerHTML = groups.map(g => {
      const rows = g.rows.map(r => g.kind === 'plants'
        ? `<tr><td>${esc(r.name)}</td><td class="num">${esc(r.cat || '')}</td><td class="num">${fmt(r.size)} м</td><td class="num">${r.count}</td><td class="num">${fmt(r.areaTotal)} м²</td></tr>`
        : g.kind === 'props'
        ? `<tr><td>${esc(r.name)}</td><td class="num"></td><td class="num"></td><td class="num">${r.count}</td><td class="num">${fmt(r.areaTotal)} м²</td></tr>`
        : `<tr><td>${esc(r.name)}</td><td class="num"></td><td class="num"></td><td class="num">1</td><td class="num">${fmt(r.areaTotal)} м²</td></tr>`).join('');
      const total = g.rows.reduce((s, r) => s + r.areaTotal, 0);
      return `<table class="spec-table"><thead><tr><th>Название</th><th>Категория / размер</th><th></th><th>Кол-во</th><th>Площадь, м²</th></tr></thead><tbody>${rows}<tr class="spec-total"><td colspan="4">Итого: ${esc(g.title.toLowerCase())}</td><td class="num">${fmt(total)} м²</td></tr></tbody></table>`;
    }).join('');
  }
  $('#specModal').hidden = false;
}
function exportSpecCsv() {
  const groups = specRows();
  const lines = ['Раздел;Название;Категория;Кол-во;Площадь всего, м2'];
  for (const g of groups) {
    for (const r of g.rows) {
      lines.push([g.title, String(r.name).replace(/;/g, ','), String(r.cat || '').replace(/;/g, ','), r.count ?? 1, fmt(r.areaTotal).replace(',', '.')].join(';'));
    }
  }
  downloadBlob(new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }), fileName(' — спецификация') + '.csv');
}
$('#specClose').onclick = () => { $('#specModal').hidden = true; };
$('#specOk').onclick = () => { $('#specModal').hidden = true; };
$('#specCsv').onclick = exportSpecCsv;
$('#specModal').addEventListener('pointerdown', e => { if (e.target === $('#specModal')) $('#specModal').hidden = true; });
function fileName(ext) {
  return (state.name.replace(/[^\wа-яА-ЯёЁ -]/g, '').trim() || 'plan') + ext;
}

/* ---------------- сжатие изображений до maxKB ---------------- */
function compressImage(file, maxKB = 400) {
  return new Promise((resolve, reject) => {
    const rd = new FileReader();
    rd.onload = () => {
      const src = rd.result;
      const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
      const isPng = file.type === 'image/png';
      if (file.size <= maxKB * 1024 || isSvg) { resolve(src); return; }   // SVG не растрируем
      const img = new Image();
      img.onload = () => {
        let maxSide = 1600;
        let quality = 0.85;
        for (let attempt = 0; attempt < 9; attempt++) {
          let w = img.width || 1, h = img.height || 1;
          const s = Math.min(1, maxSide / Math.max(w, h));
          w = Math.max(1, Math.round(w * s)); h = Math.max(1, Math.round(h * s));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          const out = isPng ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', quality);   // PNG сохраняет прозрачность
          if (out.length * 0.75 <= maxKB * 1024 || (w <= 200 && h <= 200)) { resolve(out); return; }
          if (isPng) maxSide = Math.max(160, Math.round(maxSide * 0.7));
          else {
            quality = Math.max(0.5, quality - 0.12);
            if (quality <= 0.5) maxSide = Math.max(200, Math.round(maxSide * 0.75));
          }
        }
        resolve(src);
      };
      img.onerror = () => resolve(src);
      img.src = src;
    };
    rd.onerror = () => reject(new Error('чтение файла'));
    rd.readAsDataURL(file);
  });
}
function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('#importFile').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    try {
      const data = normalizeState(JSON.parse(rd.result));
      if (!data) throw new Error('bad');
      state = data;
      selectedId = null; undoStack = []; redoStack = [];
      relinkProjectTextures();
      fitView(); afterStateChange();
      flashSaveNote('Проект открыт из файла: «' + state.name + '»');
    } catch (err) { alert('Это не похоже на файл проекта GreenPlan.'); }
  };
  rd.readAsText(f);
});

/* ================================================================
   Клавиатура
   ================================================================ */
document.addEventListener('keydown', e => {
  const inField = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '');
  if (e.key === 'Escape') {
    if (!$('#dbModal').hidden) { closeDB(); return; }
    if (!$('#plotModal').hidden) { closePlotModal(); return; }
    if (!$('#specModal').hidden) { $('#specModal').hidden = true; return; }
    if (!$('#texModal').hidden) { $('#texModal').hidden = true; pendingTexSrc = null; return; }
    if (!$('#propModal').hidden) { closePropModal(); return; }
    if (!$('#projectsModal').hidden) { closeProjectsModal(); return; }
    if (measure) { measure = null; renderWorld(); }
    setTool('select');
    if (selectedId) { selectedId = null; render(); }
    return;
  }
  if (inField) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); e.shiftKey ? (exportJSON(), flashSaveNote('Файл проекта сохранён: ' + fileName('.json'))) : saveProjectToBrowser(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); openProjectsModal(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelected(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); copySelected(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') { e.preventDefault(); copySelected(); deleteSelected(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') { e.preventDefault(); pasteClipboard(); return; }
  if (tool === 'poly' || tool === 'cover' || tool === 'coverb' || tool === 'circle') {
    if (e.key === 'Tab') { e.preventDefault(); tabLock = !tabLock; updateDimEcho(); return; }
    if (/^[0-9]$/.test(e.key) || e.key === ',' || e.key === '.') { dimBuf += e.key.replace(',', '.'); updateDimEcho(); return; }
    if (e.key === 'Backspace') { e.preventDefault(); if (dimBuf) dimBuf = dimBuf.slice(0, -1); else if (polyDraft && polyDraft.pts.length) polyDraft.pts.pop(); updateDimEcho(); renderWorld(); return; }
    if (e.key === 'Enter') { e.preventDefault(); applyDim(); return; }
  }
  if (e.key === 'Delete') { deleteSelected(); return; }
  if (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'с') { setTab('builds'); setTool('circle'); return; }
  if (e.key.toLowerCase() === 'v' || e.key.toLowerCase() === 'м') { setTool('select'); return; }
  if (e.key.toLowerCase() === 'n' || e.key.toLowerCase() === 'т' || e.key.toLowerCase() === 'b') { setTool('poly'); return; }
  if (e.key.toLowerCase() === 'p' || e.key.toLowerCase() === 'з') setTool('cover');
  if (e.key.toLowerCase() === 'm' || e.key.toLowerCase() === 'ь') { setTool('measure'); return; }
  if (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'л') { setTab('covers'); setTool('coverb'); return; }
  if (e.key.toLowerCase() === 't' || e.key.toLowerCase() === 'е') { setTool('text'); return; }
  if (e.key === '+' || e.key === '=') { const r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.2); }
  if (e.key === '-') { const r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1 / 1.2); }
  if (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'а') fitView();
});

/* ================================================================
   Прочие UI
   ================================================================ */
$('#zoomIn').onclick = () => { const r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.25); };
$('#zoomOut').onclick = () => { const r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, .8); };
$('#zoomFit').onclick = fitView;
window.addEventListener('resize', () => renderWorld());

/* ================================================================
   Старт
   ================================================================ */
(async function startup() {
  const fresh = !load();
  if (fresh) { state = defaultState(); save(); }
  /* библиотека текстур создаётся при первом запуске и заполняется из папки/хранилища */
  try { await TexLib.init(); } catch (e) { console.warn('Библиотека текстур недоступна', e); }
  relinkProjectTextures();
  fitView();
  render();
  setTool('select');
  if (fresh) openPlotModal('new');
  /* при первом открытии предлагаем создать папку Assets для файлов текстур */
  if (TexLib.created && !TexLib.dir && window.showDirectoryPicker) $('#assetsModal').hidden = false;
  if (TexLib.created) flashSaveNote('Библиотека текстур создана — вкладка «Библиотека текстур» сверху');
})();
