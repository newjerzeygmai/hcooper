// HCooper core: request-side helpers only. Nothing here reads or alters Cooper response data.
export const VERSION = '2.6.0-raw-capture';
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
const SHA_K = new Uint32Array(64);
const SHA_H0 = new Uint32Array(8);
{
  const primes = [];
  for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
  const frac = (x) => Math.floor((x - Math.floor(x)) * 4294967296) >>> 0;
  primes.forEach((p, i) => { SHA_K[i] = frac(Math.cbrt(p)); if (i < 8) SHA_H0[i] = frac(Math.sqrt(p)); });
}
// Incremental SHA-256: update() with chunks, hex() once. Never needs the whole file in memory.
export class Sha256 {
  constructor() { this.h = Uint32Array.from(SHA_H0); this.buf = new Uint8Array(64); this.n = 0; this.len = 0; this.w = new Uint32Array(64); }
  _block(b, o) {
    const w = this.w, h = this.h;
    for (let i = 0; i < 16; i++, o += 4) w[i] = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], d = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((d >>> 17) | (d << 15)) ^ ((d >>> 19) | (d << 13)) ^ (d >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b1 = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b1) ^ (a & c) ^ (b1 & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b1; b1 = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b1; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  update(b) {
    this.len += b.length;
    let i = 0;
    if (this.n) {
      const t = Math.min(64 - this.n, b.length);
      this.buf.set(b.subarray(0, t), this.n); this.n += t; i = t;
      if (this.n === 64) { this._block(this.buf, 0); this.n = 0; }
    }
    for (; i + 64 <= b.length; i += 64) this._block(b, i);
    if (i < b.length) { this.buf.set(b.subarray(i), 0); this.n = b.length - i; }
    return this;
  }
  hex() {
    const bits = this.len * 8, hi = Math.floor(bits / 4294967296) >>> 0, lo = bits >>> 0;
    this.buf[this.n++] = 0x80;
    if (this.n > 56) { this.buf.fill(0, this.n); this._block(this.buf, 0); this.n = 0; }
    this.buf.fill(0, this.n, 56);
    for (let k = 0; k < 4; k++) { this.buf[56 + k] = (hi >>> (24 - 8 * k)) & 255; this.buf[60 + k] = (lo >>> (24 - 8 * k)) & 255; }
    this._block(this.buf, 0);
    return Array.from(this.h, (v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
  }
}
export async function sha256Iter(iter) {
  const h = new Sha256();
  let bytes = 0;
  for await (const p of iter) { h.update(p); bytes += p.length; }
  return { sha256: h.hex(), bytes };
}
export async function sha256Hex(blob) {
  return (await sha256Iter((async function* () {
    const r = blob.stream().getReader();
    for (;;) { const { done, value } = await r.read(); if (done) return; yield value; }
  })())).sha256;
}
export function apiVersionOf(base) {
  const seg = String(base || '').replace(/\/+$/, '').split('/').pop() || '';
  return /^(R\d+[A-Z]?|DSTU\d*|STU\d+)$/i.test(seg) ? seg.toUpperCase() : 'unknown';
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
