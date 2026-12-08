// HCooper analyzer / discovery: READ-ONLY interpretation of captured responses.
// Input is the original bytes (Uint8Array). Nothing here produces a replacement for an original response.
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
export function getHeader(headers, name) {
  if (!headers) return '';
  if (name in headers) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return '';
}
// Base64 decoding is used ONLY for base64 that Cooper itself supplied (embedded attachment data) and for old-archive recovery.
export function bytesOf(s) {
  if (!s) return new Uint8Array(0);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const decoder = new TextDecoder();
export const textOf = (r) => decoder.decode(r.rawBytes || new Uint8Array(0));
export const jsonOf = (r) => { try { return JSON.parse(textOf(r)); } catch { return null; } };
export function detectMime(b, mime = '') {
  if (mime && !/^application\/octet-stream/i.test(mime)) return mime;
  const at = (i, s) => [...s].every((ch, k) => b[i + k] === ch.charCodeAt(0));
  if (b[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if ((at(0, 'II*') && b[3] === 0) || (at(0, 'MM') && b[2] === 0 && b[3] === 0x2a)) return 'image/tiff';
  if (at(0, '%PDF-')) return 'application/pdf';
  if (at(0, 'BM')) return 'image/bmp';
  return mime || 'application/octet-stream';
}
export function standaloneImage(url = '', mime = '') {
  return /^image\//i.test(mime) || ((!mime || /^application\/octet-stream/i.test(mime)) && /\.(png|jpe?g|gif|webp|tiff?|bmp|ico|avif|heic|heif|svg)(?:[?#]|$)/i.test(url));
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
// Identifiers owned by a resource (resource.identifier) or by a typed Reference (reference.type + reference.identifier). Never guesses a type.
export function collectIdentifiers(j) {
  const out = [];
  const stack = [[j, '$']];
  while (stack.length) {
    const [v, p] = stack.pop();
    if (!v || typeof v !== 'object') continue;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) stack.push([v[i], p + '[' + i + ']']); continue; }
    const owner = typeof v.resourceType === 'string' ? v.resourceType : (typeof v.type === 'string' && /^[A-Z][A-Za-z]+$/.test(v.type) && v.identifier ? v.type : null);
    for (const [k, x] of Object.entries(v)) {
      if (k === 'identifier' && owner) {
        for (const [i, id] of (Array.isArray(x) ? x : [x]).entries()) {
          if (id && typeof id.value === 'string' && typeof id.system === 'string' && id.value && id.system) out.push({ resourceType: owner, value: id.value, system: id.system, use: id.use || null, path: p + '.identifier[' + i + ']' });
        }
      } else if (x && typeof x === 'object') stack.push([x, p + '.' + k]);
    }
  }
  return out;
}

// =====================================================================================================
// STREAMING EXTRACTION: no size limit. Reads the saved bytes a chunk at a time and learns from ALL of it:
// Cooper diagnostics (standalone or in Bundle entries), next-page links, identifiers + namespaces (JSON and XML alike), resource references.
// Memory use is bounded by the largest single identifier/issue/link element, never by the response size.
// =====================================================================================================
const STR_KEEP = 1 << 20;
const CAPTURE_KEYS = new Set(['identifier', 'issue', 'link']);
const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '/': '/', '"': '"', '\\': '\\' };
class JsonTokenizer {
  constructor(h) { this.h = h; this.types = []; this.expectKey = false; this.mode = 0; this.parts = []; this.slen = 0; this.isKey = false; this.uni = ''; this.lit = ''; }
  _add(s) { if (this.slen < STR_KEEP) this.parts.push(s); this.slen += s.length; }
  _endString() {
    const v = this.parts.join('');
    const big = this.slen > STR_KEEP, len = this.slen;
    this.parts = []; this.slen = 0;
    if (this.isKey) this.h.key(v); else this.h.val(v, big ? len : 0);
  }
  _endLit() {
    const t = this.lit; this.lit = '';
    this.h.val(t === 'true' ? true : t === 'false' ? false : t === 'null' ? null : Number(t), 0);
  }
  write(s) {
    const n = s.length;
    let i = 0;
    while (i < n) {
      if (this.mode === 1) {
        let j = i;
        for (; j < n; j++) { const c = s.charCodeAt(j); if (c === 34 || c === 92) break; }
        if (j > i) this._add(s.slice(i, j));
        if (j >= n) break;
        if (s.charCodeAt(j) === 34) { this._endString(); this.mode = 0; } else this.mode = 2;
        i = j + 1; continue;
      }
      if (this.mode === 2) {
        const ch = s[i++];
        if (ch === 'u') { this.mode = 3; this.uni = ''; } else { this._add(ESC[ch] ?? ch); this.mode = 1; }
        continue;
      }
      if (this.mode === 3) {
        this.uni += s[i++];
        if (this.uni.length === 4) { this._add(String.fromCharCode(parseInt(this.uni, 16) || 63)); this.mode = 1; }
        continue;
      }
      if (this.mode === 4) {
        const c = s.charCodeAt(i);
        if (c === 44 || c === 125 || c === 93 || c === 32 || c === 10 || c === 13 || c === 9) { this._endLit(); this.mode = 0; } else { this.lit += s[i++]; }
        continue;
      }
      const c = s.charCodeAt(i++);
      if (c === 32 || c === 10 || c === 13 || c === 9 || c === 0xfeff) continue;
      if (c === 34) { this.isKey = this.expectKey && this.types[this.types.length - 1] === 'o'; this.mode = 1; }
      else if (c === 123) { this.h.obj(); this.types.push('o'); this.expectKey = true; }
      else if (c === 91) { this.h.arr(); this.types.push('a'); this.expectKey = false; }
      else if (c === 125 || c === 93) { this.types.pop(); this.h.close(); this.expectKey = false; }
      else if (c === 44) this.expectKey = this.types[this.types.length - 1] === 'o';
      else if (c === 58) this.expectKey = false;
      else { this.mode = 4; this.lit = s[i - 1]; }
    }
  }
  end() { if (this.mode === 4) this._endLit(); }
}
class JsonBuilder {
  constructor() { this.stack = []; this.root = undefined; this.key = null; this.done = false; }
  _put(v) { const t = this.stack[this.stack.length - 1]; if (!t) this.root = v; else if (Array.isArray(t)) t.push(v); else t[this.key] = v; }
  open(a) { const v = a ? [] : {}; this._put(v); this.stack.push(v); this.key = null; }
  close() { this.stack.pop(); if (!this.stack.length) this.done = true; }
  val(v) { this._put(v); if (!this.stack.length) this.done = true; }
}
class JsonCollector {
  constructor(sink) { this.sink = sink; this.stack = []; this.k = null; this.cap = null; }
  key(k) { if (this.cap) this.cap.b.key = k; else this.k = k; }
  obj() { this._open(false); }
  arr() { this._open(true); }
  _path() { return '$' + this.stack.map((f) => (f.key ? '.' + f.key : '[]')).join(''); }
  _open(isArr) {
    if (this.cap) { this.cap.b.open(isArr); return; }
    const k = this.k; this.k = null;
    const parent = this.stack[this.stack.length - 1];
    if (parent && parent.o && CAPTURE_KEYS.has(k)) { this.cap = { b: new JsonBuilder(), frame: parent, name: k }; this.cap.b.open(isArr); return; }
    this.stack.push({ o: !isArr, key: k, rt: null, typeStr: null, pending: null, depth: this.stack.length });
  }
  close() {
    if (this.cap) {
      this.cap.b.close();
      if (this.cap.b.done) { const f = this.cap.frame; (f.pending ||= {})[this.cap.name] = this.cap.b.root; this.cap = null; }
      return;
    }
    const f = this.stack.pop();
    if (f && f.o) this._finalize(f);
  }
  val(v, big) {
    if (this.cap) { this.cap.b.val(v); if (this.cap.b.done) { const f = this.cap.frame; (f.pending ||= {})[this.cap.name] = this.cap.b.root; this.cap = null; } return; }
    const k = this.k; this.k = null;
    const top = this.stack[this.stack.length - 1];
    if (!top || !top.o || k == null) return;
    if (big) { this.sink.big(k, big, this._path()); return; }
    if (typeof v !== 'string') return;
    if (k === 'resourceType') top.rt = v;
    else if (k === 'type') top.typeStr = v;
    else if (k === 'reference' || k === 'fullUrl') this.sink.ref(k, v, this._path() + '.' + k);
  }
  _finalize(f) {
    const rt = f.rt, pend = f.pending;
    if (pend) {
      if (pend.identifier) {
        const owner = rt || (f.typeStr && /^[A-Z][A-Za-z]+$/.test(f.typeStr) ? f.typeStr : null);
        const path = this._path() + '.identifier';
        if (owner) for (const id of [].concat(pend.identifier)) if (id && typeof id.system === 'string' && typeof id.value === 'string' && id.system && id.value) this.sink.identifier({ resourceType: owner, value: id.value, system: id.system, use: id.use || null, path });
      }
      if (pend.issue && rt === 'OperationOutcome') for (const i of [].concat(pend.issue)) this.sink.issue(i);
      if (pend.link && rt === 'Bundle' && f.depth === 0) for (const l of [].concat(pend.link)) this.sink.link(l);
    }
    if (rt && rt !== 'Bundle' && rt !== 'OperationOutcome') this.sink.record();
  }
}
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const XML_MAX_TAG = 256 * 1024 * 1024;
class XmlTokenizer {
  constructor(h) { this.h = h; this.buf = ''; }
  write(s) {
    this.buf += s;
    const b = this.buf;
    let pos = 0;
    for (;;) {
      const lt = b.indexOf('<', pos);
      if (lt < 0) { pos = b.length; break; }
      let end;
      if (b.startsWith('<!--', lt)) { end = b.indexOf('-->', lt); if (end < 0) { pos = lt; break; } pos = end + 3; continue; }
      if (b.startsWith('<![CDATA[', lt)) { end = b.indexOf(']]>', lt); if (end < 0) { pos = lt; break; } pos = end + 3; continue; }
      if (b.startsWith('<?', lt)) { end = b.indexOf('?>', lt); if (end < 0) { pos = lt; break; } pos = end + 2; continue; }
      if (b.startsWith('<!', lt)) { end = b.indexOf('>', lt); if (end < 0) { pos = lt; break; } pos = end + 1; continue; }
      let q = 0, j = lt + 1;
      for (; j < b.length; j++) { const c = b.charCodeAt(j); if (q) { if (c === q) q = 0; } else if (c === 34 || c === 39) q = c; else if (c === 62) break; }
      if (j >= b.length) { pos = lt; break; }
      this._tag(b.slice(lt + 1, j));
      pos = j + 1;
    }
    this.buf = b.slice(pos);
    if (this.buf.length > XML_MAX_TAG) throw Error('XML element larger than ' + XML_MAX_TAG + ' bytes');
  }
  _tag(t) {
    if (t.charCodeAt(0) === 47) { this.h.end(t.slice(1).trim().replace(/^.*:/, '')); return; }
    const self = t.charCodeAt(t.length - 1) === 47;
    if (self) t = t.slice(0, -1);
    const m = t.match(/^[^\s/]+/);
    if (!m) return;
    const name = m[0].replace(/^.*:/, '');
    const attrs = {};
    const re = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a;
    const rest = t.slice(m[0].length);
    while ((a = re.exec(rest))) attrs[a[1].replace(/^.*:/, '') === 'xmlns' ? 'xmlns' : a[1]] = unesc(a[2] ?? a[3] ?? '');
    this.h.start(name, attrs);
    if (self) this.h.end(name);
  }
  end() {}
}
function xmlNode(name, attrs) { return { n: name, v: attrs.value, k: [] }; }
const xk = (n, name) => n.k.filter((c) => c.n === name);
const x1 = (n, name) => n.k.find((c) => c.n === name);
function xmlIssue(n) {
  const dt = x1(n, 'details');
  return { severity: x1(n, 'severity')?.v, code: x1(n, 'code')?.v, diagnostics: x1(n, 'diagnostics')?.v,
    details: dt ? { text: x1(dt, 'text')?.v, coding: xk(dt, 'coding').map((g) => ({ system: x1(g, 'system')?.v, code: x1(g, 'code')?.v, display: x1(g, 'display')?.v })) } : undefined,
    expression: xk(n, 'expression').map((e) => e.v), location: xk(n, 'location').map((e) => e.v) };
}
class XmlCollector {
  constructor(sink) { this.sink = sink; this.stack = []; this.cap = null; this.skip = 0; }
  _path() { return '/' + this.stack.map((f) => f.name).join('/'); }
  start(name, attrs) {
    if (this.skip) { this.skip++; return; }
    if (name === 'div' && /xhtml/i.test(attrs.xmlns || '')) { this.skip = 1; return; }
    if (this.cap) { const n = xmlNode(name, attrs); this.cap.stack[this.cap.stack.length - 1].k.push(n); this.cap.stack.push(n); return; }
    const parent = this.stack[this.stack.length - 1];
    if (parent && CAPTURE_KEYS.has(name)) { const n = xmlNode(name, attrs); this.cap = { stack: [n], root: n, frame: parent }; return; }
    const isRes = !parent || parent.name === 'resource' || parent.name === 'contained';
    if (parent && name === 'type' && attrs.value) parent.typeStr = attrs.value;
    if ((name === 'reference' || name === 'fullUrl') && attrs.value) this.sink.ref(name, attrs.value, this._path() + '/' + name);
    this.stack.push({ name, rt: isRes ? name : null, typeStr: null, pending: null, depth: this.stack.length });
  }
  end(name) {
    if (this.skip) { this.skip--; return; }
    if (this.cap) {
      this.cap.stack.pop();
      if (!this.cap.stack.length) { const f = this.cap.frame; (f.pending ||= {})[this.cap.root.n] ||= []; f.pending[this.cap.root.n].push(this.cap.root); this.cap = null; }
      return;
    }
    const f = this.stack.pop();
    if (!f) return;
    const rt = f.rt, pend = f.pending;
    if (pend) {
      if (pend.identifier) {
        const owner = rt || (f.typeStr && /^[A-Z][A-Za-z]+$/.test(f.typeStr) ? f.typeStr : null);
        const path = this._path() + '/' + f.name + '/identifier';
        if (owner) for (const n of pend.identifier) { const system = x1(n, 'system')?.v, value = x1(n, 'value')?.v; if (system && value) this.sink.identifier({ resourceType: owner, value, system, use: x1(n, 'use')?.v || null, path }); }
      }
      if (pend.issue && rt === 'OperationOutcome') for (const n of pend.issue) this.sink.issue(xmlIssue(n));
      if (pend.link && rt === 'Bundle' && f.depth === 0) for (const n of pend.link) this.sink.link({ relation: x1(n, 'relation')?.v, url: x1(n, 'url')?.v });
    }
    if (rt && rt !== 'Bundle' && rt !== 'OperationOutcome') this.sink.record();
  }
}
class Sink {
  constructor(o) { this.o = o; this.issues = new Map(); this.links = []; this.refs = []; this.identBuf = []; this.identTotal = 0; this.records = 0; this.warning = false; this.identAll = []; }
  issue(i) {
    if (/^(warning|error|fatal)$/i.test(i.severity || '')) this.warning = true;
    const key = [i.severity, i.code, i.diagnostics, (i.details?.coding || []).map((c) => c.code).join(','), (i.expression || []).join(',')].join('|');
    const e = this.issues.get(key);
    if (e) e.__count++; else this.issues.set(key, { ...i, __count: 1 });
  }
  identifier(x) { this.identBuf.push(x); this.identTotal++; if (this.o.collectIdentifiers) this.identAll.push(x); }
  link(l) { this.links.push(l); }
  ref(kind, value, path) { if (this.o.collectRefs) this.refs.push({ kind, value, path }); }
  record() { this.records++; }
}
Sink.prototype.big = function (k, len, path) { (this._big ||= []).push({ key: k, chars: len, path }); };
// iterable yields Uint8Array chunks. opts: { onIdentifiers(batch) async, collectRefs, collectIdentifiers, batch }
export async function peekStream(iter, contentType, sourceURL, base, opts = {}) {
  const out = { next: [], warning: false, json: false, issues: [], identifiers: 0, records: 0, refs: [], bigStrings: [], error: null, learnError: null, identifierList: [] };
  const sink = new Sink(opts);
  const BATCH = opts.batch || 2000;
  const dec = new TextDecoder('utf-8');
  const ct = String(contentType || '').toLowerCase();
  let tok = null, head = '';
  const flush = async (force) => {
    while (sink.identBuf.length >= (force ? 1 : BATCH)) {
      const b = sink.identBuf.splice(0, BATCH);
      if (opts.onIdentifiers) { try { await opts.onIdentifiers(b); } catch (e) { out.learnError ||= String(e?.message || e); } }
    }
  };
  try {
    for await (const chunk of iter) {
      let s = dec.decode(chunk, { stream: true });
      if (!tok) {
        head += s;
        const t = head.replace(/^\ufeff/, '').trimStart();
        if (!t) continue;
        const fmt = /json/.test(ct) || t[0] === '{' || t[0] === '[' ? (/xml/.test(ct) && t[0] === '<' ? 'xml' : 'json') : (/xml/.test(ct) || t[0] === '<') && !/^<!doctype\s+html|^<html/i.test(t) ? 'xml' : null;
        if (!fmt) break;
        out.json = fmt === 'json';
        tok = fmt === 'json' ? new JsonTokenizer(new JsonCollector(sink)) : new XmlTokenizer(new XmlCollector(sink));
        s = head; head = '';
      }
      tok.write(s);
      if (sink.identBuf.length >= BATCH) await flush(false);
    }
    tok?.end();
  } catch (e) { out.error = String(e?.message || e); }
  await flush(true);
  out.issues = [...sink.issues.values()];
  out.warning = sink.warning;
  out.identifiers = sink.identTotal;
  out.records = sink.records;
  out.refs = sink.refs;
  out.bigStrings = sink._big || [];
  out.identifierList = sink.identAll;
  for (const l of sink.links) if (l && l.relation === 'next' && typeof l.url === 'string') { try { out.next.push({ url: resourceURL(l.url, sourceURL, base), path: out.json ? '$.link' : 'Bundle/link' }); } catch {} }
  return out;
}
export function formatOf(contentType, bytes) {
  const t = (contentType || '').toLowerCase();
  if (/json/.test(t)) return 'json';
  if (/xml/.test(t) && !/html/.test(t)) return 'xml';
  if (/html/.test(t)) return 'html';
  if (/^(image\/|application\/pdf|application\/octet-stream)/.test(t) && !bytes.length) return 'binary';
  let i = 0;
  while (i < bytes.length && bytes[i] <= 32) i++;
  const c = bytes[i];
  if (/^(image\/|application\/pdf)/.test(t)) return 'binary';
  if (c === 0x7b || c === 0x5b) return 'json';
  if (c === 0x3c) return /^<(!doctype html|html)/i.test(decoder.decode(bytes.subarray(i, i + 20))) ? 'html' : 'xml';
  return t.startsWith('text/') ? 'text' : 'binary';
}
function domParser() { return typeof DOMParser !== 'undefined' ? new DOMParser() : null; }
const xmlAttr = (e, n = 'value') => (e && e.hasAttribute && e.hasAttribute(n) ? e.getAttribute(n) : null);
const problem = (diag) => ({ severity: 'warning', discovery: true, diagnostics: diag });

// One pass over one document (no nested descent). Every failure to read something is returned as a discovery problem.
function scan(row, base, opts) {
  const refs = [], files = [], issues = [];
  let records = 0;
  const bytes = row.rawBytes || new Uint8Array(0);
  const source = row.responseURL || row.url || base;
  const mime = getHeader(row.headers, 'content-type');
  const fmt = formatOf(mime, bytes);
  function add(value, kind, path, m = '') {
    const r = { value, kind, path, mime: m, source: row.id, sourceURL: source };
    try { r.url = path.startsWith('markup.') ? new URL(value, source).href : resourceURL(value, source, base); }
    catch (e) { r.error = String(e.message); issues.push(problem('Could not resolve link "' + String(value).slice(0, 120) + '" at ' + path + ': ' + e.message)); }
    refs.push(r);
  }
  function embedded(data, m, path) {
    if (typeof data !== 'string') return;
    if (opts.refsOnly && !opts.embeddedDocs) return;
    const clean = data.replace(/\s/g, '');
    let b;
    try { b = bytesOf(clean); } catch (e) { issues.push(problem('Invalid base64 at ' + path + ': ' + e.message)); return; }
    files.push({ bytes: b, mime: detectMime(b, m), path, source: row.id });
  }
  function markup(t, p) {
    for (const m of t.matchAll(/\b(src|href|xlink:href)\s*=\s*["']([^"']+)["']/gi)) {
      const x = m[2].replace(/&amp;/g, '&');
      const path = 'markup.' + p + '.' + m[1];
      if (x.startsWith('data:')) {
        const d = x.match(/^data:([^;,]+);base64,(.*)$/s);
        if (d) embedded(d[2], d[1], path);
        else refs.push({ value: x, kind: 'inline data', source: row.id, path });
      } else if (!x.startsWith('#')) add(x, m[1].toLowerCase() === 'src' ? 'attachment' : 'markup link', path);
    }
  }
  if (fmt === 'json') {
    let j = null;
    try { j = JSON.parse(decoder.decode(bytes)); } catch (e) { if (bytes.length) issues.push(problem('Body is not valid JSON (' + e.message + '); original bytes are unchanged')); }
    if (j) {
      issues.push(...diagnostics(j));
      const stack = [[j, '$']];
      while (stack.length) {
        const [v, p] = stack.pop();
        if (!v || typeof v !== 'object') continue;
        if (v.resourceType && v.resourceType !== 'Bundle' && v.resourceType !== 'OperationOutcome') records++;
        if (typeof v.contentType === 'string' && typeof v.data === 'string') embedded(v.data, v.contentType, p + '.data');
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
          } else if (x && typeof x === 'object') stack.push([x, path]);
        }
      }
    }
  } else if (fmt === 'xml') {
    const parser = domParser();
    if (!parser) issues.push(problem('No XML reader is available in this environment; XML links could not be discovered'));
    else {
      const doc = parser.parseFromString(decoder.decode(bytes), 'application/xml');
      const root = doc.documentElement;
      if (!root || root.localName === 'parsererror' || doc.getElementsByTagName('parsererror').length) issues.push(problem('Body is not well-formed XML; original bytes are unchanged'));
      else {
        const walk = (e, path) => {
          const name = e.localName, val = xmlAttr(e), parent = e.parentElement, pn = parent?.localName;
          const kids = [...e.children];
          const sib = (n) => (parent ? [...parent.children].find((c) => c.localName === n) : null);
          if (name === 'issue' && pn === 'OperationOutcome') {
            const g = (n) => xmlAttr([...e.children].find((c) => c.localName === n));
            issues.push({ severity: g('severity'), code: g('code'), diagnostics: g('diagnostics') });
          }
          if (val != null) {
            if (name === 'reference') { if (val.startsWith('#') || val.startsWith('urn:')) refs.push({ value: val, kind: 'local reference', path, source: row.id }); else add(val, 'reference', path); }
            else if (name === 'fullUrl') add(val, 'fullUrl', path);
            else if (name === 'url') {
              const rel = pn === 'link' ? xmlAttr(sib('relation')) : null;
              const ct = sib('contentType') ? xmlAttr(sib('contentType')) : '';
              if (pn === 'link' && rel) add(val, rel === 'next' ? 'next' : 'bundle link', path);
              else if (ct || ['attachment', 'photo', 'valueAttachment'].includes(pn)) add(val, 'attachment', path, ct || (pn === 'photo' ? 'image/*' : ''));
              else if (/^https?:\/\//i.test(val)) add(val, 'other URL', path);
            } else if (name === 'data' && sib('contentType')) embedded(val, xmlAttr(sib('contentType')), path);
            else if (/^https?:\/\//i.test(val)) add(val, 'other URL', path);
          }
          if (name === 'div' && e.namespaceURI === 'http://www.w3.org/1999/xhtml') markup(new XMLSerializer().serializeToString(e), path);
          else {
            if ((pn === 'resource' || pn === 'contained' || e === root) && !['Bundle', 'OperationOutcome'].includes(name)) records++;
            const seen = {};
            for (const c of kids) {
              seen[c.localName] = (seen[c.localName] || 0) + 1;
              const multi = seen[c.localName] > 1 || kids.filter((k) => k.localName === c.localName).length > 1;
              walk(c, path + '/' + c.localName + (multi ? '[' + (seen[c.localName] - 1) + ']' : ''));
            }
          }
        };
        walk(root, root.localName);
      }
    }
  } else if (fmt === 'html') {
    markup(decoder.decode(bytes), '$body');
  }
  return { refs, files, issues, records, format: fmt };
}

// Read-only discovery for one response, including links inside documents Cooper embedded (HTML, XML/CDA, JSON, nested to any depth).
// opts.refsOnly: do not keep decoded attachment bytes (still descends into embedded documents to find their links).
export function inspect(row, base, opts = {}) {
  const top = scan(row, base, { ...opts, embeddedDocs: true });
  const refs = [...top.refs], issues = [...top.issues], files = [...top.files];
  let records = top.records;
  const notScanned = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const fmt = formatOf(f.mime, f.bytes);
    if (fmt === 'json' || fmt === 'xml' || fmt === 'html') {
      const sub = scan({ id: row.id, url: row.url, responseURL: row.responseURL, headers: { 'content-type': f.mime }, rawBytes: f.bytes }, base, { ...opts, embeddedDocs: true });
      const tag = 'embedded[' + f.path + ']→';
      for (const r of sub.refs) refs.push({ ...r, path: tag + r.path, embeddedIn: f.path });
      for (const x of sub.files) files.push({ ...x, path: tag + x.path });
      for (const x of sub.issues) issues.push({ ...x, diagnostics: '[in embedded document ' + f.path + '] ' + (x.diagnostics || '') });
      records += sub.records;
    } else if (fmt === 'binary' && !/^image\//i.test(f.mime)) notScanned.push({ path: f.path, mime: f.mime, bytes: f.bytes.length });
  }
  const keep = opts.refsOnly ? [] : files;
  return { refs, files: keep, issues, records, format: top.format, notScanned, embeddedCount: files.length };
}
export function peek(text, contentType, sourceURL, base) {
  const out = { next: [], warning: false, json: false, issues: [], identifiers: [] };
  const fmt = formatOf(contentType, new TextEncoder().encode(text.slice(0, 64)));
  try {
    if (fmt === 'json') {
      const j = JSON.parse(text);
      out.json = true;
      for (const l of j?.link || []) if (l && l.relation === 'next' && typeof l.url === 'string') out.next.push({ url: resourceURL(l.url, sourceURL, base), path: '$.link' });
      out.issues = diagnostics(j);
      out.identifiers = collectIdentifiers(j);
      out.warning = out.issues.some((i) => /^(warning|error|fatal)$/i.test(i.severity || ''));
    } else if (fmt === 'xml' && domParser()) {
      const doc = domParser().parseFromString(text, 'application/xml');
      const root = doc.documentElement;
      if (root && !doc.getElementsByTagName('parsererror').length) {
        for (const l of [...root.children].filter((c) => c.localName === 'link')) {
          const rel = [...l.children].find((c) => c.localName === 'relation'), url = [...l.children].find((c) => c.localName === 'url');
          if (rel && url && xmlAttr(rel) === 'next' && xmlAttr(url)) out.next.push({ url: resourceURL(xmlAttr(url), sourceURL, base), path: root.localName + '/link' });
        }
        out.issues = [...doc.getElementsByTagName('issue')].map((i) => {
          const k = (n) => [...i.children].find((c) => c.localName === n);
          const dt = k('details');
          return { severity: xmlAttr(k('severity')), code: xmlAttr(k('code')), diagnostics: xmlAttr(k('diagnostics')), details: { text: dt ? xmlAttr([...dt.children].find((c) => c.localName === 'text')) : null, coding: dt ? [...dt.children].filter((c) => c.localName === 'coding').map((g) => ({ code: xmlAttr([...g.children].find((c) => c.localName === 'code')) })) : [] }, expression: [...i.children].filter((c) => c.localName === 'expression').map((c) => xmlAttr(c)) };
        });
        out.warning = [...doc.getElementsByTagName('issue')].some((i) => /^(warning|error|fatal)$/i.test(xmlAttr([...i.children].find((c) => c.localName === 'severity')) || ''));
      }
    }
  } catch {}
  return out;
}
export const ANALYZE_MAX_BYTES = 64 * 1024 * 1024; // above this the full in-memory inspection is replaced by streaming extraction (nothing is skipped)
const BINARY_CT = /^(application\/pdf|image\/|audio\/|video\/)/i;
// PDFs/images are never decoded. Small responses get the full in-memory inspection; large ones are streamed.
export async function analyzeCapture(reader, c, base, opts = {}) {
  const headers = (await reader.getHeaders(c.capId)) || {};
  const ct = String(getHeader(headers, 'content-type') || '').split(';')[0].trim();
  if (BINARY_CT.test(ct)) return { refs: [], files: [], issues: [], records: 0, format: 'binary', notScanned: [{ path: '$', mime: ct, bytes: c.bytes }], embeddedCount: 0 };
  const max = opts.maxBytes ?? ANALYZE_MAX_BYTES;
  if (c.bytes > max && reader.iterResponse) {
    const source = c.responseURL || c.url || base;
    const sp = await peekStream(reader.iterResponse(c.capId), ct, source, base, { collectRefs: true });
    const refs = [], issues = [];
    for (const r of sp.refs) {
      const x = { value: r.value, kind: r.kind === 'reference' ? 'reference' : 'fullUrl', path: r.path, mime: null, source: c.capId, sourceURL: source };
      try { x.url = r.value.startsWith('#') ? undefined : resourceURL(r.value, source, base); if (!x.url) continue; } catch (e) { x.error = String(e.message); }
      refs.push(x);
    }
    for (const n of sp.next) refs.push({ value: n.url, kind: 'next bundle link', path: n.path, mime: null, source: c.capId, sourceURL: source, url: n.url });
    issues.push(...sp.issues);
    if (sp.error) issues.push({ severity: 'warning', discovery: true, diagnostics: 'Streaming read stopped early: ' + sp.error + ' (original bytes are unchanged)' });
    return { refs, files: [], issues, records: sp.records, format: sp.json ? 'json' : 'xml', streamed: true, embeddedCount: 0,
      notScanned: sp.bigStrings.map((b) => ({ path: b.path + '.' + b.key, mime: 'embedded text', bytes: b.chars })) };
  }
  const blob = await reader.getBlob(c.capId);
  if (!blob) throw Error('original bytes not found for ' + c.capId);
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  return inspect({ id: c.capId, url: c.url, responseURL: c.responseURL, headers, rawBytes, status: c.status }, base, opts);
}
