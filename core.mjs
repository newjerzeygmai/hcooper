// hcooper core: unrestricted transport & inspection. Zero clinical, scope, hostname, count, or size gates.
export const VERSION = '1.2.0-unrestricted-fixed';
export const defaults = {
  base: 'https://epicproxy.et0578.epichosted.com/FHIRProxy/api/FHIR/R4',
  client: '29cf1ed3-66d6-41b0-a8b1-7c37567c1631',
  redirect: 'https://newjerzeygmai.github.io/hcooper/',
  scope: 'openid fhirUser patient/*.rs',
  authorize: '',
  token: '',
  accept: 'application/fhir+json',
  followNext: true,
  prettyJson: true,
};
export const now = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();
export const textOf = (r) => new TextDecoder().decode(bytesOf(r.rawBase64 || ''));
export function bytesOf(s) {
  if (!s) return new Uint8Array(0);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function base64(b) {
  const parts = [];
  for (let i = 0; i < b.length; i += 16384) {
    parts.push(String.fromCharCode(...b.subarray(i, i + 16384)));
  }
  return btoa(parts.join(''));
}
export function jsonOf(r) {
  try { return JSON.parse(textOf(r)); } catch { return null; }
}
export function fhirOf(row) {
  const j = jsonOf(row);
  if (j) return j;
  const t = textOf(row);
  if (!/^\s*(?:<\?xml[^>]*>\s*)?</.test(t) || typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(t, 'application/xml');
  const root = doc.documentElement;
  if (!root || root.namespaceURI !== 'http://hl7.org/fhir' || root.localName === 'parsererror') return null;
  const alwaysArray = new Set(['entry', 'link', 'issue', 'coding', 'extension', 'modifierExtension', 'identifier', 'contained', 'content', 'component']);
  function convert(e, isResource = false) {
    if (e.namespaceURI === 'http://www.w3.org/1999/xhtml') return new XMLSerializer().serializeToString(e);
    const children = [...e.children];
    if (!children.length && e.hasAttribute('value')) return e.getAttribute('value');
    if (['resource', 'contained'].includes(e.localName) && children.length === 1) return convert(children[0], true);
    const o = isResource ? { resourceType: e.localName } : {};
    for (const a of e.attributes) if (!a.name.startsWith('xmlns')) o[a.name] = a.value;
    for (const c of children) {
      const k = c.localName;
      const v = convert(c);
      if (Object.hasOwn(o, k)) o[k] = Array.isArray(o[k]) ? [...o[k], v] : [o[k], v];
      else o[k] = alwaysArray.has(k) && !(e.localName === 'Binary' && k === 'content') ? [v] : v;
    }
    return o;
  }
  return convert(root, true);
}
export function expand(s, vars) {
  return s.replace(/\$\{([^}]+)\}/g, (_, k) => {
    if (!Object.hasOwn(vars, k) || vars[k] == null || vars[k] === '') throw Error('Missing variable: ' + k);
    return encodeURIComponent(String(vars[k]));
  });
}
export function resolve(path, base) {
  const u = new URL(path, base.replace(/\/$/, '') + '/');
  if (!['http:', 'https:'].includes(u.protocol)) throw Error('Not an HTTP(S) request: ' + u.protocol);
  return u.href;
}
export function resourceURL(value, source, base) {
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//') || value.startsWith('/') || value.startsWith('?') || value.startsWith('./') || value.startsWith('../')) {
    return new URL(value, source || base).href;
  }
  const m = (source || '').match(/^(.*\/FHIR\/[^/]+)\//i);
  return resolve(value, m ? m[1] : base);
}
export function detectMime(data, mime = '') {
  if (mime && !/^application\/octet-stream/i.test(mime)) return mime;
  let b;
  try { b = atob(data.slice(0, 24)); } catch { return mime || 'application/octet-stream'; }
  if (b.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (b.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (b.startsWith('GIF8')) return 'image/gif';
  if (b.startsWith('BM')) return 'image/bmp';
  if (b.startsWith('RIFF') && b.slice(8, 12) === 'WEBP') return 'image/webp';
  if (b.startsWith('II*\x00') || b.startsWith('MM\x00*')) return 'image/tiff';
  if (b.startsWith('%PDF-')) return 'application/pdf';
  return mime || 'application/octet-stream';
}
export function standaloneImage(url = '', mime = '') {
  return /^image\//i.test(mime) || ((!mime || /^application\/octet-stream/i.test(mime)) && /\.(png|jpe?g|gif|webp|tiff?|bmp|ico|avif|heic|heif|svg)(?:[?#]|$)/i.test(url));
}
export function parseInput(t) {
  if (!t.trim()) return {};
  if (!/^\s*[\[{]/.test(t)) return { requests: t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) };
  let m;
  try { m = JSON.parse(t); } catch (err) {
    const lines = t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (lines.length > 1) {
      try { m = { requests: lines.map((x) => JSON.parse(x)) }; } catch { throw err; }
    } else throw err;
  }
  return Array.isArray(m) ? { requests: m } : m;
}
export function plan(m, vars = {}, cap = null) {
  const out = [];
  for (const x of [...(m.requests || []), ...(m.steps || [])]) {
    if (typeof x === 'string') { out.push({ path: x }); continue; }
    if (x?.path || x?.url) { out.push({ ...x, path: x.path || x.url }); continue; }
    if (x?.kind === 'metadata') { out.push({ path: 'metadata' }); continue; }
    if (x?.kind === 'patient-read') { out.push({ path: 'Patient/${patient}' }); continue; }
    if (x?.kind === 'baseline') {
      const types = [...new Set([...(m.fallbackTypes || []), ...(cap?.rest || []).flatMap((r) => (r.resource || []).map((y) => y.type))])];
      if (types.length) {
        for (const type of types) out.push({ path: type + '?patient=${patient}', label: 'Explicit baseline step' });
      } else {
        out.push({ path: '', problem: 'Baseline needs returned metadata or explicit fallbackTypes', original: x });
      }
      continue;
    }
    out.push({ path: '', problem: 'Unsupported instruction; original preserved', original: x });
  }
  return out.map((x) => ({ ...x, variables: { ...vars, ...m.variables, ...x.variables } }));
}
export function diagnostics(j) {
  const a = [];
  if (!j) return a;
  const s = [j];
  while (s.length) {
    const v = s.pop();
    if (!v || typeof v !== 'object') continue;
    if (v.resourceType === 'OperationOutcome') a.push(...(v.issue || []));
    for (const x of Object.values(v)) if (x && typeof x === 'object') s.push(x);
  }
  return a;
}
function getHeader(headers, name) {
  if (!headers) return '';
  if (name in headers) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}
export function inspect(row, base) {
  const j = fhirOf(row), refs = [], files = [], issues = diagnostics(j);
  let records = 0;
  const source = row.responseURL || row.url || base;
  function add(value, kind, path, mime = '') {
    const r = { value, kind, path, mime, source: row.id, sourceURL: source };
    try { r.url = path.startsWith('markup.') ? new URL(value, source).href : resourceURL(value, source, base); } catch (e) { r.error = String(e.message); }
    refs.push(r);
  }
  function embedded(data, mime, path) {
    if (typeof data === 'string') {
      const clean = data.replace(/\s/g, '');
      try { atob(clean); } catch (e) { issues.push({ severity: 'warning', diagnostics: 'Invalid base64 at ' + path + ': ' + e.message }); return; }
      files.push({ data: clean, mime: detectMime(clean, mime), path, source: row.id });
    }
  }
  function markup(t, p) {
    for (const m of t.matchAll(/\b(src|href|xlink:href)\s*=\s*["\']([^"\']+)["\']/gi)) {
      const x = m[2].replace(/&amp;/g, '&');
      const path = 'markup.' + p + '.' + m[1];
      if (x.startsWith('data:')) {
        const d = x.match(/^data:([^;,]+);base64,(.*)$/s);
        if (d) embedded(d[2], d[1], path);
        else refs.push({ value: x, kind: 'inline data', source: row.id, path });
      } else if (!x.startsWith('#')) {
        add(x, m[1].toLowerCase() === 'src' ? 'attachment' : 'markup link', path);
      }
    }
  }
  const mime = getHeader(row.headers, 'content-type');
  if (j) {
    const stack = [[j, '$']];
    while (stack.length) {
      const [v, p] = stack.pop();
      if (!v || typeof v !== 'object') continue;
      if (v.resourceType && v.resourceType !== 'Bundle' && v.resourceType !== 'OperationOutcome') records++;
      if (typeof v.contentType === 'string' && typeof v.data === 'string') embedded(v.data, v.contentType, p + '.data');
      if (v.resourceType === 'Binary' && typeof v.content === 'string') embedded(v.content, v.contentType, p + '.content');
      for (const [k, x] of Object.entries(v)) {
        const path = p + '.' + k;
        if (typeof x === 'string') {
          if (k === 'div' && /<[a-z]/i.test(x)) markup(x, path);
          else if (k === 'reference') {
            if (x.startsWith('#') || x.startsWith('urn:')) refs.push({ value: x, kind: 'local reference', path, source: row.id });
            else add(x, 'reference', path);
          } else if (k === 'fullUrl') add(x, 'fullUrl', path);
          else if (k === 'url' && typeof v.relation === 'string') add(x, v.relation === 'next' ? 'next' : 'bundle link', path);
          else if (k === 'url' && (v.contentType || v.size !== undefined || v.data !== undefined || v.title || v.hash || /(?:^|\.)(?:attachment|valueAttachment|photo)(?:\.\d+)?\.url$/.test(path))) {
            add(x, 'attachment', path, v.contentType || (/\.photo(?:\.\d+)?\.url$/.test(path) ? 'image/*' : ''));
          } else if (/^https?:\/\//i.test(x)) add(x, 'other URL', path);
        } else if (x && typeof x === 'object') {
          stack.push([x, path]);
        }
      }
    }
  } else if (row.rawBase64 && /^(text\/html|application\/xhtml\+xml|text\/xml|application\/xml|application\/fhir\+xml)/i.test(mime)) {
    markup(textOf(row), '$body');
  }
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (/^(text\/html|application\/xhtml\+xml|text\/xml|application\/xml)/i.test(f.mime)) {
      markup(new TextDecoder().decode(bytesOf(f.data)), f.path);
    }
  }
  if (row.savedAt && (!row.status || row.status < 400) && (!j || (j.resourceType === 'Binary' && !files.length)) && row.byteLength > 0) {
    files.push({ data: row.rawBase64, mime: detectMime(row.rawBase64, mime), path: '$body', source: row.id });
  }
  return { refs, files, issues, records };
}
export const TIMEOUTS = { headerMs: 120000, idleMs: 120000 };
export const BACKOFF = [5000, 10000, 30000, 60000, 120000, 300000];
export const RETRY_STATES = new Set(['STALLED', 'PARTIAL', 'RETRY_PENDING', '429_THROTTLED']);
export const UNFINISHED = new Set(['QUEUED', 'RECEIVING', 'PARTIAL', 'STALLED', 'RETRY_PENDING', 'RAW_SAVED', 'PROCESSING_ERROR', '429_THROTTLED', '401_UNAUTHORIZED']);
export function classify(row) {
  const s = row.status;
  if (s === 429) return '429_THROTTLED';
  if (s === 401) return '401_UNAUTHORIZED';
  if (s === 400) return '400_INVALID';
  if (s === 403) return '403_DENIED';
  if (s >= 500) return 'RETRY_PENDING';
  if (s >= 400) return s + '_CLIENT_ERROR';
  if (s >= 300) return 'HTTP_' + s;
  if (!row.byteLength) return '200_EMPTY';
  return null;
}
export function retryAfterMs(h) {
  if (!h) return null;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h);
  return Number.isNaN(d) ? null : Math.max(0, d - Date.now());
}
function sleepMs(ms, signal, tick) {
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    let t;
    const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
    signal?.addEventListener('abort', done, { once: true });
    const step = () => {
      const left = end - Date.now();
      if (left <= 0 || signal?.aborted) return done();
      tick?.(left);
      t = setTimeout(step, Math.min(1000, left));
    };
    step();
  });
}
const STORE_FNS = ['saveRow', 'saveRows', 'saveChunk', 'saveBody', 'clearChunks', 'saveExtract'];
export async function run({ requests = [], resume = [], settings, session, rows, signal, onUpdate = () => {}, fetcher = fetch, store = {}, timeouts = {}, backoff = BACKOFF, evict = false, noFetch = false, autoRetry = false, loadBody = async () => null }) {
  const S = {};
  for (const k of STORE_FNS) {
    const fn = store[k] || (async () => false);
    S[k] = async (...a) => { try { return await fn(...a); } catch (err) { if (err && typeof err === 'object') err.fromStore = true; throw err; } };
  }
  const headerMs = timeouts.headerMs ?? TIMEOUTS.headerMs;
  const idleMs = timeouts.idleMs ?? TIMEOUTS.idleMs;
  const queue = [];
  const retrying = new Set();
  const sessionOrigin = session?.base ? new URL(session.base).origin : '';
  const delayFor = (n) => backoff[Math.min(Math.max(n, 1) - 1, backoff.length - 1)];

  function add(x, parent = null, seen = new Set()) {
    const row = {
      kind: 'response', id: uuid(), parent,
      stage: x.stage || 'Regular', source: x.source || null, sourcePath: x.sourcePath || null,
      proposed: x.path, label: x.label || '', input: x.original || null, variables: x.variables || {},
      queuedAt: now(), state: 'QUEUED', accept: x.accept || settings.accept,
      req: { path: x.path, method: x.method || 'GET', headers: x.headers || null, body: x.body ?? null },
      attemptCount: 0, attempts: [],
    };
    row._index = rows.length;
    rows.push(row);
    const e = { x, row, seen, todo: 'fetch' };
    queue.push(e);
    onUpdate(row, 'queued');
    return e;
  }
  function adopt(row) {
    const x = { ...(row.req || {}), path: row.proposed ?? row.req?.path, variables: row.variables || {}, stage: row.stage, source: row.source, sourcePath: row.sourcePath, label: row.label, accept: row.accept };
    if (row.state === 'RAW_SAVED' || row.state === 'PROCESSING_ERROR') {
      queue.push({ x, row, seen: new Set(), todo: 'process' });
    } else if (RETRY_STATES.has(row.state)) {
      const e = { x, row, seen: new Set(), todo: null };
      if (!(row.state === '429_THROTTLED' && row.nextRetryAt > Date.now())) row.nextRetryAt = 0;
      retrying.add(e);
      queue.push(e);
    } else {
      queue.push({ x, row, seen: new Set(), todo: 'fetch' });
    }
  }

  async function setRetry(e, retryAfter) {
    const { row } = e;
    const d = retryAfter != null ? retryAfter : delayFor(row.attemptCount);
    row.nextRetryAt = Date.now() + d;
    e.todo = null;
    retrying.add(e);
    onUpdate(row, 'finished');
    await S.saveRow(row);
  }
  async function terminal(row, att, state, msg) {
    row.state = state;
    if (msg) row.error = msg;
    row.finishedAt = now();
    if (att) { att.endedAt = now(); att.state = state; if (msg) att.error = msg; }
    onUpdate(row, 'finished');
    await S.saveRow(row);
  }
  async function failed(e, att, why, err, size) {
    const { row } = e;
    row.error = String(err?.message || err);
    att.error = row.error; att.reason = why; att.endedAt = now(); att.bytes = size;
    if (why === 'user') {
      row.state = row.status !== undefined ? 'PARTIAL' : 'QUEUED';
      att.state = row.state;
      if (row.state === 'QUEUED') e.todo = 'fetch';
      onUpdate(row, 'stopped');
      await S.saveRow(row);
      return;
    }
    row.state = (why === 'header-timeout' || why === 'idle-timeout') ? 'STALLED' : (size > 0 ? 'PARTIAL' : 'RETRY_PENDING');
    att.state = row.state;
    await setRetry(e, null);
  }

  async function attempt(e) {
    const { x, row } = e;
    const n = (row.attemptCount || 0) + 1;
    row.attemptCount = n;
    const att = { n, startedAt: now() };
    row.attempts.push(att);
    for (const k of ['status', 'statusText', 'headers', 'byteLength', 'receivedAt', 'savedAt', 'complete', 'error', 'processingError', 'inspectionError', 'responseURL', 'redirected', 'nextRetryAt', 'partialBytes', 'finishedAt']) delete row[k];
    delete row.rawBase64;
    row.bodyStored = false;
    let url;
    try {
      if (x.problem) throw Error(x.problem);
      url = resolve(expand(x.path, { patient: session?.patient, ...x.variables }), settings.base);
      row.url = url;
      if (!e.seenAdded) {
        if (row.parent && e.seen.has(url)) throw Error('Repeated pagination URL in same chain (cycle)');
        e.seen.add(url);
        e.seenAdded = true;
      }
    } catch (err) {
      return terminal(row, att, 'INVALID_REQUEST', String(err.message || err));
    }
    const h = { Accept: row.accept };
    if (x.headers && typeof x.headers === 'object') for (const [k, v] of Object.entries(x.headers)) h[k] = String(v);
    const same = Boolean(session?.access && sessionOrigin && new URL(url).origin === sessionOrigin);
    if (same && session.expires && Date.now() >= session.expires) {
      row.state = '401_UNAUTHORIZED';
      row.error = 'Session token expired; reconnect, then Resume';
      att.state = row.state; att.endedAt = now();
      onUpdate(row, 'finished');
      return S.saveRow(row);
    }
    if (same) h.Authorization = 'Bearer ' + session.access;
    row.authentication = same ? 'active registered server token' : 'no bearer token for this destination';
    const method = (x.method || 'GET').toUpperCase();
    const opts = { method, headers: h, redirect: 'follow', cache: 'no-store' };
    if (x.body != null && method !== 'GET' && method !== 'HEAD') {
      opts.body = typeof x.body === 'string' ? x.body : JSON.stringify(x.body);
      if (!h['Content-Type']) h['Content-Type'] = 'application/fhir+json';
    }
    const ac = new AbortController();
    opts.signal = ac.signal;
    let reason = null, timer = null;
    const abortWith = (r) => { if (!reason) { reason = r; ac.abort(); } };
    const onUser = () => abortWith('user');
    if (signal?.aborted) onUser(); else signal?.addEventListener('abort', onUser, { once: true });
    const arm = (ms, r) => { clearTimeout(timer); timer = setTimeout(() => abortWith(r), ms); };
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onUser); };
    row.sentAt = row.sentAt || now();
    att.sentAt = now();
    row.state = 'RECEIVING';
    onUpdate(row, 'sent');
    let r;
    try {
      arm(headerMs, 'header-timeout');
      r = await fetcher(url, opts);
    } catch (err) {
      cleanup();
      return failed(e, att, reason || 'network', err, 0);
    }
    row.receivedAt = now();
    row.status = r.status;
    row.statusText = r.statusText;
    row.responseURL = r.url || url;
    row.redirected = r.redirected;
    row.headers = Object.fromEntries(r.headers.entries());
    att.status = r.status;
    try { await S.saveRow(row); } catch (err) { cleanup(); throw err; }
    onUpdate(row, 'received');
    arm(idleMs, 'idle-timeout');
    const parts = [];
    let size = 0, seq = 0, err = null;
    try {
      if (r.body && typeof r.body.getReader === 'function') {
        const reader = r.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            parts.push(value); size += value.length;
            await S.saveChunk(row.id, n, seq++, value);
          }
          arm(idleMs, 'idle-timeout');
        }
      } else if (typeof r.arrayBuffer === 'function') {
        const ab = new Uint8Array(await r.arrayBuffer());
        if (ab.length) { parts.push(ab); size = ab.length; await S.saveChunk(row.id, n, seq++, ab); }
      }
    } catch (e2) {
      if (e2 && e2.fromStore) { cleanup(); throw e2; }
      err = e2;
    }
    cleanup();
    row.partialBytes = size;
    att.bytes = size;
    if (!err) {
      const cl = row.headers['content-length'];
      if (cl && !row.headers['content-encoding'] && Number.isFinite(Number(cl)) && Number(cl) !== size) {
        err = Error('Incomplete transfer: ' + size + ' of ' + cl + ' bytes');
        reason = reason || 'incomplete';
      }
    }
    if (err) return failed(e, att, reason || 'network', err, size);
    const bytes = new Uint8Array(size);
    let off = 0;
    for (const p of parts) { bytes.set(p, off); off += p.length; }
    row.byteLength = size;
    row.complete = true;
    row.savedAt = now();
    row.rawBase64 = base64(bytes);
    att.endedAt = now();
    row.bodyStored = !!(await S.saveBody(row.id, bytes));
    row.state = 'RAW_SAVED';
    await S.saveRow(row);
    if (row.bodyStored) await S.clearChunks(row.id);
    return finish(e);
  }

  async function finish(e) {
    const { row } = e;
    let retryAfter = null;
    try {
      if (row.rawBase64 == null && row.bodyStored) {
        const b = await loadBody(row);
        if (b == null) throw Error('Saved raw response is missing from storage');
        row.rawBase64 = b;
      }
      const cls = classify(row);
      let info = { refs: [], files: [], issues: [], records: 0 };
      const ctype = getHeader(row.headers, 'content-type');
      if (cls !== 'RETRY_PENDING' && cls !== '429_THROTTLED' && cls !== '401_UNAUTHORIZED' && cls !== '200_EMPTY') {
        if (row.status < 300 && /json/i.test(ctype) && row.byteLength > 0 && !jsonOf(row)) throw Error('JSON decode failed; original response is saved');
        info = inspect(row, settings.base);
      }
      row.issues = info.issues;
      row.resourceCount = info.records;
      row.referenceCount = info.refs.length;
      row.fileCount = info.files.length;
      delete row.references;
      delete row.processingError;
      delete row.inspectionError;
      const added = onUpdate(row, 'saved', info) || {};
      await S.saveExtract(row, added);
      if (row.status >= 400) {
        const att = row.attempts[row.attempts.length - 1];
        if (att) att.bodyPreview = textOf(row).slice(0, 2000);
      }
      if (!cls && settings.followNext && !signal?.aborted) {
        const fresh = [];
        for (const ref of info.refs.filter((v) => v.kind === 'next' && v.url)) {
          fresh.push(add({ path: ref.url, stage: 'Next page', source: row.id, sourcePath: ref.path, accept: row.accept }, row.id, e.seen).row);
        }
        if (fresh.length) await S.saveRows(fresh);
      }
      if (cls === 'RETRY_PENDING' || cls === '429_THROTTLED') {
        row.state = cls;
        retryAfter = cls === '429_THROTTLED' ? retryAfterMs(row.headers['retry-after']) : null;
      } else if (cls === '401_UNAUTHORIZED') {
        row.state = cls;
        row.error = 'HTTP 401: reconnect, then Resume';
        onUpdate(row, 'finished');
      } else {
        row.state = cls || 'COMPLETED';
        row.finishedAt = now();
        onUpdate(row, 'finished');
      }
    } catch (err) {
      if (err && err.fromStore) throw err;
      row.state = 'PROCESSING_ERROR';
      row.processingError = row.inspectionError = String(err.message || err);
      onUpdate(row, 'finished');
    }
    if (row.state === 'RETRY_PENDING' || row.state === '429_THROTTLED') await setRetry(e, retryAfter);
    else await S.saveRow(row);
    if (evict && row.bodyStored) delete row.rawBase64;
  }

  const first = rows.length;
  for (const x of requests) add(typeof x === 'string' ? { path: x } : x);
  for (const r of resume) adopt(r);
  await S.saveRows(rows.slice(first));

  const eligible = (e) => e.todo && (!noFetch || e.todo === 'process');
  let ptr = 0, fatal = null;
  for (;;) {
    if (signal?.aborted) break;
    while (ptr < queue.length && !eligible(queue[ptr])) ptr++;
    let e = null;
    if (ptr < queue.length) e = queue[ptr];
    else if (!noFetch && (autoRetry || resume.length || requests.length === 0) && retrying.size) {
      const due = [...retrying].sort((a, b) => a.row.nextRetryAt - b.row.nextRetryAt)[0];
      const wait = due.row.nextRetryAt - Date.now();
      if (wait > 0) {
        await sleepMs(wait, signal, (left) => onUpdate(due.row, 'waiting', { left, pending: retrying.size }));
        if (signal?.aborted) break;
      }
      retrying.delete(due);
      due.todo = 'fetch';
      e = due;
    }
    if (!e) break;
    const mode = e.todo;
    e.todo = null;
    try {
      if (mode === 'process') await finish(e); else await attempt(e);
    } catch (err) {
      if (err && err.fromStore) {
        if (e.row.state === 'RECEIVING') e.row.state = e.row.partialBytes ? 'PARTIAL' : 'QUEUED';
        e.row.error = 'STORAGE ERROR: ' + (err.message || err);
        fatal = err;
        break;
      }
      e.row.state = 'PROCESSING_ERROR';
      e.row.processingError = e.row.inspectionError = String(err?.message || err);
      onUpdate(e.row, 'finished');
      try { await S.saveRow(e.row); } catch {}
    }
  }
  if (fatal) throw fatal;
  return rows;
}

export function archiveParts(manifest, rows) {
  return [JSON.stringify({ kind: 'manifest', format: 'hcooper-jsonl-v1', ...manifest }) + '\n', ...rows.map((r) => JSON.stringify(r) + '\n')];
}
