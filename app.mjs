// app.mjs — orchestration and UI.
// Policy: ask, then record. Cooper responses are kept exactly as received.
// No filtering, no editing, no size limits, no silent substitutions. Every
// suppression the original app performed silently is now a visible log entry.

import { normalizeQuestion } from './questions.mjs';
import { ask } from './transport.mjs';
import { buildZip } from './zip.mjs';

const $ = (id) => document.getElementById(id);
const now = () => new Date().toISOString();
const decoder = new TextDecoder('utf-8', { fatal: false });
const encoder = new TextEncoder();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&', '<': '<', '>': '>', '"': '"', "'": '&#39;' }[c]));

const state = {
  session: null,
  moduleRaw: null,
  moduleVariables: {},
  questions: [],
  generated: [],
  sent: [],
  entries: [],
  running: false,
  counter: 0,
};

/* ---------- OAuth popup callback: if this page was opened as the redirect target ---------- */
(() => {
  const p = new URL(location.href);
  if (p.searchParams.get('code')) {
    try {
      window.opener?.postMessage(
        { type: 'cooper-oauth-code', code: p.searchParams.get('code'), state: p.searchParams.get('state') },
        location.origin
      );
    } catch (e) { /* ignore */ }
    document.documentElement.innerHTML = '<p style="font-family:sans-serif">Login complete. You can close this window.</p>';
    setTimeout(() => window.close(), 500);
    throw new Error('oauth-callback-page');
  }
})();

/* ---------- operation locking ----------
   Default: only the button of the running operation is disabled. Search and
   Download ZIP / Save to folder operate on a snapshot and stay available while
   retrieval is running. The "Lock all controls" option restores the old
   all-buttons-disabled behavior. */
const LOCKED_IDS = ['connect', 'sendAll', 'repeat', 'downloadZip', 'saveFolder', 'generate', 'loadModule'];
async function withOp(id, fn) {
  if (state.running) { alert('Another operation is already running.'); return; }
  state.running = true;
  const ids = ($('lockAll').checked ? LOCKED_IDS : [id]);
  const btns = ids.map((i) => $(i)).filter(Boolean);
  btns.forEach((b) => (b.disabled = true));
  try { await fn(); } catch (e) { console.error(e); alert(String(e)); }
  finally { btns.forEach((b) => (b.disabled = false)); state.running = false; }
}

/* ---------- SMART on FHIR connection ---------- */
function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const cleanUrl = (u) => u.trim().replace(/\/+$/, '');

async function discover(server) {
  try {
    const r = await fetch(server + '/.well-known/smart-configuration');
    if (r.ok) {
      const cfg = await r.json();
      if (cfg.authorization_endpoint && cfg.token_endpoint) return cfg;
    }
  } catch (e) { /* fall through to metadata */ }
  const r = await fetch(server + '/metadata');
  if (!r.ok) throw new Error('metadata fetch failed: HTTP ' + r.status);
  const meta = await r.json();
  const out = {};
  for (const sec of meta?.rest?.[0]?.security?.extension || []) {
    for (const e of sec?.extension || []) {
      if (e?.url?.endsWith('authorize')) out.authorization_endpoint = e.valueUri;
      if (e?.url?.endsWith('token')) out.token_endpoint = e.valueUri;
    }
  }
  if (!out.authorization_endpoint || !out.token_endpoint)
    throw new Error('OAuth endpoints not found via .well-known/smart-configuration or metadata. Fill both overrides manually.');
  return out;
}

function waitForCode(popup, st) {
  return new Promise((resolve, reject) => {
    function cleanup() { clearInterval(timer); window.removeEventListener('message', onMsg); }
    const onMsg = (ev) => {
      if (ev.origin !== location.origin || ev.data?.type !== 'cooper-oauth-code') return;
      cleanup();
      if (ev.data.state !== st) { reject(new Error('OAuth state mismatch.')); return; }
      resolve(ev.data.code);
    };
    const timer = setInterval(() => {
      if (!popup || popup.closed) { cleanup(); reject(new Error('Login window closed before authorization completed.')); return; }
      try {
        const u = new URL(popup.location.href);
        const code = u.searchParams.get('code');
        if (code) {
          cleanup();
          if (u.searchParams.get('state') !== st) { reject(new Error('OAuth state mismatch.')); return; }
          popup.close();
          resolve(code);
        }
      } catch (e) { /* cross-origin while on Cooper's login page; keep waiting */ }
    }, 300);
    window.addEventListener('message', onMsg);
  });
}

