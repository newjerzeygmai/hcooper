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
  const out = { next: [], warning: false, json: false };
  const fmt = formatOf(contentType, new TextEncoder().encode(text.slice(0, 64)));
  try {
    if (fmt === 'json') {
      const j = JSON.parse(text);
      out.json = true;
      for (const l of j?.link || []) if (l && l.relation === 'next' && typeof l.url === 'string') out.next.push({ url: resourceURL(l.url, sourceURL, base), path: '$.link' });
      out.warning = diagnostics(j).some((i) => /^(warning|error|fatal)$/i.test(i.severity || ''));
    } else if (fmt === 'xml' && domParser()) {
      const doc = domParser().parseFromString(text, 'application/xml');
      const root = doc.documentElement;
      if (root && !doc.getElementsByTagName('parsererror').length) {
        for (const l of [...root.children].filter((c) => c.localName === 'link')) {
          const rel = [...l.children].find((c) => c.localName === 'relation'), url = [...l.children].find((c) => c.localName === 'url');
          if (rel && url && xmlAttr(rel) === 'next' && xmlAttr(url)) out.next.push({ url: resourceURL(xmlAttr(url), sourceURL, base), path: root.localName + '/link' });
        }
        out.warning = [...doc.getElementsByTagName('issue')].some((i) => /^(warning|error|fatal)$/i.test(xmlAttr([...i.children].find((c) => c.localName === 'severity')) || ''));
      }
    }
  } catch {}
  return out;
}
export async function analyzeCapture(reader, c, base, opts = {}) {
  const blob = await reader.getBlob(c.capId);
  if (!blob) throw Error('original bytes not found for ' + c.capId);
  const headers = (await reader.getHeaders(c.capId)) || {};
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  return inspect({ id: c.capId, url: c.url, responseURL: c.responseURL, headers, rawBytes, status: c.status }, base, opts);
}
