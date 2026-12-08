import { makeZip } from './zip.mjs';
import { VERSION, defaults, now, uuid, base64, bytesOf, textOf, fhirOf, expand, parseInput, plan, standaloneImage, run, TIMEOUTS, UNFINISHED, RETRY_STATES } from './core.mjs';

const $ = (id) => document.getElementById(id);
const el = (t, txt) => { const n = document.createElement(t); if (txt != null) n.textContent = txt; return n; };
const status = (t) => ($('status').textContent = t);
const on = (id, fn) => $(id).addEventListener('click', () => Promise.resolve().then(fn).catch((e) => status('Error: ' + e.message)));
const keys = Object.keys(defaults);
const profileKey = 'hcooper-visible-connection-v1';
const txKey = 'hcooper-oauth-transaction-v1';
const dbName = 'hcooper-archive-db-v1';

let session = null;
let busy = false;
let controller = null;
let rows = [];
let refs = [];
let files = [];
let seenRefKeys = new Set();
let seenFileKeys = new Set();
let cap = null;
let original = [];
let selected = null;
let displayStart = 0;
let fileStart = 0;
let refStart = 0;
let rowPage = -1, refPage = -1, filePage = -1;
let previewURL = null;
let renderPending = false;
let refTextView = false;
let dbPromise = null;
let manifest = { id: uuid(), started: now(), version: VERSION, generated: 0, events: [] };
let groups = { prog: { files: [], selected: null }, search: { files: [], selected: null } };

const STORES = ['rows', 'meta', 'bodies', 'chunks', 'refs', 'files', 'filedata', 'occ'];
const persistOn = () => typeof indexedDB !== 'undefined' && !!$('useIndexedDb')?.checked;
const refIndex = new Map();
const cleanRow = (r) => { const { _index, _live, _seen, rawBase64, references, ...rest } = r; return rest; };

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolveDb) => {
    try {
      const req = indexedDB.open(dbName, 3);
      req.onupgradeneeded = () => {
        const db = req.result;
        const mk = (n, kp) => { if (!db.objectStoreNames.contains(n)) db.createObjectStore(n, { keyPath: kp }); };
        mk('rows', 'id'); mk('meta', 'key'); mk('bodies', 'id'); mk('chunks', 'key'); mk('refs', 'k'); mk('files', 'id'); mk('filedata', 'id');
        if (!db.objectStoreNames.contains('occ')) db.createObjectStore('occ', { autoIncrement: true });
      };
      req.onsuccess = () => resolveDb(req.result);
      req.onerror = () => resolveDb(null);
      req.onblocked = () => resolveDb(null);
    } catch { resolveDb(null); }
  });
  return dbPromise;
}
async function activeDb() { return $('useIndexedDb')?.checked ? openDb() : null; }
async function dbWrite(ops) {
  const db = await activeDb();
  if (!db || !ops.length) return false;
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction([...new Set(ops.map((o) => o[0]))], 'readwrite'); } catch (e) { reject(e); return; }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted (storage may be full)'));
    try {
      for (const [s, op, v] of ops) {
        const os = tx.objectStore(s);
        if (op === 'put') os.put(v); else if (op === 'add') os.add(v); else if (op === 'delete') os.delete(v); else if (op === 'clear') os.clear();
      }
    } catch (e) { try { tx.abort(); } catch {} reject(e); }
  });
}
async function dbRead(storeName, how, arg) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const os = db.transaction(storeName, 'readonly').objectStore(storeName);
      const rq = how === 'get' ? os.get(arg) : how === 'keys' ? os.getAllKeys() : how === 'range' ? os.getAll(arg) : os.getAll();
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function clearDb() {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES, 'readwrite');
      for (const s of STORES) tx.objectStore(s).clear();
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    } catch { resolve(); }
  });
}
const store = {
  saveRow: (r) => dbWrite([['rows', 'put', cleanRow(r)]]),
  saveRows: (rs) => dbWrite(rs.map((r) => ['rows', 'put', cleanRow(r)])),
  saveChunk: (id, attempt, seq, bytes) => dbWrite([['chunks', 'put', { key: id + '|' + attempt + '|' + String(seq).padStart(8, '0'), id, attempt, seq, bytes }]]),
  saveBody: (id, bytes) => dbWrite([['bodies', 'put', { id, bytes }]]),
  clearChunks: (id) => dbWrite([['chunks', 'delete', IDBKeyRange.bound(id + '|', id + '|\uffff')]]),
  saveManifest: () => dbWrite([['meta', 'put', { key: 'manifest', value: manifest }]]),
  async saveExtract(row, added) {
    const ops = [];
    for (const r of added.refs || []) { const { occ, ...rest } = r; ops.push(['refs', 'put', rest]); }
    for (const o of added.occ || []) ops.push(['occ', 'add', o]);
    for (const f of added.files || []) { const { data, ...meta } = f; ops.push(['files', 'put', meta], ['filedata', 'put', { id: f.id, data }]); }
    const ok = await dbWrite(ops);
    if (ok) for (const f of added.files || []) { delete f.data; f._inDb = true; }
    return ok;
  },
};
async function loadBody(row) {
  const rec = await dbRead('bodies', 'get', row.id);
  return rec && rec.bytes ? base64(rec.bytes) : null;
}
async function withBody(row) {
  if (row.rawBase64 != null || !row.bodyStored) return row;
  const b = await loadBody(row);
  return b == null ? row : { ...row, rawBase64: b };
}
async function fileData(f) {
  if (f.data != null) return f.data;
  const rec = await dbRead('filedata', 'get', f.id);
  return rec && rec.data != null ? rec.data : '';
}
async function partialAttempts(id) {
  const list = (await dbRead('chunks', 'range', IDBKeyRange.bound(id + '|', id + '|\uffff'))) || [];
  const by = new Map();
  for (const c of list) { if (!by.has(c.attempt)) by.set(c.attempt, []); by.get(c.attempt).push(c.bytes); }
  return [...by].map(([attempt, ps]) => {
    const n = ps.reduce((s, p) => s + p.length, 0);
    const b = new Uint8Array(n);
    let o = 0;
    for (const p of ps) { b.set(p, o); o += p.length; }
    return { attempt, bytes: n, rawBase64: base64(b) };
  });
}
async function occurrenceMap() {
  const occ = new Map();
  if (persistOn()) for (const o of (await dbRead('occ', 'all')) || []) { if (!occ.has(o.k)) occ.set(o.k, []); occ.get(o.k).push([o.s, o.p]); }
  return occ;
}

function deepCloneReq(x) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(x); } catch {}
  }
  return JSON.parse(JSON.stringify(x));
}