function patientFromIdToken(idt) {
  try {
    const payload = JSON.parse(atob(idt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return payload.patient ?? payload.profile?.split('/').pop() ?? null;
  } catch (e) { return null; }
}

async function firstPatient(server, token) {
  try {
    const r = await fetch(server + '/Patient?_count=1', { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.entry?.[0]?.resource?.id ?? null;
  } catch (e) { return null; }
}

async function doConnect() {
  const server = cleanUrl($('server').value);
  if (!server) throw new Error('Enter the server base URL first.');
  let auth = $('authOverride').value.trim();
  let token = $('tokenOverride').value.trim();
  if (!auth || !token) {
    const cfg = await discover(server);
    auth = auth || cfg.authorization_endpoint;
    token = token || cfg.token_endpoint;
  }
  const clientId = $('clientId').value.trim() || 'cooper-raw-records';
  const scope = $('scopes').value.trim() || 'openid fhirUser launch/patient patient/*.read';
  const redirectUri = location.origin + location.pathname;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const st = crypto.randomUUID();
  sessionStorage.setItem('cooper-oauth', JSON.stringify({ server, token, verifier, st }));
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope, state: st, aud: server,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  const popup = window.open(auth + (auth.includes('?') ? '&' : '?') + params.toString(), 'cooper-login', 'width=560,height=720');
  if (!popup) throw new Error('Login popup was blocked by the browser. Allow popups for this page and retry.');
  const code = await waitForCode(popup, st);
  const saved = JSON.parse(sessionStorage.getItem('cooper-oauth'));
  const tk = await fetch(saved.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: clientId, code_verifier: saved.verifier,
    }),
  });
  const tok = await tk.json();
  if (!tok.access_token) throw new Error('Token endpoint did not return access_token: ' + JSON.stringify(tok));
  const patient = tok.patient ?? patientFromIdToken(tok.id_token) ?? (await firstPatient(server, tok.access_token));
  state.session = { server, patient, authEndpoint: auth, tokenEndpoint: token, tokenResponse: tok, connectedAt: now() };
  updateSessionInfo();
}

function updateSessionInfo() {
  const s = state.session;
  $('sessionInfo').innerHTML = s ? `
    <div>Connected to <code>${esc(s.server)}</code> — patient <code>${esc(s.patient ?? '(none found)')}</code> — connectedAt ${esc(s.connectedAt)}</div>
    <div>Authorization endpoint: <code>${esc(s.authEndpoint)}</code></div>
    <div>Token endpoint: <code>${esc(s.tokenEndpoint)}</code></div>
    <details><summary>Token response (app-side record, not clinical data)</summary><pre>${esc(JSON.stringify(s.tokenResponse, null, 2))}</pre></details>` : 'Not connected.';
}

/* ---------- question module ---------- */
$('moduleFile').addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  if (f) $('moduleText').value = await f.text();
});

$('loadModule').onclick = () => withOp('loadModule', () => {
  const txt = $('moduleText').value.trim();
  if (!txt) { $('moduleInfo').textContent = 'No module text.'; return; }
  let parsed = JSON.parse(txt); // invalid JSON throws with a clear message
  state.moduleRaw = parsed;
  if (Array.isArray(parsed)) {
    state.moduleVariables = {};
    state.questions = parsed;
  } else if (Array.isArray(parsed.questions)) {
    state.moduleVariables = parsed.variables || {};
    state.questions = parsed.questions;
  } else {
    state.moduleVariables = parsed.variables || {};
    state.questions = [parsed];
  }
  $('moduleInfo').textContent = `Loaded ${state.questions.length} question(s), ${Object.keys(state.moduleVariables).length} module variable(s).`;
});

/* ---------- term-template generation ---------- */
$('generate').onclick = () => withOp('generate', () => {
  const terms = $('terms').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const templates = $('templates').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!terms.length || !templates.length) { alert('Enter at least one term and one template.'); return; }
  for (const t of terms) {
    for (const tpl of templates) {
      const path = tpl.split('${term}').join(encodeURIComponent(t));
      state.generated.push({
        path,
        accept: $('genAccept').value.trim() || null,
        generated: true,
        source: `term-template: term ${t} × ${tpl}`,
      });
    }
  }
  renderGenerated();
});

