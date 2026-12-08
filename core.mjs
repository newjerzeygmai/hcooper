// HCooper core: request-side helpers only. Nothing here reads or alters Cooper response data.
export const VERSION = '2.3.0-raw-capture';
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
export function getHeader(headers, name) {
  if (!headers) return '';
  if (name in headers) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}
export const pad = (n, w) => String(n).padStart(w, '0');
export function retryAfterMs(h) {
  if (!h) return null;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h);
  return Number.isNaN(d) ? null : Math.max(0, d - Date.now());
}
export function sleepMs(ms, signal, tick) {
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
export async function sha256Hex(blob) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const buf = await blob.arrayBuffer();
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (v) => v.toString(16).padStart(2, '0')).join('');
}
export function extFor(contentType = '') {
  const t = contentType.split(';')[0].trim().toLowerCase();
  if (/json/.test(t)) return 'json';
  if (/xml/.test(t)) return 'xml';
  if (t === 'application/pdf') return 'pdf';
  if (t === 'image/jpeg') return 'jpg';
  if (t.startsWith('image/')) return t.split('/')[1].replace(/[^a-z0-9]/g, '') || 'img';
  if (t === 'text/html') return 'html';
  if (t.startsWith('text/')) return 'txt';
  return 'bin';
}