function cfg() {
  return Object.fromEntries(keys.map((k) => [k, (k === 'followNext' || k === 'prettyJson') ? $(k).checked : $(k).value.trim()]));
}
function setCfg(c) {
  for (const k of keys) {
    if (k === 'followNext' || k === 'prettyJson') $(k).checked = !!c[k];
    else $(k).value = c[k] ?? '';
  }
}
function event(type, detail = {}) {
  manifest.events.push({ type, at: now(), ...detail });
}
function save(name, data, type = 'application/octet-stream') {
  const b = data instanceof Blob ? data : new Blob([data], { type });
  const a = el('a');
  a.href = URL.createObjectURL(b);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
const stamp = () => now().replace(/[:.]/g, '-');
const nj = (v) => (v ? new Date(v).toLocaleString('en-US', { timeZone: 'America/New_York' }) : '');
function profile() {
  try { return JSON.parse(localStorage.getItem(profileKey) || '{}'); } catch { return {}; }
}
setCfg({ ...defaults, ...profile() });

function connection() {
  const c = cfg();
  const expired = session?.expires && Date.now() >= session.expires;
  $('connection').textContent = session
    ? (expired ? 'Connected · token expired (reconnect)' : 'Connected · patient context established')
    : 'Not connected';
  $('grant').textContent = 'Requested: ' + c.scope + '\nGranted: ' + (session?.scope || '(not supplied)') + (session?.expires ? ' · expires ' + nj(session.expires) + (expired ? ' [EXPIRED]' : '') : '');
}
function disable() {
  for (const id of ['resume', 'retryStalled', 'reprocess', 'connect', 'runEditor', 'runAll', 'runTerms', 'fetchRun', 'follow', 'attachments', 'pictures', 'next', 'retry', 'fresh', 'metadata', 'newArchive', 'applySettings', 'resetProfile', 'clearConn']) {
    $(id).disabled = busy;
  }
  $('stop').disabled = !busy;
}
function changeSettings(values) {
  const old = cfg();
  const c = { ...old, ...values };
  for (const k of keys) if (k in values && typeof values[k] !== typeof defaults[k]) throw Error('Wrong type for ' + k);
  if (session && ['base', 'client', 'redirect', 'scope', 'authorize', 'token'].some((k) => old[k] !== c[k])) session = null;
  setCfg(c);
  event('settings applied', { settings: c });
  connection();
}

on('saveProfile', () => { localStorage.setItem(profileKey, JSON.stringify(cfg())); status('Public connection settings remembered in browser.'); });
on('resetProfile', () => { localStorage.removeItem(profileKey); changeSettings(defaults); });
on('clearConn', () => changeSettings(Object.fromEntries(keys.map((k) => [k, (k === 'followNext' || k === 'prettyJson') ? false : '']))));
for (const k of keys) {
  $(k).addEventListener('change', () => {
    if (session && ['base', 'client', 'redirect', 'scope', 'authorize', 'token'].includes(k)) {
      session = null;
      status('Connection settings changed. Reconnect.');
    }
    connection();
    render();
  });
}

function renderInputs(g) {
  const st = groups[g];
  const box = $(g + 'Files');
  box.replaceChildren();
  for (const f of st.files) {
    const row = el('div');
    row.className = 'fileRow';
    const check = el('input');
    check.type = 'checkbox';
    check.checked = f.active;
    check.onchange = () => (f.active = check.checked);
    const n = el('span', f.name + (st.selected === f.id ? ' · editing' : ''));
    const b = el('button', 'Edit');
    b.onclick = () => { st.selected = f.id; $(g + 'Editor').value = f.text; renderInputs(g); };
    const del = el('button', 'Remove');
    del.onclick = () => {
      st.files = st.files.filter((x) => x.id !== f.id);
      if (st.selected === f.id) { st.selected = null; $(g + 'Editor').value = ''; }
      renderInputs(g);
    };
    row.append(check, n, b, del);
    box.append(row);
  }
}

for (const g of ['prog', 'search']) {
  const st = groups[g];
  $(g + 'Upload').onchange = async (e) => {
    const input = e.target;
    const picked = Array.from(input.files || []);
    try {
      let n = 0;
      for (const f of picked) { st.files.push({ id: uuid(), name: f.name, text: await f.text(), active: true }); n++; }
      if (st.files.length) { st.selected = st.files.at(-1).id; $(g + 'Editor').value = st.files.at(-1).text; }
      renderInputs(g);
      $(g + 'Status').textContent = 'Loaded ' + n + ' file(s): ' + picked.map((f) => f.name).join(', ');
    } catch (err) {
      $(g + 'Status').textContent = 'Upload error: ' + err.message;
      status('Upload error: ' + err.message);
    } finally { input.value = ''; }
  };
  function store(isNew) {
    const t = $(g + 'Editor').value;
    let f = !isNew && st.files.find((x) => x.id === st.selected);
    if (!f) {
      let name;
      try { name = parseInput(t).name; } catch {}
      f = { id: uuid(), name: name || g + '-' + stamp() + '.json', active: true };
      st.files.push(f);
    }
    f.text = t;
    st.selected = f.id;
    renderInputs(g);
    $(g + 'Status').textContent = 'Saved editor to ' + f.name;
  }
  on(g + 'Save', () => store(false));
  on(g + 'SaveNew', () => store(true));
  on(g + 'Clear', () => { $(g + 'Editor').value = ''; st.selected = null; renderInputs(g); });
  on(g + 'New', () => { $(g + 'Editor').value = ''; st.selected = null; renderInputs(g); });
  on(g + 'ClearFiles', () => { st.files = []; st.selected = null; $(g + 'Editor').value = ''; renderInputs(g); });
  on(g + 'Expand', () => $(g + 'Editor').classList.toggle('expand'));
  on(g + 'Pretty', () => {
    const parsed = JSON.parse($(g + 'Editor').value);
    $(g + 'Editor').value = JSON.stringify(parsed, null, 2);
    $(g + 'Status').textContent = 'Formatted as readable 2-space JSON.';
  });
  on(g + 'Download', () => save(g + '-editor-' + stamp() + '.json', $(g + 'Editor').value, 'application/json'));
}

function loaded(g) {
  const st = groups[g];
  return st.files.filter((f) => f.active).map((f) => {
    try { return { ...parseInput(f.text), _inputName: f.name }; } catch (e) { throw Error(f.name + ': ' + e.message); }
  });
}
function programModules() {
  const ms = loaded('prog');
  if (!groups.prog.selected && $('progEditor').value.trim()) ms.push(parseInput($('progEditor').value));
  return ms;
}
function varsFrom(ms) {
  const vars = {};
  for (const m of ms) {
    for (const [k, v] of Object.entries(m.variables || {})) {
      if (Object.hasOwn(vars, k) && vars[k] !== v) throw Error('Conflicting variable ' + k + ' in selected files. Edit or deselect one.');
      vars[k] = v;
    }
  }
  return vars;
}

on('applySettings', () => {
  const ms = programModules();
  const merged = {};
  for (const m of ms) {
    for (const [k, v] of Object.entries(m.settings || {})) {
      if (!keys.includes(k)) throw Error('Unknown setting ' + k + '; not applied.');
      if (k in merged && merged[k] !== v) throw Error('Conflicting setting ' + k + '; choose or edit files.');
      merged[k] = v;
    }
  }
  changeSettings(merged);
  const ts = ms.flatMap((m) => m.termTemplates || []);
  if (ts.length) $('templates').value = ts.join('\n');
  $('progStatus').textContent = 'Applied visible settings: ' + JSON.stringify(merged);
});

function requestList(ms) {
  const globalVars = varsFrom(programModules());
  return ms.flatMap((m) => plan(m, globalVars, cap).map((x) => ({ ...x, label: x.label || m.name || m._inputName || '' })));
}
function editorRequests(id) {
  return requestList([parseInput($(id).value)]);
}
function termsRequests() {
  const templates = $('templates').value.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  const terms = $('terms').value.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  if (!templates.length || !terms.length) throw Error('Enter terms and explicit request templates.');
  const baseVars = varsFrom(programModules());
  return terms.flatMap((term) => templates.map((path) => ({ path, variables: { ...baseVars, term }, label: 'Term: ' + term })));
}

on('previewTerms', () => {
  $('fetchEditor').value = termsRequests().map((x) => expand(x.path, { patient: session?.patient, ...x.variables })).join('\n');
  $('searchStatus').textContent = 'Preview copied to Fetch; no requests sent.';
});
on('clearTerms', () => ($('terms').value = ''));
on('clearTemplates', () => ($('templates').value = ''));
on('clearFetch', () => ($('fetchEditor').value = ''));
on('fetchExpand', () => $('fetchEditor').classList.toggle('expand'));

for (const [upload, target] of [['termUpload', 'terms'], ['templateUpload', 'templates']]) {
  $(upload).onchange = async (e) => {
    for (const f of e.target.files) {
      const t = await f.text();
      let v = t;
      try {
        const j = JSON.parse(t);
        const list = Array.isArray(j) ? j : j[target];
        if (Array.isArray(list) && list.every((x) => typeof x === 'string')) v = list.join('\n');
      } catch {}
      $(target).value = [$(target).value, v].filter(Boolean).join('\n');
    }
    e.target.value = '';
  };
}

function b64url(b) {
  return base64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
async function discovery(c) {
  let a = c.authorize, t = c.token;
  if (a && t) return { a, t };
  let error = '';
  try {
    const r = await fetch(c.base.replace(/\/$/, '') + '/.well-known/smart-configuration', { cache: 'no-store', signal: controller.signal });
    const j = await r.json();
    if (!r.ok) throw Error('HTTP ' + r.status);
    a = a || j.authorization_endpoint;
    t = t || j.token_endpoint;
  } catch (e) { error = e.message; }
  if (!a || !t) {
    const r = await fetch(c.base.replace(/\/$/, '') + '/metadata', { headers: { Accept: 'application/fhir+json' }, cache: 'no-store', signal: controller.signal });
    if (!r.ok) throw Error('Discovery ' + error + '; metadata HTTP ' + r.status);
    cap = await r.json();
    for (const rest of cap.rest || []) {
      for (const ext of rest.security?.extension || []) {
        if ((ext.url || '').endsWith('oauth-uris')) {
          for (const v of ext.extension || []) {
            if (v.url === 'authorize') a = a || v.valueUri;
            if (v.url === 'token') t = t || v.valueUri;
          }
        }
      }
    }
  }
  if (!a || !t) throw Error('No OAuth endpoints returned. Enter endpoints manually.');
  return { a, t };
}

on('connect', async () => {
  if (busy) return;
  const c = cfg();
  if (!c.client || !c.base || !c.redirect) throw Error('Enter Client ID, FHIR base and redirect URI.');
  if (rows.length || Object.values(groups).some((g) => g.files.length) || ['progEditor', 'searchEditor', 'terms', 'templates', 'fetchEditor'].some((id) => $(id).value.trim())) {
    if (!confirm('Login reloads this page. Download your archive and unsaved inputs first. Continue?')) return;
  }
  busy = true;
  controller = new AbortController();
  disable();
  try {
    status(c.authorize && c.token ? 'Using entered SMART endpoints…' : 'Discovering SMART endpoints…');
    const { a, t } = await discovery(c);
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    sessionStorage.setItem(txKey, JSON.stringify({ c, t, verifier, state }));
    localStorage.setItem(profileKey, JSON.stringify(c));
    const u = new URL(a);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: c.client, redirect_uri: c.redirect, scope: c.scope, state, aud: c.base, code_challenge: challenge, code_challenge_method: 'S256' })) {
      u.searchParams.set(k, v);
    }
    status('Opening Cooper authorization…');
    location.assign(u.href);
  } finally {
    busy = false;
    controller = null;
    disable();
  }
});