$('clearGenerated').onclick = () => { state.generated = []; renderGenerated(); };

function renderGenerated() {
  const g = state.generated;
  $('generatedInfo').textContent = g.length
    ? `${g.length} generated question(s) held in memory. Included in "Send every question" only while the include checkbox is on; removable with "Clear generated questions".`
    : 'No generated questions.';
  $('generatedList').innerHTML = g.map((x) =>
    `<div><code>${esc(x.path ?? JSON.stringify(x))}</code> <span class="dim">(${esc(x.source || 'unknown source')})</span></div>`
  ).join('');
}

/* ---------- sending ---------- */
$('sendAll').onclick = () => withOp('sendAll', async () => {
  const includeGen = $('includeGenerated').checked;
  const list = [...state.questions, ...(includeGen ? state.generated : [])];
  if (!list.length) { alert('No questions loaded.'); return; }
  await runQuestions(list);
});

$('repeat').onclick = () => withOp('repeat', async () => {
  if (!state.sent.length) { alert('Nothing has been sent yet.'); return; }
  await runQuestions(state.sent.slice());
});

function shortLabel(q) {
  try {
    const o = typeof q === 'string' ? JSON.parse(q) : q;
    return o?.path || o?.url || o?.kind || 'question';
  } catch (e) { return 'question'; }
}

function entryText(e) {
  if (e._text === undefined) e._text = e.bodyBytes && e.bodyBytes.length ? decoder.decode(e.bodyBytes) : '';
  return e._text;
}

function typesFromMetadata(json) {
  const r = json?.rest?.[0]?.resource;
  return Array.isArray(r) ? r.map((x) => x?.type).filter(Boolean) : [];
}

function baselineQuestions(metaEntry, q) {
  let types = [];
  try { types = typesFromMetadata(JSON.parse(entryText(metaEntry))); } catch (e) { types = []; }
  const fallback = q.fallbackTypes || q.types || [];
  const all = [...new Set([...types, ...fallback])].filter(Boolean);
  return all.map((t) => ({
    path: t + '?patient=${patient}',
    accept: q.accept || 'application/fhir+json',
    generated: true,
    source: `baseline: ${t} (union of metadata-advertised types and fallbackTypes)`,
  }));
}

async function runQuestions(list) {
  const queue = [...list];
  while (queue.length) {
    const q = queue.shift();
    const n = normalizeQuestion(q, {
      moduleVariables: state.moduleVariables,
      session: state.session,
      baseUrl: state.session?.server,
      allowPatientSubstitution: $('allowPatient').checked,
    });
    const base = {
      question: JSON.stringify(q),
      label: shortLabel(q),
      warnings: n.warnings || [],
      overrides: n.overrides || [],
      ignoredFields: n.ignoredFields || [],
      generated: !!q.generated,
      source: q.source || null,
    };
    if (n.error) {
      state.entries.push({ number: ++state.counter, ...base, phase: 'error', error: n.error, createdAt: now(), finishedAt: now(), bodyBytes: new Uint8Array(0), bodyFile: null });
      render();
      continue;
    }
    state.sent.push(q);
    for (const req of n.requests) {
      $('status').textContent = `Sending question for entry #${state.counter + 1}…`;
      const entry = await ask({
        ...req, ...base, phase: req.phase,
        number: ++state.counter,
        token: state.session?.tokenResponse?.access_token,
      });
      state.entries.push(entry);
      render();
      if (req.tag === 'baseline-metadata' && entry.bodyBytes && entry.bodyBytes.length) {
        const gen = baselineQuestions(entry, q);
        for (const g of gen) { state.generated.push(g); queue.push(g); }
        renderGenerated();
      }
    }
  }
  $('status').textContent = `Done. ${state.entries.length} entr${state.entries.length === 1 ? 'y' : 'ies'} recorded.`;
}

/* ---------- rendering ---------- */
function render() {
  $('entries').innerHTML = state.entries.map(cardHtml).join('');
}

