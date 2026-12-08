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
export async function run({ requests, settings, session, rows, signal, onUpdate = () => {}, fetcher = fetch }) {
  const queue = [];
  const sessionOrigin = session?.base ? new URL(session.base).origin : '';
  function add(x, parent = null, seen = new Set()) {
    const row = {
      kind: 'response',
      id: uuid(),
      parent,
      stage: x.stage || 'Regular',
      source: x.source || null,
      sourcePath: x.sourcePath || null,
      proposed: x.path,
      label: x.label || '',
      input: x.original || null,
      variables: x.variables || {},
      queuedAt: now(),
      state: 'queued',
      accept: x.accept || settings.accept,
    };
    row._index = rows.length;
    rows.push(row);
    queue.push({ x, row, seen });
    onUpdate(row, 'queued');
  }
  for (const x of requests) add(typeof x === 'string' ? { path: x } : x);
  for (let i = 0; i < queue.length; i++) {
    const { x, row, seen } = queue[i];
    if (signal?.aborted) {
      for (let j = i; j < queue.length; j++) {
        const rem = queue[j].row;
        if (!rem.finishedAt) {
          rem.state = 'not sent';
          rem.error = 'Stopped by user';
          rem.finishedAt = now();
        }
      }
      onUpdate(row, 'stopped');
      break;
    }
    try {
      if (x.problem) throw Error(x.problem);
      row.url = resolve(expand(x.path, { patient: session?.patient, ...x.variables }), settings.base);
      if (row.parent && seen.has(row.url)) {
        row.state = 'not sent';
        row.error = 'Repeated pagination URL in same chain (cycle)';
        row.finishedAt = now();
        onUpdate(row, 'finished');
        continue;
      }
      seen.add(row.url);
      const h = { Accept: row.accept };
      if (x.headers && typeof x.headers === 'object') {
        for (const [k, v] of Object.entries(x.headers)) h[k] = String(v);
      }
      const same = Boolean(session?.access && sessionOrigin && new URL(row.url).origin === sessionOrigin);
      if (same) h.Authorization = 'Bearer ' + session.access;
      if (same && session.expires && Date.now() >= session.expires) throw Error('Session token expired; reconnect');
      row.authentication = same ? 'active registered server token' : 'no bearer token for this destination';
      const fetchOpts = { method: x.method || 'GET', headers: h, redirect: 'follow', cache: 'no-store', signal };
      if (x.body != null && fetchOpts.method.toUpperCase() !== 'GET' && fetchOpts.method.toUpperCase() !== 'HEAD') {
        fetchOpts.body = typeof x.body === 'string' ? x.body : JSON.stringify(x.body);
        if (!h['Content-Type']) h['Content-Type'] = 'application/fhir+json';
      }
      row.sentAt = now();
      row.state = 'sent';
      onUpdate(row, 'sent');
      const r = await fetcher(row.url, fetchOpts);
      row.receivedAt = now();
      row.status = r.status;
      row.statusText = r.statusText;
      row.responseURL = r.url || row.url;
      row.redirected = r.redirected;
      row.headers = Object.fromEntries(r.headers.entries());
      row.state = 'receiving';
      onUpdate(row, 'received');
      const parts = [];
      let size = 0;
      let err;
      try {
        if (r.body && typeof r.body.getReader === 'function') {
          const reader = r.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) { parts.push(value); size += value.length; }
          }
        } else if (typeof r.arrayBuffer === 'function') {
          const ab = new Uint8Array(await r.arrayBuffer());
          parts.push(ab);
          size = ab.length;
        }
      } catch (e) {
        err = String(e.message || e);
      }
      const b = new Uint8Array(size);
      let off = 0;
      for (const part of parts) { b.set(part, off); off += part.length; }
      row.rawBase64 = base64(b);
      row.byteLength = size;
      row.savedAt = now();
      row.complete = !err;
      row.state = err ? 'partial saved' : 'saved';
      if (err) row.error = err;
      let info;
      try { info = inspect(row, settings.base); } catch (e) { row.inspectionError = String(e.message || e); info = { refs: [], files: [], issues: [], records: 0 }; }
      row.issues = info.issues;
      row.resourceCount = info.records;
      row.references = info.refs;
      row.fileCount = info.files.length;
      onUpdate(row, 'saved', info);
      if (settings.followNext && !err && !signal?.aborted) {
        for (const ref of info.refs.filter((v) => v.kind === 'next' && v.url)) {
          add({ path: ref.url, stage: 'Next page', source: row.id, sourcePath: ref.path, accept: row.accept }, row.id, seen);
        }
      }
    } catch (e) {
      row.error = String(e.message || e);
      row.state = row.sentAt ? 'failed' : 'not sent';
    }
    row.finishedAt = now();
    onUpdate(row, 'finished');
  }
  return rows;
}
export function archiveParts(manifest, rows) {
  return [JSON.stringify({ kind: 'manifest', format: 'hcooper-jsonl-v1', ...manifest }) + '\n', ...rows.map((r) => JSON.stringify(r) + '\n')];
}