async function finishLogin() {
  const p = new URLSearchParams(location.search);
  if (!p.has('code') && !p.has('error')) return;
  const raw = sessionStorage.getItem(txKey);
  sessionStorage.removeItem(txKey);
  history.replaceState(null, '', location.pathname);
  if (!raw) throw Error('No matching OAuth transaction. Connect again.');
  const tx = JSON.parse(raw);
  setCfg(tx.c);
  if (p.get('state') !== tx.state) throw Error('OAuth state mismatch.');
  if (p.has('error')) throw Error(p.get('error_description') || p.get('error'));
  busy = true;
  controller = new AbortController();
  disable();
  try {
    const r = await fetch(tx.t, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: p.get('code'), redirect_uri: tx.c.redirect, client_id: tx.c.client, code_verifier: tx.verifier }),
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
    });
    if (!r.ok) {
      let message = '';
      try { const j = await r.json(); message = [j.error, j.error_description].filter(Boolean).join(' · '); } catch {}
      throw Error('OAuth token exchange HTTP ' + r.status + ' · ' + message + '; verify registration.');
    }
    const j = await r.json();
    if (!j.access_token) throw Error('No access token returned.');
    session = { access: j.access_token, patient: j.patient, scope: j.scope, base: tx.c.base, expires: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : null };
    event('authenticated', { base: session.base, requestedScope: tx.c.scope, grantedScope: session.scope, patient: session.patient });
    connection();
    status('Connected. No clinical requests automatically sent.');
  } finally {
    busy = false;
    controller = null;
    disable();
  }
}

on('stop', () => { controller?.abort(); status('Pause requested. In-flight partial bytes and all queued requests are preserved; use Resume unfinished to continue.'); });
on('disconnect', () => { controller?.abort(); session = null; sessionStorage.removeItem(txKey); connection(); status('Disconnected. Responses retained.'); });

let responseGroup = 'all';

function rawView(r) {
  if (r.rawBase64 == null) return JSON.stringify(cleanRow(r), null, 2);
  const mime = r.headers?.['content-type'] || '';
  if (/^(image\/|application\/pdf|application\/octet-stream)/i.test(mime)) return '[binary ' + mime + ', ' + (r.byteLength ?? 0).toLocaleString() + ' bytes; use Download original selected body or the Files section]';
  const txt = textOf(r);
  if ($('prettyJson')?.checked) {
    try { return JSON.stringify(JSON.parse(txt), null, 2); } catch {}
  }
  return txt;
}

function liveBlock(r) {
  let body = r.rawBase64 != null ? rawView(r) : '';
  if (body.length > 200000) body = body.slice(0, 200000) + '\n[... display preview truncated; the full response is saved]';
  return '\n--- ' + (r.stage || '') + ' · ' + nj(r.receivedAt || r.finishedAt) + ' · ' + r.state + ' ' + (r.status ?? '') + ' ---\n' + (r.url || r.proposed || '') + (r.error ? '\nNOTE: ' + r.error : '') + '\n' + body + '\n';
}

function paintLive() {
  if ($('pauseLive').checked) return;
  const box = $('live');
  let added = '';
  for (const r of rows) {
    if (!(r._live || (r.finishedAt && !r._seen))) continue;
    added += r._live || liveBlock(r);
    r._live = null;
    r._seen = true;
  }
  if (added) {
    box.value = box.value.length > 1500000 ? box.value.slice(-1000000) + added : box.value + added;
    if ($('autoScroll').checked) box.scrollTop = box.scrollHeight;
  }
  $('liveNote').textContent = rows.filter((r) => r.finishedAt).length + ' finished rows · the live window keeps only the most recent ~1 MB preview; every full response is saved.';
}

on('clearLive', () => { for (const r of rows) { r._live = null; if (r.finishedAt) r._seen = true; } $('live').value = ''; });
on('restoreLive', () => { for (const r of rows) delete r._seen; $('live').value = ''; paintLive(); });
on('expandLive', () => $('live').classList.toggle('expand'));
$('pauseLive').onchange = paintLive;

