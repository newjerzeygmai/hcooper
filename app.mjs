import { zipGen, makeZip, readZip, zipEntryBlob } from './zip.mjs';
import { VERSION, defaults, now, uuid, expand, parseInput, plan, sha256Hex, extFor } from './core.mjs';
import { runCapture, UNFINISHED, RETRY_STATES, reqIdOf, capIdOf } from './capture.mjs';
import { createRawStore, createAnalysisStore, createKnowledgeStore, RAW_DB, ANALYSIS_DB } from './store.mjs';
import { advisoryReady } from './capture.mjs';
import { peek, peekStream, analyzeCapture, bytesOf, standaloneImage } from './analyzer.mjs';
import { compileAnswers } from './compiler.mjs';

const $ = (id) => document.getElementById(id);
const el = (t, txt) => { const n = document.createElement(t); if (txt != null) n.textContent = txt; return n; };
const status = (t) => ($('status').textContent = t);
const on = (id, fn) => $(id).addEventListener('click', () => Promise.resolve().then(fn).catch((e) => status('Error: ' + (e && e.message || e))));
const keys = Object.keys(defaults);
const profileKey = 'hcooper-visible-connection-v1';
const txKey = 'hcooper-oauth-transaction-v1';
const runsKey = 'hcooper-runs-v1';
const activeKey = 'hcooper-active-run-v1';
const retryKey = 'hcooper-retry-v1';
const retryIds = ['headerSec', 'idleSec', 'backoffSec', 'warnAttempts'];

let session = null;
let busy = false;
let exporting = false;
let knowledge = null;
let advisoryDb = null;
let parkedCount = 0;
let controller = null;
let items = [];
let seqCounter = 0;
let cap = null;
let original = [];
let selected = null;
let rowPage = -1;
let displayStart = 0;
let responseGroup = 'all';
let renderPending = false;
let rawStore = null;
let reader = null;
let anaStore = null;
let manifest = { id: uuid(), started: now(), version: VERSION, events: [] };
let groups = { prog: { files: [], selected: null }, search: { files: [], selected: null } };
const refs = [];
const refIndex = new Map();
const occSeen = new Set();
const fileSeen = new Set();
const analysisFiles = [];
const analyzed = new Map();
const discCache = new Map();
let lastDiscProblems = [];
let findingsPage = 0;

function loadRuns() {
  try { const r = JSON.parse(localStorage.getItem(runsKey) || 'null'); if (Array.isArray(r) && r.length) return r; } catch {}
  return [{ id: 'default', name: 'Run 1', raw: RAW_DB, analysis: ANALYSIS_DB, created: now() }];
}
let runs = loadRuns();
let activeRunId = localStorage.getItem(activeKey) || runs[0].id;
if (!runs.some((r) => r.id === activeRunId)) activeRunId = runs[0].id;
const activeRun = () => runs.find((r) => r.id === activeRunId);
const saveRuns = () => { localStorage.setItem(runsKey, JSON.stringify(runs)); localStorage.setItem(activeKey, activeRunId); };

// configurable timeouts / retries
try { const s = JSON.parse(localStorage.getItem(retryKey) || '{}'); for (const id of retryIds) if (s[id] != null) $(id).value = s[id]; } catch {}
for (const id of retryIds) $(id).addEventListener('change', () => localStorage.setItem(retryKey, JSON.stringify(Object.fromEntries(retryIds.map((i) => [i, $(i).value])))));
function retryCfg() {
  const num = (id, def) => { const v = Number($(id).value); return Number.isFinite(v) && v >= 1 ? v : def; };
  const bo = $('backoffSec').value.split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x >= 0);
  return {
    timeouts: { headerMs: num('headerSec', 120) * 1000, idleMs: num('idleSec', 120) * 1000 },
    backoff: (bo.length ? bo : [5, 10, 30, 60, 120, 300]).map((s) => s * 1000),
    maxWarningAttempts: Math.floor(num('warnAttempts', 4)),
  };
}