function cardHtml(e) {
  const open = $('expandSections').checked ? ' open' : '';
  const flags = [
    ...(e.warnings || []).map((w) => `<div class="flag warn">&#9888; ${esc(w)}</div>`),
    ...(e.overrides || []).map((o) => `<div class="flag over">&#8634; ${esc(o.field)}: ${esc(String(o.from))} &rarr; ${esc(String(o.to))} (${esc(o.reason)})</div>`),
    ...(e.ignoredFields || []).map((f) => `<div class="flag ign">&#8856; ${esc(f)}</div>`),
    ...(e.generated ? [`<div class="flag gen">&#9881; generated question (${esc(e.source || 'unknown source')})</div>`] : []),
  ].join('');
  const status = e.error
    ? `<span class="err">${esc(e.error)}</span>`
    : `HTTP ${e.httpStatus}${e.redirected ? ' (redirected)' : ''}${e.partial ? ' <span class="err">partial download</span>' : ''}`;
  const times = `createdAt ${esc(e.createdAt || '')}${e.attemptedAt ? ' &middot; attemptedAt ' + esc(e.attemptedAt) : ''}${e.receivedAt ? ' &middot; receivedAt ' + esc(e.receivedAt) : ''}${e.finishedAt ? ' &middot; finishedAt ' + esc(e.finishedAt) : ''}`;
  return `<div class="card" id="entry-${e.number}">
  <div class="head">#${e.number} [${esc(e.phase)}] ${esc(shortLabel(e.question))} — ${status}</div>
  <div class="meta">url: <code>${esc(e.url || '')}</code> &middot; accept: <code>${esc(e.accept || '(none)')}</code> &middot; ${times}</div>
  ${flags}
  <details${open}><summary>Response headers</summary><pre>${esc(JSON.stringify(e.headers || {}, null, 2))}</pre></details>
  <details${open} class="body" data-n="${e.number}" data-loaded="0"><summary>Original response body — stored bytes: ${e.bodyBytes ? e.bodyBytes.length : 0} (display is a UTF-8 decode copy; export is byte-exact)</summary><pre class="bodypre">…</pre></details>
</div>`;
}

$('entries').addEventListener('toggle', (ev) => {
  const d = ev.target;
  if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('body') || !d.open || d.dataset.loaded === '1') return;
  const e = state.entries.find((x) => x.number === Number(d.dataset.n));
  if (!e) return;
  d.querySelector('.bodypre').textContent = e.bodyBytes && e.bodyBytes.length ? decoder.decode(e.bodyBytes) : '(no body recorded)';
  d.dataset.loaded = '1';
}, true);

/* ---------- search ----------
   Runs any time (including during retrieval, over already-received entries)
   unless "Lock all controls" is checked. Default mode shows the complete
   matching record with no size limit. Optional: searches inside Base64
   Attachment.data blocks using a decoded copy only; stored bytes untouched. */
function runSearch() {
  if (state.running && $('lockAll').checked) { alert('Search is locked while an operation is running (Lock all controls is on).'); return; }
  const needle = $('searchBox').value;
  if (!needle) { $('searchResults').innerHTML = ''; return; }
  const matches = [];
  for (const e of state.entries) {
    if (!e.bodyBytes || !e.bodyBytes.length) continue;
    const text = entryText(e);
    let idx = 0, m;
    while ((m = text.indexOf(needle, idx)) !== -1) { matches.push({ entry: e.number, where: 'response body', index: m, text }); idx = m + needle.length; }
    if ($('searchBase64').checked) {
      const b64re = /([A-Za-z0-9+/]{80,}={0,2})/g;
      let mm;
      while ((mm = b64re.exec(text))) {
        let dec = '';
        try { dec = decoder.decode(Uint8Array.from(atob(mm[1]), (c) => c.charCodeAt(0))); } catch (err) { continue; }
        let j = 0, hit;
        while ((hit = dec.indexOf(needle, j)) !== -1) {
          matches.push({ entry: e.number, where: `decoded copy of Base64 block at body offset ${mm.index} (original bytes untouched)`, index: hit, text: dec });
          j = hit + needle.length;
        }
      }
    }
  }
  renderSearch(matches, needle);
}
$('searchBtn').onclick = runSearch;
$('searchBox').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') runSearch(); });

function highlight(text, needle) {
  let out = '', i = 0, idx;
  while ((idx = text.indexOf(needle, i)) !== -1) {
    out += esc(text.slice(i, idx)) + '<mark>' + esc(needle) + '</mark>';
    i = idx + needle.length;
  }
  return out + esc(text.slice(i));
}