function update(row, phase, info) {
  const added = { refs: [], files: [], occ: [] };
  if (phase === 'queued') manifest.generated = (manifest.generated || 0) + 1;
  if (info) {
    const touched = new Set();
    const mem = !persistOn();
    for (const r of info.refs) {
      const key = (r.kind || '') + '|' + (r.url || r.value || '');
      let en = refIndex.get(key);
      if (!en) {
        en = { k: key, kind: r.kind, value: r.value, url: r.url, mime: r.mime, error: r.error, source: r.source, path: r.path, n: 0 };
        if (mem) en.occ = [];
        refIndex.set(key, en);
        refs.push(en);
      }
      en.n++;
      if (mem) en.occ.push([row.id, r.path]);
      added.occ.push({ k: key, s: row.id, p: r.path });
      touched.add(en);
    }
    added.refs = [...touched];
    for (const f of info.files) {
      const byteLen = f._bytes ?? bytesOf(f.data).length;
      const k = (f.source || '') + '|' + (f.path || '') + '|' + (f.mime || '') + '|' + byteLen + '|' + (f.data || '').slice(0, 64);
      if (!seenFileKeys.has(k)) { seenFileKeys.add(k); const o = { ...f, _bytes: byteLen, id: uuid(), k }; files.push(o); added.files.push(o); }
    }
    if (/\/metadata(?:[?#]|$)/.test(row.url || '')) {
      const j = fhirOf(row);
      if (j?.resourceType === 'CapabilityStatement') cap = j;
    }
  }
  if (phase === 'saved') row._live = liveBlock(row);
  if (phase === 'sent') status('Receiving · attempt ' + row.attemptCount + ' · ' + row.url);
  if (phase === 'waiting') status('Recovery queue: ' + info.pending + ' request(s) waiting. Next retry in ' + Math.ceil(info.left / 1000) + ' s. Use Pause and preserve to stop.');
  if (phase === 'finished' && RETRY_STATES.has(row.state)) {
    status(row.state + ' · ' + (row.error || 'HTTP ' + row.status) + ' · moved to recovery queue (nothing discarded). Use "Retry stalled" to complete it.');
  }
  schedule();
  return added;
}

async function verify() {
  const unfinished = rows.filter((r) => UNFINISHED.has(r.state));
  const noState = rows.filter((r) => !r.state);
  let notPersisted = [], bodiesMissing = [];
  const db = await activeDb();
  if (db) {
    const rk = new Set((await dbRead('rows', 'keys')) || []);
    const bk = new Set((await dbRead('bodies', 'keys')) || []);
    notPersisted = rows.filter((r) => !rk.has(r.id));
    bodiesMissing = rows.filter((r) => r.bodyStored && !bk.has(r.id));
  }
  const noBody = rows.filter((r) => r.byteLength > 0 && r.rawBase64 == null && !r.bodyStored);
  const ok = !unfinished.length && !noState.length && !notPersisted.length && !bodiesMissing.length && !noBody.length;
  const counts = {};
  for (const r of rows) counts[r.state || 'NO_STATE'] = (counts[r.state || 'NO_STATE'] || 0) + 1;
  const summary = (ok ? 'VERIFIED: ' : 'ATTENTION: ') + rows.length + ' requests recorded (' + (manifest.generated ?? rows.length) + ' generated this archive). Unfinished ' + unfinished.length +
    ' · no outcome ' + noState.length + ' · not in storage ' + notPersisted.length + ' · body missing ' + (bodiesMissing.length + noBody.length) + '. ' +
    Object.entries(counts).map(([k, v]) => k + ' ' + v).join(', ') + (db ? '' : ' (IndexedDB off: nothing is persisted)');
  return { ok, unfinished, noState, notPersisted, bodiesMissing, noBody, summary };
}

async function execute(requests, stage, { remember = false, publicOnly = false, resume = [], noFetch = false, autoRetry = false } = {}) {
  if (busy) throw Error('Stop the current run first.');
  if (!publicOnly && !noFetch) {
    if (session?.expires && Date.now() >= session.expires) {
      connection();
      throw Error('Session token has expired. Connect again, then Resume.');
    }
    if (!session) throw Error('Connect first.');
  }
  if (!requests.length && !resume.length) {
    status(stage + ': nothing to do.');
    event('empty stage', { stage });
    return;
  }
  if (remember) original = requests.map((x) => deepCloneReq(x));
  const c = cfg();
  busy = true;
  controller = new AbortController();
  disable();
  const persistent = !!(await activeDb());
  if (!persistent && $('useIndexedDb').checked) event('storage unavailable', { note: 'IndexedDB could not be opened; results held in memory only' });
  event('stage started', {
    stage, settings: c, count: requests.length, resumed: resume.length,
    requestedScope: c.scope, grantedScope: session?.scope,
    inputs: {
      programming: groups.prog.files.filter((f) => f.active).map((f) => ({ name: f.name, text: f.text })),
      search: groups.search.files.filter((f) => f.active).map((f) => ({ name: f.name, text: f.text })),
      programEditor: $('progEditor').value, searchEditor: $('searchEditor').value,
      terms: $('terms').value, templates: $('templates').value, fetchEditor: $('fetchEditor').value,
    },
  });
  const start = rows.length;
  try {
    if (!persistent && $('useIndexedDb').checked) status('WARNING: browser storage (IndexedDB) could not be opened. Results are held in memory only.');
    await store.saveManifest().catch((e) => status('WARNING: could not save manifest: ' + (e.message || e)));
    const doRun = () => run({
      requests: requests.map((x) => ({ ...x, stage })), resume, settings: c, session, rows,
      signal: controller.signal, onUpdate: update, store, evict: persistent, loadBody, noFetch, autoRetry,
      timeouts: TIMEOUTS,
    });
    if (typeof navigator !== 'undefined' && navigator.locks) {
      const got = await navigator.locks.request('hcooper-run', { ifAvailable: true }, async (lock) => { if (!lock) return false; await doRun(); return true; });
      if (!got) throw Error('Another HCooper tab or window is already running a retrieval. Pause or close it first.');
    } else await doRun();
    const v = await verify();
    status(stage + ' ended · ' + (rows.length - start) + ' new rows. ' + v.summary + (v.unfinished.length ? ' → use Retry stalled / Resume unfinished.' : ''));
    if (v.unfinished.length) responseGroup = 'unfinished';
  } catch (e) {
    if (e && e.fromStore) status('STORAGE ERROR: ' + (e.message || e) + '. Nothing was discarded; unfinished requests stay queued in memory and storage. Free browser storage or download the archive, then Resume.');
    else throw e;
  } finally {
    event('stage ended', { stage, count: rows.length - start });
    store.saveManifest().catch(() => {});
    busy = false;
    controller = null;
    disable();
    render();
    renderRefs();
    renderFiles();
  }
}

on('metadata', () => execute([{ path: 'metadata' }], 'Metadata', { publicOnly: true }));
on('runEditor', () => execute(editorRequests('searchEditor'), 'Regular', { remember: true }));
on('runAll', () => {
  for (const g of ['prog', 'search']) {
    const st = groups[g];
    const f = st.files.find((x) => x.id === st.selected);
    if (f && f.active && f.text !== $(g + 'Editor').value) throw Error('Unsaved edits in ' + f.name + '. Save/replace or run the editor explicitly.');
  }
  const ms = [...programModules(), ...loaded('search')];
  if (!groups.search.selected && $('searchEditor').value.trim()) ms.push(parseInput($('searchEditor').value));
  return execute(requestList(ms), 'Regular', { remember: true });
});
on('runTerms', () => execute(termsRequests(), 'Terms', { remember: true }));
on('fetchRun', () => execute(editorRequests('fetchEditor'), 'Fetch'));
on('fresh', () => execute(original, 'Fresh repeat'));

function refQueue(mode) {
  const repeat = $('repeatLinks').checked;
  const prior = new Set(repeat ? [] : rows.filter((r) => r.sentAt).map((r) => r.url));
  const selectedRefs = refs.filter((r) => r.url && /^https?:/i.test(r.url));
  const matches = selectedRefs.filter((r) => {
    const pic = standaloneImage(r.url, r.mime);
    if (mode === 'Pictures') return pic;
    if (mode === 'Attachments') return (r.kind === 'attachment' || /\/Binary\//i.test(r.url)) && !pic;
    if (mode === 'Next page') return r.kind === 'next';
    if (mode === 'Follow links') return ['reference', 'fullUrl', 'attachment', 'markup link'].includes(r.kind) && !pic;
    return true;
  });
  const map = new Map();
  for (const r of matches) {
    if (prior.has(r.url)) continue;
    if (!map.has(r.url)) {
      map.set(r.url, { path: r.url, source: r.source, sourcePath: r.path, label: r.kind, accept: r.mime || (mode === 'Pictures' ? 'image/*,*/*;q=0.8' : cfg().accept) });
    }
  }
  $('refStatus').textContent = mode + ': ' + matches.length + ' unique destinations, ' + map.size + ' distinct URLs queued. ' + (repeat ? 'Previously attempted URLs included.' : 'Previously attempted URLs excluded from this queue only.');
  return [...map.values()];
}

on('follow', () => execute(refQueue('Follow links'), 'Follow links'));
on('attachments', () => execute(refQueue('Attachments'), 'Attachments'));
on('pictures', () => execute(refQueue('Pictures'), 'Pictures'));
on('next', () => execute(refQueue('Next page'), 'Next page'));
on('allUrls', () => {
  $('fetchEditor').value = [...new Set(refs.filter((r) => /^https?:/i.test(r.url || '')).map((r) => r.url))].join('\n');
  $('refStatus').textContent = 'All distinct returned HTTP URLs copied to Fetch, including namespace/definition URLs.';
});
on('retry', () => execute(rows.filter((r) => r.error || r.inspectionError || r.status >= 400).map((r) => ({ path: r.url || r.proposed, source: r.id, accept: r.accept, label: 'Retry exact request' })), 'Retry'));

async function saveStream(name, type, gen) {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: name });
      const w = await h.createWritable();
      for await (const piece of gen()) await w.write(piece);
      await w.close();
      return { how: 'streamed straight to disk' };
    } catch (e) {
      if (e && e.name === 'AbortError') throw Error('Save cancelled');
    }
  }
  const parts = [];
  for await (const p of gen()) parts.push(p);
  const blob = new Blob(parts, { type });
  save(name, blob);
  return { how: 'downloaded', blob };
}