const cfg = () => Object.fromEntries(keys.map((k) => [k, (k === 'followNext' || k === 'prettyJson') ? $(k).checked : $(k).value.trim()]));
function setCfg(c) {
  for (const k of keys) {
    if (k === 'followNext' || k === 'prettyJson') $(k).checked = !!c[k];
    else $(k).value = c[k] ?? '';
  }
}
function event(type, detail = {}) {
  manifest.events.push({ type, at: now(), ...detail });
  if (rawStore) rawStore.putMeta('manifest', manifest).catch(() => {});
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
  for (const id of ['resume', 'retryStalled', 'compileJson', 'compileArchive', 'extractFiles', 'verify', 'rehash', 'connect', 'runEditor', 'runAll', 'runTerms', 'fetchRun', 'follow', 'attachments', 'pictures', 'next', 'fresh', 'metadata', 'newArchive', 'switchRun', 'runSelect', 'allowMemory', 'applySettings', 'resetProfile', 'clearConn', 'legacyImport']) {
    if ($(id)) $(id).disabled = busy;
  }
  for (const id of ['exportFolder', 'exportZip']) if ($(id)) $(id).disabled = exporting;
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
  function storeInput(isNew) {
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
  on(g + 'Save', () => storeInput(false));
  on(g + 'SaveNew', () => storeInput(true));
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


function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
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
  if (items.length || Object.values(groups).some((g) => g.files.length) || ['progEditor', 'searchEditor', 'terms', 'templates', 'fetchEditor'].some((id) => $(id).value.trim())) {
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

on('stop', () => { controller?.abort(); status('Pause requested. Any interrupted download is kept as recovery bytes and every queued request stays queued; press Resume unfinished.'); });
on('disconnect', () => { controller?.abort(); session = null; sessionStorage.removeItem(txKey); connection(); status('Disconnected. Responses retained.'); });



const lastCap = (it) => it.caps[it.caps.length - 1];
const isUnfinished = (it) => UNFINISHED.has(it.op.state);
const schedule = () => {
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => { renderPending = false; render(); }, 400);
};
function onChange(item, phase, info) {
  if (phase === 'sent') status('Receiving · request ' + item.req.reqId + ' · attempt ' + item.op.attemptCount + ' · ' + (item.op.lastUrl || item.req.path));
  if (phase === 'waiting') status('Recovery queue: ' + info.pending + ' request(s) waiting. Next automatic retry in ' + Math.ceil(info.left / 1000) + ' s. Use Pause and preserve to stop.');
  if (phase === 'retry') status(item.op.state + ' · request ' + item.req.reqId + ' · ' + (item.op.error || '') + ' · kept in recovery queue (every earlier capture is untouched).');
  if (phase !== 'waiting') { retally(item); dirty.add(item); }
  schedule();
}
// Streams the saved response: any size, JSON or XML. Identifiers are learned in batches while reading; nothing is skipped for being large.
async function peekStreamHook(iter, c, headers, onIdentifiers) {
  if (/\/metadata(?:[?#]|$)/.test(c.url || '') && c.bytes < 32 * 1024 * 1024) {
    try { const b = await reader.getBlob(c.capId); const j = JSON.parse(await b.text()); if (j?.resourceType === 'CapabilityStatement') cap = j; } catch {}
  }
  return peekStream(iter, (headers || {})['content-type'] || '', c.responseURL || c.url, cfg().base, { onIdentifiers });
}
async function peekHook(blob, c, headers) {
  const text = await blob.text();
  if (/\/metadata(?:[?#]|$)/.test(c.url || '')) {
    try { const j = JSON.parse(text); if (j?.resourceType === 'CapabilityStatement') cap = j; } catch {}
  }
  return peek(text, (headers || {})['content-type'] || '', c.responseURL || c.url, cfg().base);
}
const needStore = () => { if (!rawStore) throw Error('Storage is not available. Fix browser storage, or press "Allow memory-only mode" if you accept that nothing will be saved.'); };

async function execute(plans, stage, { remember = false, publicOnly = false, resume = [], autoRetry, followNext } = {}) {
  if (busy) throw Error('Pause the current run first.');
  if (!publicOnly) {
    if (session?.expires && Date.now() >= session.expires) { connection(); throw Error('Session token has expired. Connect again, then Resume.'); }
    if (!session) throw Error('Connect first.');
  }
  needStore();
  if (!plans.length && !resume.length) { status(stage + ': nothing to do.'); return; }
  if (!rawStore.persistent) status('WARNING: memory-only mode is on. Nothing is saved; a reload loses everything.');
  if (remember) original = plans.map((x) => JSON.parse(JSON.stringify(x)));
  const c = cfg();
  if (followNext === false) c.followNext = false;
  const auto = autoRetry ?? ($('autoRetry').checked);
  const rc = retryCfg();
  busy = true;
  controller = new AbortController();
  disable();
  event('stage started', {
    stage, settings: c, retry: rc, questions: plans.length, resumed: resume.length, autoRetry: auto,
    inputs: {
      programming: groups.prog.files.filter((f) => f.active).map((f) => ({ name: f.name, text: f.text })),
      search: groups.search.files.filter((f) => f.active).map((f) => ({ name: f.name, text: f.text })),
      programEditor: $('progEditor').value, searchEditor: $('searchEditor').value, terms: $('terms').value, templates: $('templates').value, fetchEditor: $('fetchEditor').value,
    },
  });
  const start = items.length;
  try {
    const doRun = () => runCapture({
      plans: plans.map((x) => ({ ...x, stage })), resume, items, settings: c, session, signal: controller.signal,
      store: rawStore, hooks: { onChange, peekStream: peekStreamHook, onParked: (n) => { parkedCount = n; }, knowledge, rawDb: activeRun().raw, advisory: $('useAdvisory')?.checked ? advisoryDb : null, autoCorrect: !!$('autoCorrect')?.checked }, timeouts: rc.timeouts, backoff: rc.backoff, maxWarningAttempts: rc.maxWarningAttempts,
      autoRetry: auto, nextSeq: () => ++seqCounter,
    });
    if (typeof navigator !== 'undefined' && navigator.locks) {
      const got = await navigator.locks.request('hcooper-run', { ifAvailable: true }, async (lock) => { if (!lock) return false; await doRun(); return true; });
      if (!got) throw Error('Another HCooper tab or window is already running a retrieval. Pause or close it first.');
    } else await doRun();
    const v = await verify(false);
    const held = items.filter((it) => it.op.holdUntil > Date.now());
    const heldNote = held.length ? ' ' + held.length + ' question(s) are parked until Cooper\'s retry time (earliest ' + nj(Math.min(...held.map((it) => it.op.holdUntil))) + '); this run did not wait for them. Press Resume after that time.' : '';
    status(stage + ' ended · ' + (items.length - start) + ' new questions. ' + v.summary + heldNote + (v.unfinished.length ? ' → press Resume unfinished or Retry stalled.' : ''));
    if (v.unfinished.length) responseGroup = 'unfinished';
  } catch (e) {
    if (e && e.fromStore) status('STORAGE ERROR: ' + (e.message || e) + '. Nothing was discarded. Free browser storage or save the run folder, then Resume.');
    else throw e;
  } finally {
    event('stage ended', { stage, questions: items.length - start });
    busy = false;
    controller = null;
    disable();
    render();
  }
}

async function verify(deep) {
  needStore();
  const unfinished = items.filter(isUnfinished);
  const [rk, ok, ck, bk, ik] = await Promise.all(['requests', 'retry_log', 'capture_log', 'response_bytes', 'integrity'].map((s) => reader.keys(s)));
  const sets = { rk: new Set(rk), ok: new Set(ok), ck: new Set(ck), bk: new Set(bk), ik: new Set(ik) };
  const noRequest = items.filter((it) => !sets.rk.has(it.req.reqId));
  const noOutcome = items.filter((it) => !sets.ok.has(it.req.reqId) || !it.op.state);
  const caps = items.flatMap((it) => it.caps);
  const logMissing = caps.filter((c) => !sets.ck.has(c.capId));
  const bytesMissing = caps.filter((c) => c.complete && !sets.bk.has(c.capId));
  const noIntegrity = caps.filter((c) => c.complete && !sets.ik.has(c.capId));
  const unverified = caps.filter((c) => c.complete && !c.sha256);
  const hashBad = [];
  if (deep) {
    for (const c of caps.filter((x) => x.complete && x.sha256)) {
      try { const hh = await reader.hashCapture(c.capId); if (hh.bytes !== c.bytes || hh.sha256 !== c.sha256) hashBad.push(c); } catch { hashBad.push(c); }
    }
  }
  const problems = noRequest.length + noOutcome.length + logMissing.length + bytesMissing.length + noIntegrity.length + hashBad.length;
  const counts = {};
  for (const it of items) counts[it.op.state] = (counts[it.op.state] || 0) + 1;
  const head = problems ? 'ATTENTION: ' : unfinished.length ? 'INCOMPLETE: ' : unverified.length ? 'UNVERIFIED: ' : 'VERIFIED: ';
  const summary = head + items.length + ' questions · ' + caps.length + ' captures (' + caps.filter((c) => c.complete).length + ' complete) · unfinished ' + unfinished.length +
    ' · missing records ' + (noRequest.length + noOutcome.length + logMissing.length) + ' · missing original bytes ' + bytesMissing.length + ' · missing integrity record ' + noIntegrity.length +
    ' · no SHA-256 (unverified) ' + unverified.length + (deep ? ' · hash mismatches ' + hashBad.length : ' · hashes not re-checked (use Re-hash originals)') + '. ' +
    Object.entries(counts).map(([k, v]) => k + ' ' + v).join(', ') + (rawStore.persistent ? '' : ' (MEMORY ONLY)');
  return { problems, unfinished, unverified, bytesMissing, summary, hashBad };
}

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
on('metadata', () => execute([{ path: 'metadata' }], 'Metadata', { publicOnly: true }));
on('resume', () => execute([], 'Resume', { resume: items.filter(isUnfinished) }));
on('retryStalled', () => {
  const rs = items.filter((it) => RETRY_STATES.has(it.op.state) || it.op.state === '401_UNAUTHORIZED');
  for (const it of rs) if (!(it.op.state === '429_THROTTLED' && it.op.nextRetryAt > Date.now()) && !(it.op.holdUntil > Date.now())) it.op.nextRetryAt = 0;
  return execute([], 'Retry stalled', { resume: rs });
});
on('verify', async () => { const v = await verify(false); status(v.summary); if (v.unfinished.length) { responseGroup = 'unfinished'; render(); } });
on('rehash', async () => { status('Re-hashing every original response…'); const v = await verify(true); status(v.summary); });

// ---------------- discovery: read-only, done by the button itself, includes embedded documents, reports every failure ----------------
async function discover(label) {
  needStore();
  const capsList = items.flatMap((it) => it.caps).filter((c) => c.complete && c.bytes > 0);
  const out = [];
  const problems = [];
  let n = 0;
  for (const c of capsList) {
    let ent = discCache.get(c.capId);
    if (!ent) {
      try {
        const info = await analyzeCapture(reader, c, cfg().base, { refsOnly: true });
        ent = {
          refs: info.refs.map((r) => ({ kind: r.kind, url: r.url, value: r.value, mime: r.mime, path: r.path, source: c.capId })),
          problems: info.issues.filter((i) => i.discovery).map((i) => c.capId + ': ' + i.diagnostics)
            .concat(info.notScanned.map((x) => c.capId + ': embedded ' + x.mime + ' document at ' + x.path + ' (' + x.bytes + ' bytes) was not scanned for links (binary format)')),
        };
      } catch (e) { ent = { refs: [], problems: [c.capId + ': DISCOVERY FAILED: ' + String(e?.message || e)] }; }
      discCache.set(c.capId, ent);
    }
    for (const r of ent.refs) out.push(r);
    problems.push(...ent.problems);
    if (++n % 100 === 0) { $('refStatus').textContent = label + ': reading the saved originals ' + n + ' / ' + capsList.length + '…'; await new Promise((r) => setTimeout(r, 0)); }
  }
  lastDiscProblems = problems;
  return out;
}
const probNote = () => (lastDiscProblems.length ? ' ' + lastDiscProblems.length + ' discovery problem(s) were found (button "Show discovery / extraction problems"); first: ' + lastDiscProblems[0] : ' No discovery problems.');
async function refQueue(mode) {
  const all = await discover(mode);
  const repeat = $('repeatLinks').checked;
  const prior = new Set(items.flatMap((it) => it.caps.map((c) => c.url)));
  const matches = all.filter((r) => r.url && /^https?:/i.test(r.url)).filter((r) => {
    const pic = standaloneImage(r.url, r.mime);
    if (mode === 'Pictures') return pic;
    if (mode === 'Attachments') return (r.kind === 'attachment' || /\/Binary\//i.test(r.url)) && !pic;
    if (mode === 'Next pages') return r.kind === 'next';
    if (mode === 'Follow links') return ['reference', 'fullUrl', 'attachment', 'markup link'].includes(r.kind) && !pic;
    return true;
  });
  const map = new Map();
  let skipped = 0;
  for (const r of matches) {
    if (map.has(r.url)) continue;
    if (prior.has(r.url) && !repeat) { skipped++; continue; }
    map.set(r.url, { path: r.url, source: r.source, sourcePath: r.path, label: r.kind, accept: r.mime || (mode === 'Pictures' ? 'image/*,*/*;q=0.8' : cfg().accept) });
  }
  $('refStatus').textContent = mode + ': ' + new Set(matches.map((r) => r.url)).size + ' unique destinations found in the saved originals (including inside embedded documents); ' + map.size + ' queued; ' +
    skipped + ' NOT queued because they were already requested in this run' + (skipped ? ' (tick "Request links again…" to repeat them)' : '') + '.' + probNote();
  return [...map.values()];
}
on('follow', async () => execute(await refQueue('Follow links'), 'Follow links'));
on('attachments', async () => execute(await refQueue('Attachments'), 'Attachments'));
on('pictures', async () => execute(await refQueue('Pictures'), 'Pictures'));
on('next', async () => execute(await refQueue('Next pages'), 'Next pages'));
on('allUrls', async () => {
  const all = await discover('All URLs');
  $('fetchEditor').value = [...new Set(all.filter((r) => /^https?:/i.test(r.url || '')).map((r) => r.url))].join('\n');
  $('refStatus').textContent = 'All distinct HTTP URLs found in the saved originals (including embedded documents) copied to Fetch.' + probNote();
});
on('showDiscProblems', () => {
  $('findingsMsg').textContent = 'DISCOVERY / EXTRACTION PROBLEMS (' + lastDiscProblems.length + '). Nothing was silently ignored.';
  $('findingsView').value = lastDiscProblems.join('\n') || '(none recorded in the last discovery or extraction)';
});

// ---------------- analysis: manual, derived, read-only access to originals, separate database, separate panel ----------------
const hash53 = (str) => {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
};
const occKey = (s, k, p) => hash53(s + '\u0001' + k + '\u0001' + (p || ''));
let analyzing = false;
async function analyzeAll({ force = false } = {}) {
  needStore();
  if (analyzing) return;
  analyzing = true;
  let done = 0, errors = 0;
  try {
    const todo = items.flatMap((it) => it.caps).filter((c) => c.complete && c.bytes > 0 && (force || !analyzed.has(c.capId)));
    for (const c of todo) {
      const rec = { capId: c.capId, status: c.status, at: now() };
      const ops = [];
      try {
        const info = await analyzeCapture(reader, c, cfg().base);
        const touched = new Set();
        for (const r of info.refs) {
          const key = (r.kind || '') + '|' + (r.url || r.value || '');
          const ok = occKey(c.capId, key, r.path);
          if (occSeen.has(ok)) continue;
          occSeen.add(ok);
          let en = refIndex.get(key);
          if (!en) { en = { k: key, kind: r.kind, value: r.value, url: r.url, mime: r.mime, error: r.error, source: c.capId, path: r.path, n: 0 }; refIndex.set(key, en); refs.push(en); }
          en.n++;
          touched.add(en);
          ops.push(['occ', 'add', { k: key, s: c.capId, p: r.path }]);
        }
        for (const en of touched) ops.push(['refs', 'put', en]);
        for (const f of info.files) {
          const fk = c.capId + '|' + (f.path || '') + '|' + (f.mime || '') + '|' + f.bytes.length;
          if (fileSeen.has(fk)) continue;
          fileSeen.add(fk);
          const id = uuid();
          const blob = new Blob([f.bytes], { type: f.mime || '' });
          const meta = { id, mime: f.mime, path: f.path, source: c.capId, bytes: blob.size, fk };
          analysisFiles.push(meta);
          ops.push(['files', 'put', meta], ['filedata', 'put', { id, blob }]);
        }
        Object.assign(rec, { format: info.format, records: info.records, refs: info.refs.length, files: info.files.length, issues: info.issues, issueCount: info.issues.length, notScanned: info.notScanned });
      } catch (e) { rec.error = String(e?.message || e); errors++; }
      ops.push(['analyzed', 'put', rec]);
      await anaStore.write(ops);
      analyzed.set(c.capId, rec);
      done++;
      if (done % 25 === 0) { status('Analyzer (separate from the originals): ' + done + ' / ' + todo.length); schedule(); }
    }
    status('Analyzer finished: ' + done + ' captures read (all statuses), ' + errors + ' analyzer errors. The originals were only read.');
  } finally { findingsKey = null; analyzing = false; render(); }
}
on('analyzeNow', () => analyzeAll({ force: false }));
on('reanalyze', () => analyzeAll({ force: true }));

function renderFindings() {
  const all = [...analyzed.values()];
  const withIssues = all.filter((a) => a.issueCount > 0).length, errs = all.filter((a) => a.error).length;
  $('findingsSummary').textContent = 'ANALYSIS (derived): ' + all.length + ' captures analyzed · ' + withIssues + ' with server issues · ' + errs + ' analyzer errors · ' + refs.length + ' unique reference destinations · ' + analysisFiles.length + ' embedded files.';
  const f = $('findingsFilter').value;
  const list = all.filter((a) => f === 'all' || (f === 'issues' && a.issueCount > 0) || (f === 'errors' && a.error)).sort((x, y) => x.capId.localeCompare(y.capId));
  const size = 100, pages = Math.max(1, Math.ceil(list.length / size));
  if (findingsPage >= pages) findingsPage = pages - 1;
  if (findingsPage < 0) findingsPage = 0;
  const tb = $('findings');
  tb.replaceChildren();
  for (const a of list.slice(findingsPage * size, (findingsPage + 1) * size)) {
    const tr = el('tr');
    for (const v of [a.capId + (a.status ? ' · HTTP ' + a.status : ''), a.records ?? '', a.refs ?? '', a.files ?? '', a.issueCount ?? '', a.error || '']) tr.append(el('td', String(v)));
    const td = el('td');
    const b = el('button', 'Details');
    b.onclick = () => { $('findingsMsg').textContent = 'ANALYSIS FINDINGS for ' + a.capId + ' (derived; the original response is unchanged)'; $('findingsView').value = JSON.stringify(a, null, 2); };
    td.append(b);
    tr.append(td);
    tb.append(tr);
  }
  $('findingsNote').textContent = 'Page ' + (findingsPage + 1) + ' of ' + pages + ' · ' + list.length + ' matching.';
}
$('findingsFilter').onchange = () => { findingsPage = 0; renderFindings(); };
on('findingsPrev', () => { findingsPage = Math.max(0, findingsPage - 1); renderFindings(); });
on('findingsNext', () => { findingsPage++; renderFindings(); });
on('showRefs', () => {
  const max = 5000;
  $('findingsMsg').textContent = 'REFERENCE DESTINATIONS found by the analyzer (derived) — ' + refs.length + ' unique' + (refs.length > max ? ', showing the first ' + max + '; Save analysis exports all with every occurrence' : '') + '.';
  $('findingsView').value = refs.slice(0, max).map((r) => '×' + (r.n || 1) + '  [' + r.kind + ']  ' + (r.url || r.value)).join('\n');
});

// ---------------- display ----------------
const respGroups = [['all', 'All'], ['unfinished', 'Unfinished'], ['captured', 'Captured'], ['200', 'HTTP 200'], ['400', 'HTTP 400'], ['403', 'HTTP 403'], ['404', 'HTTP 404'], ['other', 'Other HTTP'], ['none', 'No response yet']];
function matchGroup(it, g) {
  const c = lastCap(it), s = c?.status;
  if (g === 'all') return true;
  if (g === 'unfinished') return isUnfinished(it);
  if (g === 'captured') return it.op.state === 'CAPTURED';
  if (g === 'none') return !c;
  if (g === 'other') return !!s && ![200, 400, 403, 404].includes(s);
  return s === Number(g);
}
function filtered() {
  const q = $('filter').value.toLowerCase();
  return items.slice(displayStart).filter((it) => matchGroup(it, responseGroup)).filter((it) => {
    if (!q) return true;
    const c = lastCap(it);
    return [it.req.reqId, it.req.path, c?.url, c?.status, it.op.state, it.op.error].join(' ').toLowerCase().includes(q);
  });
}
// ---- incremental display state: counters adjust per changed question; rows are rebuilt only when their question changed ----
const GROUP_KEYS = respGroups.map(([k]) => k);
const tally = { n: -1, cnt: {}, caps: 0, complete: 0, bytes: 0, unf: 0, s200: 0, s400: 0, s403: 0, s404: 0, oth: 0, groups: Object.fromEntries(GROUP_KEYS.map((k) => [k, 0])) };
const tallyOf = new WeakMap();
const dirty = new Set();
const rowMap = new Map();
let findingsKey = null;
function contrib(it) {
  const o = { state: it.op.state, unf: isUnfinished(it) ? 1 : 0, caps: it.caps.length, complete: 0, bytes: 0, s200: 0, s400: 0, s403: 0, s404: 0, oth: 0, groups: GROUP_KEYS.filter((k) => matchGroup(it, k)) };
  for (const c of it.caps) {
    if (c.complete) { o.complete++; o.bytes += c.bytes; }
    const s = c.status;
    if (s === 200) o.s200++; else if (s === 400) o.s400++; else if (s === 403) o.s403++; else if (s === 404) o.s404++; else if (s) o.oth++;
  }
  return o;
}
function applyContrib(o, sign) {
  tally.cnt[o.state] = (tally.cnt[o.state] || 0) + sign;
  for (const k of ['unf', 'caps', 'complete', 'bytes', 's200', 's400', 's403', 's404', 'oth']) tally[k] += sign * o[k];
  for (const g of o.groups) tally.groups[g] += sign;
}
function retally(it) {
  const old = tallyOf.get(it);
  if (old) applyContrib(old, -1);
  const o = contrib(it);
  tallyOf.set(it, o);
  applyContrib(o, 1);
}
function rebuildTally() {
  tally.cnt = {}; for (const k of ['caps', 'complete', 'bytes', 'unf', 's200', 's400', 's403', 's404', 'oth']) tally[k] = 0;
  for (const g of GROUP_KEYS) tally.groups[g] = 0;
  for (const it of items) { tallyOf.delete(it); retally(it); }
  tally.n = items.length;
  rowMap.clear();
}
function buildRow(it) {
  const c = lastCap(it);
  const tr = el('tr');
  const adv = (it.op.advice || [])[0];
  const msg = [it.op.error || '', it.op.outcome && it.op.outcome !== '200' ? it.op.outcome : '', it.op.holdUntil > Date.now() ? 'PARKED: eligible ' + nj(it.op.holdUntil) : it.op.nextRetryAt > 0 ? 'retry after ' + nj(it.op.nextRetryAt) : '', adv ? 'ADVICE (' + (adv.ruleId || adv.kind) + (adv.reportOnly ? ', report only' : '') + '): ' + String(adv.suggestion || '').slice(0, 140) : ''].filter(Boolean).join(' · ');
  for (const v of [it.req.reqId + ' · ' + nj(it.req.queuedAt), it.op.state, it.req.path,
    c ? c.capId + ' · HTTP ' + c.status + ' · ' + c.bytes.toLocaleString() + ' bytes' + (c.complete ? '' : ' · INTERRUPTED') : '(none)', String(it.op.attemptCount), msg]) tr.append(el('td', String(v ?? '')));
  tr.children[2].className = 'url';
  const td = el('td');
  const b = el('button', 'View');
  b.onclick = () => selectItem(it);
  td.append(b);
  tr.append(td);
  return tr;
}
const metricEls = new Map();
const groupBtns = new Map();
function render() {
  if (tally.n !== items.length) rebuildTally();
  const cnt = tally.cnt;
  const stats = [['Questions', items.length], ['Unfinished', tally.unf], ['QUEUED', cnt.QUEUED || 0], ['RECEIVING', cnt.RECEIVING || 0], ['PARTIAL', cnt.PARTIAL || 0], ['STALLED', cnt.STALLED || 0],
    ['RETRY_PENDING', cnt.RETRY_PENDING || 0], ['429_THROTTLED', cnt['429_THROTTLED'] || 0], ['401_UNAUTHORIZED', cnt['401_UNAUTHORIZED'] || 0],
    ['CAPTURED', cnt.CAPTURED || 0], ['UNRESOLVED_CORRECTION', cnt.UNRESOLVED_CORRECTION || 0], ['INVALID_REQUEST', cnt.INVALID_REQUEST || 0], ['Responses received (all attempts)', tally.caps], ['Complete responses', tally.complete], ['HTTP 200 responses', tally.s200], ['HTTP 400 responses', tally.s400], ['HTTP 403 responses', tally.s403], ['HTTP 404 responses', tally.s404], ['Other HTTP responses', tally.oth],
    ['Original bytes', tally.bytes.toLocaleString()]];
  for (const id of ['topMetrics', 'searchMetrics']) $(id).textContent = stats.filter(([k, v]) => v || ['Questions', 'Unfinished', 'CAPTURED'].includes(k)).slice(0, 14).map(([k, v]) => k + ' ' + v).join(' · ');
  const m = $('metrics');
  for (const [k, v] of stats) {
    let s = metricEls.get(k);
    if (!s || !s.isConnected) { const d = el('div'); d.className = 'metric'; s = el('strong'); d.append(el('span', k), s); m.append(d); metricEls.set(k, s); }
    const t = String(v);
    if (s.textContent !== t) s.textContent = t;
  }
  const box = $('responseGroups');
  for (const [key, label] of respGroups) {
    let b = groupBtns.get(key);
    if (!b || !b.isConnected) { b = el('button'); b.onclick = () => { responseGroup = key; rowPage = -1; render(); }; box.append(b); groupBtns.set(key, b); }
    const t = label + ' (' + tally.groups[key] + ')';
    if (b.textContent !== t) b.textContent = t;
    b.className = responseGroup === key ? 'primary' : '';
  }
  const pageSize = 300;
  const q = $('filter').value;
  let visible, listLen;
  if (!q && responseGroup === 'all') {
    listLen = Math.max(0, items.length - displayStart);
    const tp = Math.max(1, Math.ceil(listLen / pageSize));
    if (rowPage >= tp) rowPage = tp - 1;
    visible = rowPage < 0 ? items.slice(Math.max(displayStart, items.length - pageSize)) : items.slice(displayStart + rowPage * pageSize, displayStart + (rowPage + 1) * pageSize);
  } else {
    const list = filtered();
    listLen = list.length;
    const tp = Math.max(1, Math.ceil(list.length / pageSize));
    if (rowPage >= tp) rowPage = tp - 1;
    visible = rowPage < 0 ? list.slice(-pageSize) : list.slice(rowPage * pageSize, (rowPage + 1) * pageSize);
  }
  const totalPages = Math.max(1, Math.ceil(listLen / pageSize));
  const tbody = $('ledger');
  const next = new Map(), trs = [];
  for (const it of visible) {
    let tr = dirty.has(it) ? null : rowMap.get(it);
    if (!tr) tr = buildRow(it);
    next.set(it, tr); trs.push(tr);
  }
  rowMap.clear(); for (const [k, v] of next) rowMap.set(k, v);
  dirty.clear();
  const cur = tbody.children;
  let same = cur.length === trs.length;
  for (let i = 0; same && i < trs.length; i++) if (cur[i] !== trs[i]) same = false;
  if (!same) tbody.replaceChildren(...trs);
  const label = rowPage < 0 ? 'latest page, auto-follows new rows' : 'page ' + (rowPage + 1) + ' of ' + totalPages;
  $('ledgerNote').textContent = 'Showing ' + visible.length + ' of ' + listLen + ' matching questions (' + label + '; all ' + items.length + ' stay stored and exportable; use Previous/Next to page).';
  const fk = analyzed.size + ':' + refs.length + ':' + analysisFiles.length + ':' + $('findingsFilter').value;
  if (fk !== findingsKey) { findingsKey = fk; renderFindings(); }
}
$('filter').oninput = () => schedule();
on('clearFilter', () => { $('filter').value = ''; render(); });
on('showAll', () => { displayStart = 0; rowPage = -1; render(); });
on('expandLedger', () => $('ledgerScroll').classList.toggle('expand'));
on('prevRows', () => { const n = filtered().length; rowPage = Math.max(0, (rowPage < 0 ? Math.ceil(n / 300) - 1 : rowPage) - 1); render(); });
on('nextRows', () => {
  if (rowPage >= 0) { const last = Math.max(0, Math.ceil(filtered().length / 300) - 1); rowPage = rowPage + 1 >= last ? -1 : rowPage + 1; }
  render();
});

function setViewer(msg, text = '') { $('viewerMsg').textContent = msg; $('viewer').value = text; $('viewer').scrollTop = 0; }
function selectItem(it) {
  selected = it;
  const sel = $('viewAttempt');
  sel.replaceChildren();
  for (const c of it.caps) { const o = el('option', c.capId + ' · HTTP ' + c.status + (c.complete ? '' : ' · interrupted')); o.value = c.capId; sel.append(o); }
  if (it.caps.length) sel.value = lastCap(it).capId;
  setViewer('Request ' + it.req.reqId + ' selected. ' + (it.caps.length ? it.caps.length + ' capture(s).' : 'No response was captured for this request yet.'));
}
const pickCap = () => (selected ? selected.caps.find((c) => c.capId === $('viewAttempt').value) || lastCap(selected) : null);
async function originalBlob(c) {
  needStore();
  if (c.complete) return reader.getBlob(c.capId);
  const chunks = await reader.getChunks(c.capId);
  return chunks.length ? new Blob(chunks) : null;
}
const VIEW_MAX = 8 * 1024 * 1024;
async function viewBlob(c) {
  needStore();
  if (c.bytes > VIEW_MAX) return { blob: await reader.getPrefix(c.capId, VIEW_MAX), truncated: true };
  return { blob: await originalBlob(c), truncated: false };
}
const isBinaryCap = async (c) => /^(image\/|application\/pdf|application\/octet-stream)/i.test(((await reader.getHeaders(c.capId)) || {})['content-type'] || '');
async function needCap() {
  if (!selected) throw Error('Select a request first (View button in the table).');
  const c = pickCap();
  if (!c) { setViewer('No response was captured for request ' + selected.req.reqId + ' yet. (The request itself is available under View Request.)'); return null; }
  return c;
}
on('viewOriginal', async () => {
  const c = await needCap(); if (!c) return;
  if (await isBinaryCap(c)) return setViewer(c.capId + ' is a binary response (' + c.bytes.toLocaleString() + ' bytes). Not decoded. Use Download Original.');
  const { blob: b, truncated } = await viewBlob(c);
  if (!b) return setViewer('No saved bytes for ' + c.capId + '.');
  setViewer('ORIGINAL ' + (c.complete ? 'response' : 'INTERRUPTED partial response') + ' ' + c.capId + ' · HTTP ' + c.status + ' · ' + c.bytes.toLocaleString() + ' bytes · shown exactly as received' + (truncated ? ' · ONLY THE FIRST ' + VIEW_MAX.toLocaleString() + ' BYTES ARE SHOWN (the saved original is complete; use Download Original)' : ''), await b.text());
});
on('viewFormatted', async () => {
  const c = await needCap(); if (!c) return;
  if (c.bytes > VIEW_MAX) return setViewer(c.capId + ' is ' + c.bytes.toLocaleString() + ' bytes: too large to re-indent in the viewer. Use View Original (first part) or Download Original.');
  const b = await originalBlob(c);
  if (!b) return setViewer('No saved bytes for ' + c.capId + '.');
  const t = await b.text();
  try { setViewer('FORMATTED COPY (re-indented for reading; not the original) of ' + c.capId, JSON.stringify(JSON.parse(t), null, $('prettyJson').checked ? 2 : 0)); }
  catch { setViewer('Not valid JSON, so no formatted copy exists. Use View Original.'); }
});
on('viewRequest', () => {
  if (!selected) throw Error('Select a request first.');
  setViewer('REQUEST (the question and its operational log; this is not Cooper data)', JSON.stringify({ question: selected.req, operational: selected.op }, null, 2));
});
on('viewHeaders', async () => {
  const c = await needCap(); if (!c) return;
  const h = await reader.getHeaders(c.capId);
  setViewer('HTTP RESPONSE HEADERS exposed to the browser for ' + c.capId + ' (the browser may hide some)', h ? JSON.stringify(h, null, 2) : '');
});
on('copyOriginal', async () => {
  const c = await needCap(); if (!c) return;
  if (c.bytes > VIEW_MAX) return setViewer(c.capId + ' is ' + c.bytes.toLocaleString() + ' bytes: too large to copy as text. Use Download Original.');
  const b = await originalBlob(c);
  if (!b) return;
  await navigator.clipboard.writeText(await b.text());
  $('viewerMsg').textContent = 'Copied the original text of ' + c.capId + ' (' + b.size.toLocaleString() + ' bytes) exactly as saved, with no formatting. For byte-level evidence use Download Original.';
});
on('downloadOriginal', async () => {
  const c = await needCap(); if (!c) return;
  const b = await originalBlob(c);
  if (!b) throw Error('No saved bytes for ' + c.capId);
  save(c.capId + (c.complete ? '' : '_partial') + '.' + c.ext, b);
  $('viewerMsg').textContent = 'Downloaded the exact captured bytes of ' + c.capId + (c.sha256 ? ' · SHA-256 ' + c.sha256 : ' · (no SHA-256 was computed)') + '.';
});
on('clearViewer', () => setViewer(''));
on('expandViewer', () => $('viewer').classList.toggle('expand'));

// ---------------- exports ----------------
const describeErr = (e) => (e && e.name ? e.name + ': ' : '') + (e && e.message ? e.message : String(e));
async function saveStream(name, type, gen) {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: name });
      const w = await h.createWritable();
      for await (const piece of gen()) await w.write(piece);
      await w.close();
      return 'streamed straight to disk';
    } catch (e) { if (e && e.name === 'AbortError') throw Error('Save cancelled'); throw Error('Save to disk failed: ' + describeErr(e)); }
  }
  const parts = [];
  for await (const p of gen()) parts.push(p);
  save(name, new Blob(parts, { type }));
  return 'downloaded';
}
// Two independent writers. Neither falls back to the other or to memory; each reports the exact browser error.
function needApi(name, hint) {
  if (typeof window[name] !== 'function') throw Error(name + ' is not available in this browser. ' + hint);
}
async function writeFolder(base, genFn) {
  needApi('showDirectoryPicker', 'Brave: enable brave://flags/#file-system-access-api and restart.');
  let root;
  try { root = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch (e) { if (e?.name === 'AbortError') throw Error('Save cancelled'); throw Error('Folder picker failed: ' + describeErr(e)); }
  const top = await root.getDirectoryHandle(base, { create: true });
  const dirs = new Map();
  let n = 0;
  for await (const e of genFn()) {
    const parts = e.name.split('/');
    const fn = parts.pop();
    let h = top, key = '';
    for (const p of parts) { key += '/' + p; if (!dirs.has(key)) dirs.set(key, await h.getDirectoryHandle(p, { create: true })); h = dirs.get(key); }
    const fh = await h.getFileHandle(fn, { create: true });
    const w = await fh.createWritable();
    try {
      if (typeof e.data === 'function') { for await (const piece of e.data()) await w.write(piece); } else await w.write(e.data);
      await w.close();
    } catch (err) { try { await w.abort(); } catch {} throw Error('writing ' + e.name + ' failed after ' + n + ' files: ' + describeErr(err)); }
    n++;
  }
  return 'saved ' + n + ' files into the folder "' + base + '"';
}
async function writeZip(base, genFn) {
  needApi('showSaveFilePicker', 'Brave: enable brave://flags/#file-system-access-api and restart.');
  if (typeof CompressionStream !== 'function') throw Error('CompressionStream is not available; cannot compress.');
  let h;
  try { h = await window.showSaveFilePicker({ suggestedName: base + '.zip', types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }] }); } catch (e) { if (e?.name === 'AbortError') throw Error('Save cancelled'); throw Error('Save picker failed: ' + describeErr(e)); }
  const w = await h.createWritable();
  const prefixed = async function* () { for await (const e of genFn()) yield { ...e, name: base + '/' + e.name }; };
  const stats = {};
  let written = 0;
  try {
    for await (const piece of zipGen(prefixed(), stats)) { await w.write(piece); written += piece.byteLength; }
    await w.close();
  } catch (e) { try { await w.abort(); } catch {} throw Error('ZIP writing failed after ' + written.toLocaleString() + ' bytes: ' + describeErr(e)); }
  const f = await h.getFile();
  if (f.size !== written) throw Error('ZIP verification failed: file on disk is ' + f.size + ' bytes but ' + written + ' were written');
  const idx = await readZip(f);
  if (idx.size !== stats.entries) throw Error('ZIP verification failed: directory lists ' + idx.size + ' entries but ' + stats.entries + ' were written');
  return 'streamed as one ZIP64-capable archive (' + stats.entries + ' entries, ' + written.toLocaleString() + ' bytes; size and directory verified)';
}
const jsonl = (list) => list.map((x) => JSON.stringify(x)).join('\n') + (list.length ? '\n' : '');

let lastExportProblems = [];
async function* runEntries() {
  needStore();
  // Consistent snapshot taken synchronously: finished captures only. A response still arriving is excluded and reported. Retrieval is never touched.
  const snap = items.map((it) => ({ req: it.req, op: JSON.parse(JSON.stringify(it.op)), caps: it.caps.filter((c, k) => c.complete || !(it.op.state === 'RECEIVING' && k === it.caps.length - 1)).map((c) => ({ ...c })) }));
  const receiving = items.filter((it) => it.op.state === 'RECEIVING').map((it) => it.req.reqId);
  const all = snap.flatMap((it) => it.caps);
  const problems = receiving.map((id) => 'IN PROGRESS at export time (not included): ' + id);
  yield { name: 'RUN_INFO.json', data: JSON.stringify({ app: 'hcooper', version: VERSION, exportedAt: now(), runId: manifest.id, questions: snap.length, captures: all.length, note: 'Folder 01_COOPER_RAW contains only the bytes the browser delivered from Cooper, unmodified. The browser may already have decompressed responses and may hide some HTTP headers; this app cannot see or preserve network-level information the browser does not expose. File names are local tracking labels. Any problem found while exporting is listed in 07_INTEGRITY/problems.txt.' }, null, 2) };
  const hashes = [];
  const bytesKeys = new Set(await reader.keys('response_bytes'));
  for (const c of all) {
    const h = await reader.getHeaders(c.capId);
    if (h) yield { name: '02_COOPER_HEADERS/' + c.capId + '.headers.json', data: JSON.stringify(h, null, 2) };
    else problems.push('NO HEADERS RECORDED for ' + c.capId);
    if (!c.complete) continue;
    if (!bytesKeys.has(c.capId)) { problems.push('MISSING ORIGINAL FILE: ' + c.capId + ' (logged as complete, ' + c.bytes + ' bytes) is not in storage'); continue; }
    const name = '01_COOPER_RAW/' + c.capId + '.' + c.ext;
    if (!c.sha256) problems.push('UNVERIFIED (no SHA-256 computed): ' + name);
    hashes.push((c.sha256 || '(not computed)') + '  ' + name);
    yield { name, data: () => reader.iterResponse(c.capId) };
  }
  yield { name: '03_QUESTIONS/requests.jsonl', data: jsonl(snap.map((it) => it.req)) };
  yield { name: '03_QUESTIONS/run_manifest.json', data: JSON.stringify(manifest, null, 2) };
  yield { name: '04_CAPTURE_LOG/capture_log.jsonl', data: jsonl(all) };
  yield { name: '05_ERRORS_AND_RETRIES/retry_log.jsonl', data: jsonl(snap.map((it) => it.op)) };
  for (const c of all) {
    if (c.complete) continue;
    const first = await reader.iterChunks(c.capId).next();
    if (!first.done) yield { name: '06_RECOVERY/' + c.capId + '_partial.' + c.ext, data: () => reader.iterChunks(c.capId) };
    else problems.push('INTERRUPTED capture ' + c.capId + ' has no recovery bytes in storage');
  }
  if (knowledge) {
    try {
      yield { name: '08_KNOWLEDGE/learned_facts.jsonl', data: jsonl(await knowledge.facts()) };
      yield { name: '08_KNOWLEDGE/identifier_dictionary.jsonl', data: async function* () { const ids = await knowledge.identifiers(); for (let k = 0; k < ids.length; k += 1000) yield jsonl(ids.slice(k, k + 1000)); } };
    } catch (e) { problems.push('KNOWLEDGE not exported: ' + describeErr(e)); }
  }
  yield { name: '07_INTEGRITY/sha256.txt', data: hashes.join('\n') + '\n' };
  if (problems.length) yield { name: '07_INTEGRITY/problems.txt', data: problems.join('\n') + '\n' };
  lastExportProblems = problems;
}
async function runExport(kind) {
  if (exporting) return;
  exporting = true; disable();
  let how;
  try { how = await (kind === 'zip' ? writeZip : writeFolder)('HCooper_Run_' + stamp(), runEntries); }
  catch (e) { status('EXPORT FAILED (' + kind + '): ' + describeErr(e) + (busy ? ' Retrieval was not affected.' : '')); throw e; }
  finally { exporting = false; disable(); }
  status('Run ' + how + '. ' + (lastExportProblems.length ? 'ATTENTION: ' + lastExportProblems.length + ' problem(s) were found while exporting; see 07_INTEGRITY/problems.txt (first: ' + lastExportProblems[0] + ').' : 'No missing or unverified files were found.'));
}
on('exportFolder', () => runExport('folder'));
on('exportZip', () => runExport('zip'));

// ---- error-advisory database: read-only reference; consulted only after an error response is saved; never sends anything by itself ----
function showAdvisory() {
  const n = $('advisoryNote');
  if (!n) return;
  n.textContent = advisoryDb ? 'Error-advisory database loaded: ' + advisoryDb.rules.length + ' rules, ' + (advisoryDb.evidence?.length || 0) + ' evidence records, ' + (advisoryDb.observed_identifier_index?.entries?.length || 0) + ' observed identifiers, ' + (advisoryDb.observed_successful_parameter_shapes?.entries?.length || 0) + ' successful parameter shapes (created ' + advisoryDb.created_date + '). Used only after an error.' : 'No error-advisory database loaded.';
}
$('advisoryUpload').onchange = async (e) => {
  try {
    const f = e.target.files[0];
    if (!f) return;
    const doc = JSON.parse(await f.text());
    if (!advisoryReady(doc)) throw Error('Not an hcooper-error-advisory/v1 database.');
    advisoryDb = doc;
    if (knowledge) await knowledge.putDocument('advisory-database', 'hcooper-error-advisory/v1', doc);
    showAdvisory();
    status('Error-advisory database loaded' + (knowledge ? ' and remembered across runs.' : ' for this session only (knowledge storage unavailable).'));
  } catch (err) { status('Advisory database not loaded: ' + describeErr(err)); }
  finally { e.target.value = ''; }
};
// Suggested corrections only go to the Fetch editor for review; the user presses Run fetch to send them.
on('suggestToFetch', () => {
  const sent = new Set(items.flatMap((it) => it.caps.map((c) => c.url)));
  const list = [...new Set(items.flatMap((it) => (it.op.advice || []).filter((a) => a.disposition !== 'previously_failed').map((a) => a.suggestedPath).filter(Boolean)))].filter((u) => !sent.has(u));
  $('fetchEditor').value = list.join('\n');
  status(list.length ? list.length + ' advisory/learned suggestion(s) copied to Fetch for your review. Nothing was sent.' : 'No unsent suggested corrections.');
});
on('compileJson', async () => {
  needStore();
  const how = await saveStream('HCooper_questions_and_answers_' + stamp() + '.json', 'application/json', () => compileAnswers(items, reader));
  status('Compiled questions + answers JSON ' + how + ': every captured attempt is listed; valid JSON answers are the exact original text; anything else is explained and points to its original file.');
});

// ---------------- extraction of attachments and pictures: independent of the analyzer, original bytes into dedicated folders ----------------
async function* extractionEntries() {
  needStore();
  const problems = [], log = [];
  const caps = items.flatMap((it) => it.caps).filter((c) => c.complete && c.bytes > 0);
  const base = cfg().base;
  let n = 0;
  for (const c of caps) {
    if (++n % 50 === 0) { $('refStatus').textContent = 'Extracting from the saved originals ' + n + ' / ' + caps.length + '…'; await new Promise((r) => setTimeout(r, 0)); }
    const headers = (await reader.getHeaders(c.capId)) || {};
    const mime = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    try {
      // responses that ARE a picture or a document: copy their original bytes
      if (/^image\//.test(mime) || /^(application\/pdf|application\/octet-stream)$/.test(mime) || (!mime && c.ext !== 'json' && c.ext !== 'xml')) {
        const blob = await reader.getBlob(c.capId);
        const folder = /^image\//.test(mime) ? 'Pictures' : 'Attachments';
        const name = folder + '/' + c.capId + '.' + c.ext;
        log.push({ file: name, source: c.capId, kind: 'whole response', mime, bytes: blob.size, sha256: await sha256Hex(blob) });
        yield { name, data: blob };
        continue;
      }
      // attachments Cooper embedded inside JSON / XML / HTML (and inside embedded documents)
      const info = await analyzeCapture(reader, c, base);
      for (const i of info.issues.filter((x) => x.discovery)) problems.push(c.capId + ': ' + i.diagnostics);
      for (const x of info.notScanned) problems.push(c.capId + ': embedded ' + x.mime + ' document at ' + x.path + ' was extracted but not scanned for links (binary format)');
      let k = 0;
      for (const f of info.files) {
        k++;
        const folder = /^image\//i.test(f.mime) ? 'Pictures' : 'Attachments';
        const name = folder + '/' + c.capId + '_embedded' + String(k).padStart(3, '0') + '.' + extFor(f.mime);
        const blob = new Blob([f.bytes], { type: f.mime });
        log.push({ file: name, source: c.capId, kind: 'embedded in response', path: f.path, mime: f.mime, bytes: blob.size, sha256: await sha256Hex(blob) });
        yield { name, data: blob };
      }
    } catch (e) { problems.push(c.capId + ': EXTRACTION FAILED: ' + String(e?.message || e)); }
  }
  yield { name: 'extraction_log.json', data: JSON.stringify(log, null, 2) };
  if (problems.length) yield { name: 'extraction_problems.txt', data: problems.join('\n') + '\n' };
  lastDiscProblems = problems;
}
on('extractFiles', async () => {
  const how = await writeEntries('HCooper_Extracted_' + stamp(), extractionEntries);
  $('refStatus').textContent = 'Extraction ' + how + '. Pictures/ and Attachments/ hold the original bytes; extraction_log.json maps every file to its source response. ' + lastDiscProblems.length + ' problem(s) recorded' + (lastDiscProblems.length ? ' (see extraction_problems.txt or the "Show discovery / extraction problems" button).' : '.');
  status($('refStatus').textContent);
});

// ---------------- compile from a previously saved run (folder or ZIP), no connection to Cooper ----------------
const normArchivePath = (p) => { const m = p.match(/(?:^|\/)((?:0[1-7]_[A-Z_]+\/.*)|RUN_INFO\.json)$/); return m ? m[1] : p; };
async function archiveSource() {
  const files = new Map();
  for (const f of $('archiveFolder').files || []) files.set(normArchivePath(f.webkitRelativePath || f.name), { blob: async () => f, text: () => f.text() });
  for (const z of $('archiveZips').files || []) {
    for (const [name, e] of await readZip(z)) files.set(normArchivePath(name), { blob: () => zipEntryBlob(e), text: async () => (await zipEntryBlob(e)).text() });
  }
  if (!files.size) throw Error('Choose a saved run folder or its ZIP file(s) first.');
  const readLines = async (p, required) => {
    const f = files.get(p);
    if (!f) { if (required) throw Error('The chosen archive has no ' + p); return null; }
    return (await f.text()).split('\n').filter((l) => l.trim()).map((l, i) => { try { return JSON.parse(l); } catch (e) { throw Error(p + ' line ' + (i + 1) + ' is not valid JSON: ' + e.message); } });
  };
  const reqs = await readLines('03_QUESTIONS/requests.jsonl', true);
  const caps = (await readLines('04_CAPTURE_LOG/capture_log.jsonl', true)) || [];
  const ops = (await readLines('05_ERRORS_AND_RETRIES/retry_log.jsonl', false)) || [];
  const opBy = new Map(ops.map((o) => [o.reqId, o]));
  const itemsA = reqs.map((req) => ({ req, op: opBy.get(req.reqId) || { reqId: req.reqId, state: 'ARCHIVED (no retry log)', history: [] }, caps: [] }));
  const by = new Map(itemsA.map((i) => [i.req.reqId, i]));
  const orphan = [];
  for (const c of caps) { const it = by.get(c.reqId); if (it) it.caps.push(c); else orphan.push(c.capId); }
  for (const it of itemsA) it.caps.sort((a, b) => a.attempt - b.attempt);
  itemsA.sort((a, b) => a.req.seq - b.req.seq);
  const rawIdx = new Map();
  for (const [p, f] of files) { const m = p.match(/^01_COOPER_RAW\/([^/]+)\.[^./]+$/); if (m) rawIdx.set(m[1], f); }
  const readerA = { getBlob: async (capId) => { const f = rawIdx.get(capId); return f ? f.blob() : null; } };
  return { items: itemsA, reader: readerA, orphan, rawCount: rawIdx.size };
}
on('compileArchive', async () => {
  const out = (t) => { $('archiveStatus').textContent = t; status(t); };
  const src = await archiveSource();
  const how = await saveStream('HCooper_questions_and_answers_from_archive_' + stamp() + '.json', 'application/json', () => compileAnswers(src.items, src.reader));
  out('Compiled from the saved archive (' + how + '): ' + src.items.length + ' questions, ' + src.items.reduce((s, i) => s + i.caps.length, 0) + ' captured attempts, ' + src.rawCount + ' original files found.' +
    (src.orphan.length ? ' ' + src.orphan.length + ' capture-log entries had no matching question: ' + src.orphan.slice(0, 5).join(', ') + '.' : '') + ' Cooper was not contacted.');
});

async function* analysisEntries() {
  yield { name: 'README.txt', data: 'DERIVED MATERIAL ONLY. Nothing here is Cooper\'s original response. Originals are in the raw run folder.\nreadable/ = re-indented copies for reading. references.json = unique reference destinations with every source occurrence [capture id, JSON path]. diagnostics.jsonl = analyzer findings per capture. embedded_files/ = attachments Cooper embedded as base64, decoded to their bytes.\n' };
  const occ = new Map();
  for (const o of await anaStore.loadOcc()) { if (!occ.has(o.k)) occ.set(o.k, []); occ.get(o.k).push([o.s, o.p]); }
  yield { name: 'references.json', data: '[' + refs.map((r) => JSON.stringify({ ...r, occurrences: occ.get(r.k) || [] })).join(',\n') + ']' };
  yield { name: 'diagnostics.jsonl', data: jsonl([...analyzed.values()]) };
  const bad = [];
  for (const it of items) for (const c of it.caps) {
    if (!c.complete || !/json/i.test(c.ext) || !c.bytes) continue;
    try {
      const t = await (await reader.getBlob(c.capId)).text();
      yield { name: 'readable/' + c.capId + '.formatted.json', data: JSON.stringify(JSON.parse(t), null, 2) };
    } catch (e) { bad.push({ capId: c.capId, error: String(e.message || e) }); }
  }
  if (bad.length) yield { name: 'readable/_not_valid_json.json', data: JSON.stringify(bad, null, 2) };
  for (const f of analysisFiles) {
    const blob = await anaStore.getFileBlob(f.id);
    const ext = (f.mime || '').split('/')[1]?.split(';')[0].replace(/[^a-z0-9]/gi, '') || 'bin';
    if (blob) yield { name: 'embedded_files/' + f.source + '_' + f.id + '.' + ext, data: blob };
  }
}
on('exportAnalysis', async () => {
  if (!analyzed.size) await analyzeAll();
  const how = await writeEntries('HCooper_Analysis_' + stamp(), analysisEntries);
  status('Analysis ' + how + ' (derived copies only; the raw run is separate).');
});

// ---------------- legacy recovery ----------------
async function legacyImport() {
  needStore();
  const name = 'hcooper-archive-db-v1';
  const out = (t) => { $('legacyStatus').textContent = t; status(t); };
  if (typeof indexedDB === 'undefined') return out('IndexedDB unavailable.');
  if (indexedDB.databases && !(await indexedDB.databases()).some((d) => d.name === name)) return out('No legacy database named ' + name + ' exists in this browser profile.');
  const ldb = await new Promise((res, rej) => {
    const rq = indexedDB.open(name);
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
    rq.onupgradeneeded = () => { try { rq.transaction.abort(); } catch {} rej(Error('No legacy database to read')); };
  });
  const rd = (s) => new Promise((res) => {
    if (!ldb.objectStoreNames.contains(s)) return res([]);
    const rq = ldb.transaction(s, 'readonly').objectStore(s).getAll();
    rq.onsuccess = () => res(rq.result || []);
    rq.onerror = () => res([]);
  });
  const [rowsL, bodiesL, chunksL] = [await rd('rows'), await rd('bodies'), await rd('chunks')];
  ldb.close();
  const bodyMap = new Map(bodiesL.map((b) => [b.id, b.bytes]));
  const chunkMap = new Map();
  for (const c of chunksL) { if (!chunkMap.has(c.id)) chunkMap.set(c.id, new Map()); const m = chunkMap.get(c.id); if (!m.has(c.attempt)) m.set(c.attempt, []); m.get(c.attempt).push(c); }
  const have = new Set(items.flatMap((it) => it.caps.map((c) => c.legacy?.rowId)).filter(Boolean));
  let imported = 0, partials = 0, noBytes = 0, skipped = 0;
  rowsL.sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
  for (const r of rowsL) {
    if (have.has(r.id)) { skipped++; continue; }
    const bytes = bodyMap.get(r.id) || (r.rawBase64 ? bytesOf(r.rawBase64) : null);   // base64 decoding here is for recovering old archives only
    const atts = chunkMap.get(r.id) || new Map();
    if (!bytes && !atts.size) { noBytes++; continue; }
    const seq = ++seqCounter, reqId = reqIdOf(seq);
    const req = { reqId, seq, parent: null, stage: 'Legacy import', source: null, sourcePath: null, path: r.proposed || r.url || '', method: 'GET', headers: null, body: null, accept: r.accept || '', variables: r.variables || {}, label: 'legacy row ' + r.id, input: null, problem: null, queuedAt: r.queuedAt || now() };
    const op = { reqId, state: 'CAPTURED', attemptCount: 0, history: [{ at: now(), state: 'legacy-import', legacyRowId: r.id }], updatedAt: now() };
    const item = { req, op, caps: [] };
    await rawStore.putRequests([item]);
    const headers = r.headers || {};
    const mkCap = (extra) => {
      op.attemptCount++;
      return { capId: capIdOf(reqId, op.attemptCount), reqId, attempt: op.attemptCount, url: r.url || r.responseURL || '', method: 'GET', sentAt: r.sentAt, receivedAt: r.receivedAt, status: r.status, statusText: r.statusText || '', responseURL: r.responseURL || r.url || '', redirected: !!r.redirected, ext: extFor(headers['content-type']), legacy: { db: name, rowId: r.id }, ...extra };
    };
    const finishComplete = async (b, note) => {
      const blob = new Blob([b]);
      const c = mkCap({ complete: true, bytes: blob.size, finishedAt: r.savedAt || now(), legacy: { db: name, rowId: r.id, note } });
      c.sha256 = await sha256Hex(blob);
      await rawStore.putCapture(c, headers);
      await rawStore.finishCapture(c, blob);
      item.caps.push(c);
      imported++;
    };
    const attMeta = (n) => (r.attempts || []).find((a) => a.n === n) || {};
    if (bytes) await finishComplete(bytes, 'original bytes from legacy bodies/rows store');
    for (const [attempt, list] of atts) {
      list.sort((x, y) => x.seq - y.seq);
      const blobBytes = new Blob(list.map((c) => c.bytes));
      const wrongFlag = attMeta(attempt).reason === 'incomplete' && r.status >= 200 && r.status < 300;
      if (wrongFlag && !bytes) { await finishComplete(new Uint8Array(await blobBytes.arrayBuffer()), 'transfer ended normally; legacy Content-Length comparison was invalid for compressed responses'); continue; }
      const c = mkCap({ complete: false, bytes: blobBytes.size, reason: attMeta(attempt).reason || 'unknown', finishedAt: now() });
      await rawStore.putCapture(c, headers);
      let s = 0;
      for (const ch of list) await rawStore.putChunk(c.capId, s++, ch.bytes);
      item.caps.push(c);
      partials++;
    }
    const best = item.caps.find((c) => c.complete);
    if (best) op.outcome = String(best.status); else { op.state = 'PARTIAL'; op.error = 'only interrupted bytes were found; Resume will ask again'; }
    await rawStore.putOp(op);
    items.push(item);
    if ((imported + partials) % 50 === 0) out('Legacy recovery: ' + imported + ' complete captures, ' + partials + ' partial…');
  }
  out('Legacy recovery finished: ' + imported + ' complete responses and ' + partials + ' interrupted attempts copied as separately labelled legacy captures; ' + skipped + ' already imported; ' + noBytes + ' legacy rows had no response bytes. The legacy database was not modified or deleted.');
  render();
}
on('legacyImport', legacyImport);

// ---------------- independent run storage ----------------
function renderRunSelect() {
  const s = $('runSelect');
  s.replaceChildren();
  for (const r of runs) { const o = el('option', r.name); o.value = r.id; s.append(o); }
  s.value = activeRunId;
}
function resetRunState() {
  items = []; seqCounter = 0; selected = null; original = [];
  refs.length = 0; refIndex.clear(); occSeen.clear(); fileSeen.clear(); analysisFiles.length = 0; analyzed.clear(); discCache.clear(); lastDiscProblems = [];
  rawStore = null; reader = null; anaStore = null;
  manifest = { id: uuid(), started: now(), version: VERSION, events: [] };
  tally.n = -1; findingsKey = null; rowMap.clear(); dirty.clear();
  setViewer('');
  $('findingsView').value = ''; $('findingsMsg').textContent = '';
}
on('newArchive', async () => {
  if (busy) throw Error('Pause the current run first.');
  const id = uuid().slice(0, 8);
  runs.push({ id, name: 'Run ' + (runs.length + 1) + ' · ' + nj(now()), raw: RAW_DB + '__' + id, analysis: ANALYSIS_DB + '__' + id, created: now() });
  activeRunId = id;
  saveRuns();
  resetRunState();
  renderRunSelect();
  render();
  await bootstrap({});
  status('New empty run opened. The previous run(s) are untouched and can be reopened from the Run menu.');
});
on('switchRun', async () => {
  if (busy) throw Error('Pause the current run first.');
  activeRunId = $('runSelect').value;
  saveRuns();
  resetRunState();
  render();
  await bootstrap({});
});
on('allowMemory', async () => {
  if (busy) throw Error('Pause the current run first.');
  if (!confirm('Memory-only mode saves NOTHING. Reloading or closing the tab loses every response. Continue?')) return;
  resetRunState();
  await bootstrap({ memory: true });
  status('MEMORY-ONLY mode approved for this session. Nothing is being saved.');
});
on('clearInputs', () => {
  for (const g of ['prog', 'search']) { groups[g].files = []; groups[g].selected = null; $(g + 'Editor').value = ''; renderInputs(g); }
  for (const id of ['terms', 'templates', 'fetchEditor', 'filter']) $(id).value = '';
  status('All inputs cleared. Connection and captured responses retained.');
});

async function bootstrap({ memory = false } = {}) {
  const run = activeRun();
  try {
    rawStore = await createRawStore({ memory, dbName: run.raw });
  } catch (e) {
    rawStore = null;
    status('STORAGE UNAVAILABLE: ' + (e.message || e) + '. Nothing can be saved, so retrieval is disabled. Fix browser storage, or press "Allow memory-only mode" if you accept that nothing will be kept. (Compiling from a saved archive still works.)');
    render();
    return;
  }
  reader = await rawStore.openReader();
  try { anaStore = await createAnalysisStore({ memory, dbName: run.analysis }); } catch { anaStore = await createAnalysisStore({ memory: true }); }
  // Knowledge outlives runs; if it cannot open, retrieval still works (it just will not learn).
  try { knowledge = await createKnowledgeStore({}); } catch (e) { knowledge = null; event('knowledge-unavailable', { error: String(e?.message || e) }); }
  try { const saved = knowledge ? await knowledge.getDocument('advisory-database') : null; if (advisoryReady(saved)) { advisoryDb = saved; showAdvisory(); } } catch {}
  const d = await reader.loadAll();
  seqCounter = d.seq;
  const mf = await reader.getMeta('manifest');
  if (mf) manifest = mf;
  const opBy = new Map(d.ops.map((o) => [o.reqId, o]));
  const capBy = new Map();
  for (const c of d.captures) { if (!capBy.has(c.reqId)) capBy.set(c.reqId, []); capBy.get(c.reqId).push(c); }
  d.requests.sort((a, b) => a.seq - b.seq);
  for (const req of d.requests) {
    const caps = (capBy.get(req.reqId) || []).sort((a, b) => a.attempt - b.attempt);
    const op = opBy.get(req.reqId) || { reqId: req.reqId, state: 'QUEUED', attemptCount: caps.length, history: [], updatedAt: now() };
    if (op.state === 'RECEIVING') { op.state = caps.length && !caps[caps.length - 1].complete ? 'PARTIAL' : 'QUEUED'; await rawStore.putOp(op); }
    items.push({ req, op, caps });
  }
  for (const r of await anaStore.loadRefs()) { refIndex.set(r.k, r); refs.push(r); }
  for (const o of await anaStore.loadOcc()) occSeen.add(occKey(o.s, o.k, o.p));
  for (const f of await anaStore.loadFiles()) { analysisFiles.push(f); if (f.fk) fileSeen.add(f.fk); }
  for (const a of await anaStore.loadAnalyzed()) analyzed.set(a.capId, a);
  const unf = items.filter(isUnfinished).length;
  status('Run "' + run.name + '" open' + (rawStore.persistent ? '' : ' (MEMORY ONLY)') + ': ' + items.length + ' saved questions, ' + items.flatMap((i) => i.caps).length + ' captures, ' + unf + ' unfinished.' + (unf ? ' Connect, then press Resume unfinished.' : ''));
  render();
}

async function capabilityReport() {
  const w = window;
  let deflateRaw = false;
  try { new CompressionStream('deflate-raw'); deflateRaw = true; } catch {}
  const isBrave = !!(navigator.brave && await navigator.brave.isBrave?.().catch(() => false));
  const rows = [['Folder writing (showDirectoryPicker)', typeof w.showDirectoryPicker === 'function'], ['Single-file writing (showSaveFilePicker)', typeof w.showSaveFilePicker === 'function'], ['Compression (deflate-raw)', deflateRaw], ['IndexedDB', typeof indexedDB !== 'undefined'], ['Secure context', w.isSecureContext]];
  let quota = '';
  try { const e = await navigator.storage.estimate(); quota = ' · storage used ' + Math.round(e.usage / 1048576).toLocaleString() + ' MB of ' + Math.round(e.quota / 1048576).toLocaleString() + ' MB'; const persisted = await navigator.storage.persisted?.(); quota += ' · persistent storage ' + (persisted ? 'granted' : 'not granted'); } catch {}
  const missing = rows.filter(([, ok]) => !ok).map(([k]) => k);
  const n = $('capNote');
  if (n) n.textContent = 'Browser check: ' + rows.map(([k, ok]) => k + ' ' + (ok ? 'yes' : 'NO')).join(' · ') + quota + (missing.length && isBrave ? ' · Brave detected: enable brave://flags/#file-system-access-api and restart.' : '');
}
capabilityReport().catch((e) => { const n = $('capNote'); if (n) n.textContent = 'Browser check failed: ' + describeErr(e); });
renderRunSelect();
connection();
disable();
render();
bootstrap({}).catch((e) => status('Startup error: ' + e.message));
finishLogin().catch((e) => status('Login error: ' + e.message));