function renderSearch(matches, needle) {
  const div = $('searchResults');
  if (!matches.length) { div.innerHTML = '<p>No matches.</p>'; return; }
  const mode = $('searchMode').value;
  div.innerHTML = `<p>${matches.length} match(es) for <code>${esc(needle)}</code> (no cap on match count).</p>` +
    matches.map((m) => {
      let body;
      if (mode === 'full') {
        body = highlight(m.text, needle);
      } else {
        const s = Math.max(0, m.index - 60);
        body = esc(m.text.slice(s, m.index)) + '<mark>' + esc(needle) + '</mark>' + esc(m.text.slice(m.index + needle.length, m.index + needle.length + 60));
      }
      return `<div class="card"><div class="head">Entry #${m.entry} — ${esc(m.where)} — position ${m.index}</div><pre>${body}</pre></div>`;
    }).join('');
}

/* ---------- export ----------
   ZIP uses the store method: exported response files are byte-for-byte
   identical to what Cooper returned. Runs on a snapshot, so it can be used
   while retrieval is still running. */
function publicEntry(e) {
  const out = {};
  for (const k of ['number', 'question', 'phase', 'accept', 'createdAt', 'attemptedAt', 'receivedAt', 'finishedAt',
    'url', 'responseURL', 'redirected', 'httpStatus', 'statusText', 'headers', 'error', 'partial', 'bodyFile',
    'contentType', 'streamError', 'warnings', 'overrides', 'ignoredFields', 'generated', 'source']) {
    if (e[k] !== undefined) out[k] = e[k];
  }
  if (out.partial === undefined) out.partial = false;
  return out;
}

function collectFiles(snapshot) {
  const files = [];
  files.push({ name: 'APP_REQUEST_LOGS/requests.json', data: encoder.encode(JSON.stringify(snapshot.map(publicEntry), null, 2)) });
  files.push({ name: 'APP_REQUEST_LOGS/submitted_inputs.json', data: encoder.encode(JSON.stringify({
    exportedAt: now(),
    module: state.moduleRaw,
    termsInput: $('terms').value,
    templatesInput: $('templates').value,
    submittedQuestions: state.questions,
    generatedQuestions: state.generated,
    session: state.session ? {
      server: state.session.server, patient: state.session.patient,
      authEndpoint: state.session.authEndpoint, tokenEndpoint: state.session.tokenEndpoint,
      connectedAt: state.session.connectedAt,
    } : null,
  }, null, 2)) });
  for (const e of snapshot) {
    if (e.bodyBytes && e.bodyBytes.length) files.push({ name: 'ORIGINAL_COOPER_RESPONSES/' + e.bodyFile, data: new Uint8Array(e.bodyBytes) });
  }
  return files;
}

async function doExport() {
  const snapshot = state.entries.slice();
  if (!snapshot.length) { alert('Nothing recorded yet.'); return; }
  const blob = buildZip(collectFiles(snapshot));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'cooper-records-' + now().replace(/[:.]/g, '-') + '.zip';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function doSaveFolder() {
  if (!('showDirectoryPicker' in window)) { alert('This browser does not support the File System Access API. Use Download ZIP.'); return; }
  const root = await showDirectoryPicker({ mode: 'readwrite' });
  const snapshot = state.entries.slice();
  if (!snapshot.length) { alert('Nothing recorded yet.'); return; }
  for (const f of collectFiles(snapshot)) await writePath(root, f.name, f.data);
  alert('Saved ' + snapshot.length + ' entr' + (snapshot.length === 1 ? 'y' : 'ies') + ' to the selected folder.');
}

async function writePath(root, path, data) {
  const parts = path.split('/');
  let d = root;
  for (let i = 0; i < parts.length - 1; i++) d = await d.getDirectoryHandle(parts[i], { create: true });
  const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

$('downloadZip').onclick = async () => {
  if (state.running && $('lockAll').checked) { alert('Download is locked while an operation is running (Lock all controls is on).'); return; }
  const b = $('downloadZip'); b.disabled = true;
  try { await doExport(); } catch (e) { alert(String(e)); } finally { b.disabled = false; }
};

$('saveFolder').onclick = async () => {
  if (state.running && $('lockAll').checked) { alert('Save is locked while an operation is running (Lock all controls is on).'); return; }
  const b = $('saveFolder'); b.disabled = true;
  try { await doSaveFolder(); } catch (e) { alert(String(e)); } finally { b.disabled = false; }
};

$('connect').onclick = () => withOp('connect', doConnect);
renderGenerated();