const binaryMime = (m) => /^(image\/|application\/pdf|application\/octet-stream)/i.test(m || '');
async function* readableGen() {
  const indent = $('prettyJson')?.checked ? 2 : 0;
  const counts = { total: rows.length, sent: rows.filter((r) => r.sentAt).length, received: rows.filter((r) => r.receivedAt).length, saved: rows.filter((r) => r.savedAt).length, unfinished: rows.filter((r) => UNFINISHED.has(r.state)).length, uniqueReferenceDestinations: refs.length, files: files.length };
  yield '{"manifest":' + JSON.stringify({ ...manifest, exportedAt: now(), settings: cfg() }, null, indent) + ',"counts":' + JSON.stringify(counts, null, indent) + ',"entries":[';
  let first = true;
  for (const r of rows) {
    const full = await withBody(r);
    const copy = cleanRow(full);
    if (full.rawBase64 != null) {
      copy.rawBase64 = full.rawBase64;
      if (!binaryMime(full.headers?.['content-type'])) {
        const parsed = fhirOf(full);
        if (parsed) copy.decodedBody = parsed; else copy.decodedText = textOf(full);
      }
    }
    if (!r.complete && r.partialBytes) copy.partialAttempts = await partialAttempts(r.id);
    yield (first ? '' : ',') + JSON.stringify(copy, null, indent);
    first = false;
  }
  yield ']}';
}

async function downloadReadableJson() {
  const name = 'hcooper_readable_' + stamp() + '_' + manifest.id + '.json';
  const res = await saveStream(name, 'application/json;charset=utf-8', readableGen);
  status('Readable JSON ' + res.how + ': ' + rows.length + ' rows (complete and partial).');
}

function archiveManifest() {
  return {
    ...manifest, exportedAt: now(), settings: cfg(),
    inputs: { programming: groups.prog.files, search: groups.search.files, programEditor: $('progEditor').value, searchEditor: $('searchEditor').value, terms: $('terms').value, templates: $('templates').value, fetchEditor: $('fetchEditor').value },
    counts: { queued: rows.length, sent: rows.filter((r) => r.sentAt).length, received: rows.filter((r) => r.receivedAt).length, saved: rows.filter((r) => r.savedAt).length, unfinished: rows.filter((r) => UNFINISHED.has(r.state)).length },
  };
}
async function* archiveGen() {
  yield JSON.stringify({ kind: 'manifest', format: 'hcooper-jsonl-v1', ...archiveManifest() }) + '\n';
  for (const r of rows) {
    const full = await withBody(r);
    const o = cleanRow(full);
    if (full.rawBase64 != null) o.rawBase64 = full.rawBase64;
    if (!r.complete && r.partialBytes) o.partialAttempts = await partialAttempts(r.id);
    yield JSON.stringify(o) + '\n';
  }
  const occ = await occurrenceMap();
  for (const x of refs) { const { occ: mem, ...rest } = x; yield JSON.stringify({ kind: 'reference-entry', ref: rest, occurrences: mem || occ.get(x.k) || [] }) + '\n'; }
}

async function download() {
  const name = 'hcooper_' + stamp() + '_' + manifest.id + '.jsonl';
  const res = await saveStream(name, 'application/x-ndjson', archiveGen);
  let msg = 'Master JSONL (complete + partial data) ' + res.how + ': ' + rows.length + ' rows.';
  if (res.blob && res.blob.size < 268435456) {
    try {
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await res.blob.arrayBuffer())), (v) => v.toString(16).padStart(2, '0')).join('');
      save(name + '.sha256', hash + '  ' + name + '\n', 'text/plain');
      msg += ' SHA-256 saved.';
    } catch (e) { msg += ' Checksum failed: ' + e.message; }
  } else if (res.blob) msg += ' (archive too large to hash in browser)';
  status(msg);
}

on('downloadReadableJson', downloadReadableJson);
on('downloadReadableJson2', downloadReadableJson);
on('download', download);
on('download2', download);
on('downloadErrors', async () => {
  const out = [];
  for (const r of rows.filter((x) => x.error || x.inspectionError || x.status >= 400 || x.issues?.length || UNFINISHED.has(x.state))) {
    const full = await withBody(r);
    out.push({ ...cleanRow(full), decodedBody: fhirOf(full) });
  }
  save('Errors_Warnings_Unfinished_' + stamp() + '.json', JSON.stringify(out, null, 2), 'application/json');
});
async function* refsGen() {
  const occ = await occurrenceMap();
  yield '[';
  let first = true;
  for (const r of refs) {
    const { occ: mem, ...rest } = r;
    yield (first ? '' : ',') + JSON.stringify({ ...rest, occurrences: mem || occ.get(r.k) || [] }) + '\n';
    first = false;
  }
  yield ']';
}
on('downloadRefs', async () => { const res = await saveStream('Returned_References_' + stamp() + '.json', 'application/json', refsGen); status('Reference inventory ' + res.how + ': ' + refs.length + ' unique destinations with every source occurrence [source row id, JSON path].'); });

on('newArchive', async () => {
  if (!confirm('Start a new archive? Download the current one first. This clears the current in-memory and IndexedDB records.')) return;
  rows = [];
  refs = [];
  files = [];
  seenRefKeys.clear();
  refIndex.clear();
  seenFileKeys.clear();
  original = [];
  cap = null;
  selected = null;
  displayStart = fileStart = refStart = 0;
  manifest = { id: uuid(), started: now(), version: VERSION, generated: 0, events: [] };
  await clearDb();
  $('viewer').value = '';
  $('live').value = '';
  $('preview').replaceChildren();
  render();
  renderRefs();
  renderFiles();
});

