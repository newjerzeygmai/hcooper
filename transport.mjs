// transport.mjs — raw ask-and-record transport.
// Policy: response bodies are stored as the exact bytes received. Decoding
// happens only on copies, for display and search. Exported files are
// byte-for-byte identical to what Cooper returned. Nothing is truncated,
// rewritten, or filtered.

const EXT_MAP = {
  'application/json': '.json',
  'application/fhir+json': '.json',
  'application/xml': '.xml',
  'application/fhir+xml': '.xml',
  'text/xml': '.xml',
  'text/html': '.html',
  'application/xhtml+xml': '.html',
  'application/pdf': '.pdf',
  'application/rtf': '.rtf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/tiff': '.tif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'application/zip': '.zip',
};

export function extFor(contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!ct) return '.bin';
  if (EXT_MAP[ct]) return EXT_MAP[ct];
  if (ct.startsWith('text/')) return '.txt';
  if (ct.endsWith('+json') || ct === 'json') return '.json';
  if (ct.endsWith('+xml') || ct === 'xml') return '.xml';
  if (ct.startsWith('image/')) return '.' + ct.slice('image/'.length);
  return '.bin';
}

export function slug(s) {
  return String(s || 'response').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'response';
}

export function buildFilename(entry) {
  const base = String(entry.number ?? 0).padStart(4, '0') + '-' + slug(entry.label ?? entry.url ?? 'response');
  return base + (entry.partial ? '.partial' : '') + extFor(entry.contentType);
}

const now = () => new Date().toISOString();

export async function ask(spec) {
  const entry = {
    number: spec.number,
    question: spec.question,
    label: spec.label ?? null,
    phase: spec.phase,
    accept: spec.accept ?? null,
    tag: spec.tag ?? null,
    warnings: spec.warnings || [],
    overrides: spec.overrides || [],
    ignoredFields: spec.ignoredFields || [],
    generated: spec.generated || false,
    source: spec.source ?? null,
    url: spec.url,
    createdAt: now(),
  };
  const headers = {};
  if (spec.accept) headers.Accept = spec.accept;
  if (spec.token) headers.Authorization = 'Bearer ' + spec.token;
  const chunks = [];
  let partial = false;
  try {
    entry.attemptedAt = now();
    const res = await fetch(spec.url, { method: spec.method || 'GET', headers, redirect: 'follow' });
    entry.receivedAt = now();
    entry.httpStatus = res.status;
    entry.statusText = res.statusText;
    entry.responseURL = res.url;
    entry.redirected = res.redirected;
    entry.headers = Object.fromEntries(res.headers.entries());
    entry.contentType = res.headers.get('content-type') || '';
    if (res.body && typeof res.body.getReader === 'function') {
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) chunks.push(value);
        }
      } catch (streamError) {
        partial = true;
        entry.streamError = String(streamError);
      }
    } else if (typeof res.arrayBuffer === 'function') {
      const ab = await res.arrayBuffer();
      chunks.push(new Uint8Array(ab));
    }
    entry.finishedAt = now();
    entry.bodyBytes = concatBytes(chunks);
    if (partial) entry.partial = true;
  } catch (err) {
    entry.finishedAt = now();
    entry.error = String(err);
    entry.bodyBytes = new Uint8Array(0);
  }
  entry.bodyFile = buildFilename(entry);
  return entry;
}

function concatBytes(chunks) {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