on('clearInputs', () => {
  for (const g of ['prog', 'search']) {
    groups[g].files = [];
    groups[g].selected = null;
    $(g + 'Editor').value = '';
    renderInputs(g);
  }
  for (const id of ['terms', 'templates', 'fetchEditor', 'filter']) $(id).value = '';
  status('All inputs cleared. Connection and archived responses retained.');
});

function schedule() {
  if (!renderPending) {
    renderPending = true;
    setTimeout(() => {
      renderPending = false;
      render();
      renderRefs();
      renderFiles();
    }, 400);
  }
}

function render() {
  paintLive();
  const cnt = {};
  let sent = 0, received = 0, saved = 0, errs = 0, h200 = 0, h400 = 0, h403 = 0, h404 = 0, w200 = 0, oth = 0, recs = 0, bytes = 0, unf = 0;
  for (const r of rows) {
    cnt[r.state] = (cnt[r.state] || 0) + 1;
    if (UNFINISHED.has(r.state)) unf++;
    if (r.sentAt) sent++;
    if (r.receivedAt) received++;
    if (r.savedAt) saved++;
    if (r.error) errs++;
    const s = r.status;
    if (s === 200) { h200++; if (r.issues?.length) w200++; } else if (s === 400) h400++; else if (s === 403) h403++; else if (s === 404) h404++; else if (s) oth++;
    recs += r.resourceCount || 0;
    bytes += r.byteLength || 0;
  }
  const stats = [
    ['Requests', rows.length], ['Unfinished', unf],
    ['QUEUED', cnt.QUEUED || 0], ['RECEIVING', cnt.RECEIVING || 0], ['PARTIAL', cnt.PARTIAL || 0], ['STALLED', cnt.STALLED || 0],
    ['RETRY_PENDING', cnt.RETRY_PENDING || 0], ['RAW_SAVED', cnt.RAW_SAVED || 0], ['PROCESSING_ERROR', cnt.PROCESSING_ERROR || 0],
    ['429_THROTTLED', cnt['429_THROTTLED'] || 0], ['COMPLETED', cnt.COMPLETED || 0], ['200_EMPTY', cnt['200_EMPTY'] || 0],
    ['400_INVALID', cnt['400_INVALID'] || 0], ['403_DENIED', cnt['403_DENIED'] || 0],
    ['Sent', sent], ['Received', received], ['Saved', saved], ['Errors', errs],
    ['HTTP 200', h200], ['HTTP 400', h400], ['HTTP 403', h403], ['HTTP 404', h404], ['200 warnings', w200], ['Other HTTP', oth],
    ['Record occurrences', recs], ['Unique reference destinations', refs.length], ['Files', files.length],
    ['Pictures', files.filter((f) => standaloneImage('', f.mime)).length], ['Bytes received', bytes.toLocaleString()],
  ];
  for (const id of ['topMetrics', 'searchMetrics']) {
    $(id).textContent = stats.filter(([k, v]) => k !== 'Bytes received' && (v || ['Requests', 'Unfinished', 'COMPLETED'].includes(k))).map(([k, v]) => k + ' ' + v).join(' · ');
  }
  renderResponseGroups();
  const m = $('metrics');
  m.replaceChildren();
  for (const [k, v] of stats) {
    const d = el('div');
    d.className = 'metric';
    d.append(el('span', k), el('strong', String(v)));
    m.append(d);
  }
  const q = $('filter').value.toLowerCase();
  const filtered = rows
    .slice(displayStart)
    .filter((r) => groupMatches(r, responseGroup))
    .filter((r) => !q || [r.url, r.proposed, r.status, r.id, r.error, JSON.stringify(r.issues || [])].join(' ').toLowerCase().includes(q));
  const pageSize = 300;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  if (rowPage >= totalPages) rowPage = totalPages - 1;
  const visible = rowPage < 0 ? filtered.slice(-pageSize) : filtered.slice(rowPage * pageSize, (rowPage + 1) * pageSize);
  const tbody = $('ledger');
  tbody.replaceChildren();
  // All matching rows are preserved with zero count cap inside a scrollable table container.
  for (let idx = 0; idx < visible.length; idx++) {
    const r = visible[idx];
    const rowNum = ((r._index ?? rows.indexOf(r)) >= 0 ? (r._index ?? rows.indexOf(r)) : idx) + 1;
    const tr = el('tr');
    for (const v of [
      String(rowNum) + ' · ' + nj(r.sentAt || r.queuedAt),
      r.stage,
      r.url || r.proposed,
      (r.state || '') + (r.status !== undefined ? ' · ' + r.status + ' / ' + (r.byteLength ?? r.partialBytes ?? 'receiving') : ''),
      (r.resourceCount ?? '') + ' / ' + (r.fileCount ?? ''),
      [r.error || r.inspectionError || r.issues?.map((i) => (i.details?.coding || []).map((c) => c.code + ': ' + c.display).join('; ') + ' ' + (i.diagnostics || '')).join('\n') || '', r.attemptCount > 1 ? 'attempts ' + r.attemptCount : '', r.nextRetryAt > 0 ? 'retry after ' + nj(r.nextRetryAt) : ''].filter(Boolean).join(' · '),
    ]) {
      const td = el('td', String(v ?? ''));
      tr.append(td);
    }
    tr.children[2].className = 'url';
    const td = el('td');
    const b = el('button', 'View');
    b.onclick = async () => { selected = r; $('viewer').value = rawView(await withBody(r)); $('viewer').scrollTop = 0; };
    td.append(b);
    tr.append(td);
    tbody.append(tr);
  }
  const pageLabel = rowPage < 0 ? 'latest page, auto-follows new rows' : ('page ' + (rowPage + 1) + ' of ' + totalPages);
  $('ledgerNote').textContent = 'Showing ' + visible.length + ' of ' + filtered.length + ' matching rows (' + pageLabel + '; all ' + rows.length + ' rows stay stored and exportable; use Previous/Next to page).';
}

$('filter').oninput = () => schedule();
on('clearFilter', () => { $('filter').value = ''; render(); });
on('clearDisplay', () => { displayStart = rows.length; render(); });
on('showAll', () => { displayStart = 0; rowPage = -1; render(); });
on('expandLedger', () => $('ledgerScroll').classList.toggle('expand'));
on('clearViewer', () => { selected = null; $('viewer').value = ''; });
on('expandViewer', () => $('viewer').classList.toggle('expand'));
on('copyViewer', () => navigator.clipboard.writeText($('viewer').value));
on('downloadSelectedJson', async () => {
  if (!selected) throw Error('Select a response first.');
  const full = await withBody(selected);
  const obj = { ...cleanRow(full), rawBase64: full.rawBase64, decodedBody: fhirOf(full) ?? textOf(full) };
  save('response_' + selected.id + '_readable.json', JSON.stringify(obj, null, 2), 'application/json');
});
on('downloadRaw', async () => {
  if (!selected?.savedAt) throw Error('Select a saved response.');
  const full = await withBody(selected);
  save('response_' + selected.id + '.bin', bytesOf(full.rawBase64 || ''), selected.headers?.['content-type'] || 'application/octet-stream');
});

const REF_ROW_HEIGHT = 36;
const REF_OVERSCAN = 12;

function renderRefs() {
  const baseRefs = refs.slice(refStart);
  const refPageSize = 150;
  const refTotalPages = Math.max(1, Math.ceil(baseRefs.length / refPageSize));
  if (refPage >= refTotalPages) refPage = refTotalPages - 1;
  const all = refPage < 0 ? baseRefs : baseRefs.slice(refPage * refPageSize, (refPage + 1) * refPageSize);
  const refPageLabel = refPage < 0 ? 'all pages' : ('page ' + (refPage + 1) + ' of ' + refTotalPages);
  $('refNote').textContent = 'Showing ' + all.length + ' of ' + baseRefs.length + ' active references (' + refPageLabel + '; total ' + refs.length + '; zero cap).';
  if (refTextView) {
    $('refs').classList.add('hidden');
    const box = $('refsTextBox');
    box.classList.remove('hidden');
    box.value = all.map((r) => (r.url || r.value || '') + (r.kind ? ' [' + r.kind + ']' : '')).join('\n');
    return;
  }
  $('refsTextBox').classList.add('hidden');
  const container = $('refs');
  container.classList.remove('hidden');
  const spacer = $('refsSpacer');
  const viewport = $('refsViewport');
  const totalHeight = Math.max(REF_ROW_HEIGHT, all.length * REF_ROW_HEIGHT);
  spacer.style.height = totalHeight + 'px';

  const scrollTop = container.scrollTop;
  const viewHeight = container.clientHeight || 320;
  const startIdx = Math.max(0, Math.floor(scrollTop / REF_ROW_HEIGHT) - REF_OVERSCAN);
  const endIdx = Math.min(all.length, Math.ceil((scrollTop + viewHeight) / REF_ROW_HEIGHT) + REF_OVERSCAN);
  viewport.style.transform = 'translateY(' + (startIdx * REF_ROW_HEIGHT) + 'px)';
  viewport.replaceChildren();

  for (let i = startIdx; i < endIdx; i++) {
    const r = all[i];
    const d = el('div');
    d.className = 'fileRow';
    d.style.height = REF_ROW_HEIGHT + 'px';
    d.append(el('span', '#' + (refStart + i + 1) + ' · ' + r.kind + ' · ×' + (r.n || 1) + ' · ' + r.value));
    if (r.url && /^https?:/i.test(r.url)) {
      const b = el('button', 'Fetch');
      b.onclick = () => execute([{ path: r.url, source: r.source, sourcePath: r.path }], 'Fetch').catch((e) => status(e.message));
      d.append(b);
    }
    viewport.append(d);
  }
}

$('refs').addEventListener('scroll', () => {
  if (!refTextView) renderRefs();
}, { passive: true });

on('clearRefDisplay', () => { refStart = refs.length; $('refs').scrollTop = 0; renderRefs(); });
on('toggleRefView', () => {
  refTextView = !refTextView;
  $('toggleRefView').textContent = refTextView ? 'Switch to Virtual List View' : 'Switch to Text Box URL View';
  renderRefs();
});
on('expandRefs', () => {
  $('refs').classList.toggle('expand');
  $('refsTextBox').classList.toggle('expand');
  renderRefs();
});
on('fetchBoxUrls', () => {
  const urls = $('refsTextBox').value.split(/\r?\n/).map((line) => line.replace(/\s+\[[^\]]+\]$/, '').trim()).filter((u) => /^https?:/i.test(u));
  const unique = [...new Set(urls)];
  return execute(unique.map((u) => ({ path: u, label: 'Text box URL' })), 'Fetch');
});
on('copyBoxUrls', () => navigator.clipboard.writeText($('refsTextBox').value));

function extension(m) {
  const t = m.split(';')[0].toLowerCase();
  return ({
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/tiff': 'tiff', 'image/gif': 'gif',
    'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'application/pdf': 'pdf',
    'text/xml': 'xml', 'application/xml': 'xml', 'text/html': 'html', 'application/xhtml+xml': 'html',
    'application/rtf': 'rtf', 'text/rtf': 'rtf', 'application/json': 'json', 'application/fhir+json': 'json',
    'application/fhir+xml': 'xml', 'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif',
    'image/x-icon': 'ico', 'text/plain': 'txt',
  })[t] || 'bin';
}
function fileName(f) {
  return f.source + '_' + f.id + '.' + extension(f.mime);
}
async function showPreview(f) {
  if (previewURL) URL.revokeObjectURL(previewURL);
  const box = $('preview');
  box.replaceChildren(el('p', fileName(f) + ' · ' + f.mime));
  const bytes = bytesOf(await fileData(f));
  if (/^image\//i.test(f.mime)) {
    previewURL = URL.createObjectURL(new Blob([bytes], { type: f.mime }));
    const img = el('img');
    img.src = previewURL;
    box.append(img);
  } else if (/text|json|xml|html/i.test(f.mime)) {
    let txt = new TextDecoder().decode(bytes);
    if ($('prettyJson')?.checked && /json/i.test(f.mime)) {
      try { txt = JSON.stringify(JSON.parse(txt), null, 2); } catch {}
    }
    const pre = el('pre', txt);
    box.append(pre);
  } else {
    box.append(el('p', 'Original file available through Download.'));
  }
}

function renderFiles() {
  const box = $('files');
  box.replaceChildren();
  const baseFiles = files.slice(fileStart);
  const filePageSize = 200;
  const fileTotalPages = Math.max(1, Math.ceil(baseFiles.length / filePageSize));
  if (filePage >= fileTotalPages) filePage = fileTotalPages - 1;
  const all = filePage < 0 ? baseFiles.slice(-filePageSize) : baseFiles.slice(filePage * filePageSize, (filePage + 1) * filePageSize);
  const filePageLabel = filePage < 0 ? 'latest page' : ('page ' + (filePage + 1) + ' of ' + fileTotalPages);
  box.append(el('p', 'Showing ' + all.length + ' of ' + baseFiles.length + ' files & pictures (' + filePageLabel + '; all ' + files.length + ' stay stored).'));
  for (const f of all) {
    const d = el('div');
    d.className = 'fileRow';
    const exactBytes = f._bytes ?? bytesOf(f.data).length;
    f._bytes = exactBytes;
    d.append(el('span', fileName(f) + ' · ' + f.mime + ' · ' + exactBytes.toLocaleString() + ' bytes'));
    const v = el('button', 'Preview');
    v.onclick = () => showPreview(f);
    const b = el('button', 'Download');
    b.onclick = async () => save(fileName(f), bytesOf(await fileData(f)), f.mime);
    d.append(v, b);
    box.append(d);
  }
}
on('clearFileDisplay', () => { fileStart = files.length; renderFiles(); });
on('showFiles', () => { fileStart = 0; filePage = -1; renderFiles(); });
on('clearPreview', () => { if (previewURL) URL.revokeObjectURL(previewURL); $('preview').replaceChildren(); });

async function fileZip(mode) {
  const snapshot = files.filter((f) => mode === 'all' || (mode === 'pictures') === standaloneImage('', f.mime));
  const index = [];
  const entries = [];
  for (const f of snapshot) {
    const pic = standaloneImage('', f.mime);
    const ext = extension(f.mime);
    const name = (pic ? 'Pictures/' : 'Documents/' + ext.toUpperCase() + '/') + fileName(f);
    const data = bytesOf(await fileData(f));
    entries.push({ name, data });
    index.push({ name, mime: f.mime, bytes: data.length, source: f.source, path: f.path, sourceURL: rows.find((r) => r.id === f.source)?.url });
  }
  entries.push({ name: 'File_index.json', data: JSON.stringify(index, null, 2) });
  save('hcooper_' + mode + '_' + stamp() + '.zip', makeZip(entries));
  status('ZIP exported: ' + snapshot.length + ' files.');
}
on('exportFiles', () => fileZip('all'));
on('exportDocs', () => fileZip('documents'));
on('exportPics', () => fileZip('pictures'));
on('expandPreview', () => $('preview').classList.toggle('expand'));

const responseGroups = [
  ['all', 'All'],
  ['200', 'HTTP 200'],
  ['200warnings', '200 warnings'],
  ['400', 'HTTP 400'],
  ['403', 'HTTP 403'],
  ['404', 'HTTP 404'],
  ['other', 'Other HTTP'],
  ['network', 'Network / unsent'],
  ['unfinished', 'Unfinished'],
];
function groupMatches(r, g) {
  if (g === 'all') return true;
  if (g === '200warnings') return r.status === 200 && !!r.issues?.length;
  if (g === 'other') return !!r.status && ![200, 400, 403, 404].includes(r.status);
  if (g === 'network') return !r.status;
  if (g === 'unfinished') return UNFINISHED.has(r.state);
  return r.status === Number(g);
}
async function responseZip(group) {
  const snapshot = rows.filter((r) => groupMatches(r, group));
  const entries = [];
  const index = [];
  for (let i = 0; i < snapshot.length; i++) {
    const r = snapshot[i];
    const rowIdx = (r._index ?? i) + 1;
    const stem = 'Responses/' + String(rowIdx).padStart(6, '0') + '_' + r.id;
    const mime = r.headers?.['content-type'] || '';
    const name = stem + '.' + extension(mime);
    const full = await withBody(r);
    if (full.rawBase64 != null) {
      entries.push({ name, data: bytesOf(full.rawBase64) });
      const parsed = fhirOf(full);
      if (parsed) {
        entries.push({ name: stem + '_readable.json', data: JSON.stringify(parsed, null, 2) });
      }
    }
    const meta = { body: full.rawBase64 != null ? name : null, ...cleanRow(r) };
    index.push(meta);
  }
  entries.push({ name: 'Response_index.json', data: JSON.stringify(index, null, 2) });
  save('hcooper_responses_' + group + '_' + stamp() + '.zip', makeZip(entries));
  status('Response ZIP exported: ' + snapshot.length + ' request rows, original bodies + readable JSON.');
}
function renderResponseGroups() {
  const box = $('responseGroups');
  box.replaceChildren();
  for (const [key, label] of responseGroups) {
    const d = el('div');
    d.className = 'responseGroup';
    const b = el('button', label + ' (' + rows.filter((r) => groupMatches(r, key)).length + ')');
    if (responseGroup === key) b.className = 'primary';
    b.onclick = () => { responseGroup = key; render(); };
    const z = el('button', 'ZIP');
    z.title = 'Download all ' + label + ' responses (original + readable JSON)';
    z.onclick = () => responseZip(key).catch((e) => status('ZIP error: ' + e.message));
    d.append(b, z);
    box.append(d);
  }
}

async function restoreFromDb() {
  const db = await openDb();
  if (!db || rows.length) return;
  const saved = (await dbRead('rows', 'all')) || [];
  if (!saved.length) return;
  const m = (await dbRead('meta', 'get', 'manifest'))?.value;
  if (m) manifest = m;
  saved.sort((x, y) => String(x.queuedAt).localeCompare(String(y.queuedAt)));
  for (const r of saved) {
    if (r.attemptCount === undefined) {
      r.attemptCount = r.sentAt ? 1 : 0;
      r.attempts = r.attempts || [];
      if (r.rawBase64) {
        await dbWrite([['bodies', 'put', { id: r.id, bytes: bytesOf(r.rawBase64) }]]);
        r.bodyStored = true;
        delete r.rawBase64;
      }
      if (r.status === undefined) r.state = r.sentAt ? 'RETRY_PENDING' : 'QUEUED';
      else if (r.complete === false) r.state = 'PARTIAL';
      else if (r.inspectionError) r.state = 'PROCESSING_ERROR';
      else r.state = r.status >= 500 ? 'RETRY_PENDING' : r.status === 429 ? '429_THROTTLED' : r.status === 400 ? '400_INVALID' : r.status === 403 ? '403_DENIED' : r.status >= 400 ? r.status + '_CLIENT_ERROR' : !r.byteLength ? '200_EMPTY' : 'COMPLETED';
      if (!UNFINISHED.has(r.state)) r.finishedAt = r.finishedAt || now();
      r.req = r.req || { path: r.proposed };
      await dbWrite([['rows', 'put', cleanRow(r)]]);
    }
    if (r.state === 'RECEIVING') r.state = 'PARTIAL';
    r._seen = true;
    r._index = rows.length;
    rows.push(r);
  }
  for (const x of (await dbRead('refs', 'all')) || []) { refIndex.set(x.k, x); refs.push(x); }
  for (const f of (await dbRead('files', 'all')) || []) { seenFileKeys.add(f.k); files.push(f); }
  const unf = rows.filter((r) => UNFINISHED.has(r.state)).length;
  status('Restored ' + rows.length + ' saved requests (' + unf + ' unfinished) from browser storage. ' + (unf ? 'Connect, then press Resume unfinished.' : ''));
  render(); renderRefs(); renderFiles();
}

on('resume', () => execute([], 'Resume', { resume: rows.filter((r) => UNFINISHED.has(r.state)) }));
on('retryStalled', () => {
  const rs = rows.filter((r) => RETRY_STATES.has(r.state) || r.state === '401_UNAUTHORIZED');
  for (const r of rs) if (!(r.state === '429_THROTTLED' && r.nextRetryAt > Date.now())) r.nextRetryAt = 0;
  return execute([], 'Retry stalled', { resume: rs });
});
on('reprocess', () => execute([], 'Reprocess saved', { resume: rows.filter((r) => r.state === 'RAW_SAVED' || r.state === 'PROCESSING_ERROR'), noFetch: true }));
on('verify', async () => {
  const v = await verify();
  status(v.summary);
  if (v.unfinished.length) { responseGroup = 'unfinished'; render(); }
});

connection();
disable();
render();
renderRefs();
renderFiles();
restoreFromDb().catch((e) => status('Restore error: ' + e.message));
finishLogin().catch((e) => status('Login error: ' + e.message));


on('prevRows', () => {
  const q = $('filter').value.toLowerCase();
  const n = rows.slice(displayStart).filter((r) => groupMatches(r, responseGroup)).filter((r) => !q || [r.url, r.proposed, r.status, r.id, r.error, JSON.stringify(r.issues || [])].join(' ').toLowerCase().includes(q)).length;
  rowPage = Math.max(0, (rowPage < 0 ? Math.ceil(n / 300) - 1 : rowPage) - 1);
  render();
});
on('nextRows', () => {
  if (rowPage >= 0) {
    const q = $('filter').value.toLowerCase();
    const n = rows.slice(displayStart).filter((r) => groupMatches(r, responseGroup)).filter((r) => !q || [r.url, r.proposed, r.status, r.id, r.error, JSON.stringify(r.issues || [])].join(' ').toLowerCase().includes(q)).length;
    const last = Math.max(0, Math.ceil(n / 300) - 1);
    rowPage = rowPage + 1 >= last ? -1 : rowPage + 1;
  }
  render();
});
on('showRefs', () => { refStart = 0; refPage = -1; renderRefs(); });
on('prevRefs', () => { refPage = Math.max(0, (refPage < 0 ? Math.ceil((refs.length - refStart) / 150) - 1 : refPage) - 1); renderRefs(); });
on('nextRefs', () => { if (refPage >= 0) refPage = Math.min(Math.max(0, Math.ceil((refs.length - refStart) / 150) - 1), refPage + 1); renderRefs(); });
on('prevFiles', () => { filePage = Math.max(0, (filePage < 0 ? Math.ceil((files.length - fileStart) / 200) - 1 : filePage) - 1); renderFiles(); });
on('nextFiles', () => { if (filePage >= 0) filePage = Math.min(Math.max(0, Math.ceil((files.length - fileStart) / 200) - 1), filePage + 1); renderFiles(); });
