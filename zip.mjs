// Streaming ZIP writer: lossless deflate (CompressionStream 'deflate-raw'), incremental CRC-32, ZIP64 records, data descriptors.
// Entry data: string, Uint8Array, Blob, async iterable, or a function returning an async iterable. No entry is held whole in memory.
const enc = new TextEncoder();
const table = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i >>> 0;
  for (let j = 0; j < 8; j++) c = (c & 1) ? ((0xedb88320 ^ (c >>> 1)) >>> 0) : (c >>> 1);
  return c >>> 0;
});
export class Crc32 {
  constructor() { this.c = 0xffffffff; }
  update(b) { let c = this.c; for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 255] ^ (c >>> 8); this.c = c >>> 0; return this; }
  digest() { return (this.c ^ 0xffffffff) >>> 0; }
}
export const crc32 = (b) => new Crc32().update(b).digest();
const block = (n) => new Uint8Array(n);
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const U32 = 0xffffffffn;
const ALREADY_COMPRESSED = /\.(jpe?g|png|gif|webp|zip|gz|7z|mp4)$/i;
function sanitizeEntryName(n) {
  return String(n || 'entry').replace(/^\/+/, '').replace(/\\/g, '/').replace(/\.\.\//g, '').replace(/[<>:"|?*\x00-\x1f]/g, '_');
}
function extra(values) {
  if (!values.length) return block(0);
  const b = block(4 + 8 * values.length);
  const v = view(b);
  v.setUint16(0, 1, true);
  v.setUint16(2, 8 * values.length, true);
  values.forEach((x, i) => v.setBigUint64(4 + i * 8, x, true));
  return b;
}
async function* pieces(data) {
  if (typeof data === 'function') data = data();
  if (typeof data === 'string') { yield enc.encode(data); return; }
  if (data instanceof Uint8Array) { yield data; return; }
  if (data instanceof ArrayBuffer) { yield new Uint8Array(data); return; }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    const r = data.stream().getReader();
    for (;;) { const { done, value } = await r.read(); if (done) return; yield value; }
  }
  if (data && (data[Symbol.asyncIterator] || data[Symbol.iterator])) {
    for await (const p of data) yield typeof p === 'string' ? enc.encode(p) : p;
    return;
  }
  throw Error('Unsupported ZIP entry data');
}
async function* deflate(src, tally) {
  const cs = new CompressionStream('deflate-raw');
  const w = cs.writable.getWriter();
  const pump = (async () => {
    try { for await (const p of src) { tally(p); await w.write(p); } await w.close(); }
    catch (e) { try { await w.abort(e); } catch {} throw e; }
  })().catch((e) => e || Error('compression failed'));
  const r = cs.readable.getReader();
  for (;;) { const { done, value } = await r.read(); if (done) break; yield value; }
  const err = await pump;
  if (err) throw err;
}
export async function* zipGen(entries, stats = {}) {
  const central = [];
  let offset = 0n, centralSize = 0n, count = 0n;
  const d = new Date();
  const date = (((Math.max(1980, Math.min(2107, d.getFullYear())) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >>> 1) & 0x1f);
  for await (const e of entries) {
    const name = enc.encode(sanitizeEntryName(e.name));
    if (name.length > 65535) throw Error('ZIP format filename length exceeded: ' + e.name);
    const useDeflate = (e.compress ?? !ALREADY_COMPRESSED.test(String(e.name))) && typeof CompressionStream !== 'undefined';
    const method = useDeflate ? 8 : 0;
    const entryOffset = offset;
    const le = extra([0n, 0n]);
    const h = block(30);
    const v = view(h);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 45, true);
    v.setUint16(6, 0x0808, true);
    v.setUint16(8, method, true);
    v.setUint16(10, time >>> 0, true);
    v.setUint16(12, date >>> 0, true);
    v.setUint32(18, 0xffffffff, true);
    v.setUint32(22, 0xffffffff, true);
    v.setUint16(26, name.length, true);
    v.setUint16(28, le.length, true);
    yield h; yield name; yield le;
    offset += BigInt(h.length + name.length + le.length);
    const crc = new Crc32();
    let usize = 0n, csize = 0n;
    const tally = (p) => { crc.update(p); usize += BigInt(p.length); };
    const src = pieces(e.data);
    if (useDeflate) { for await (const p of deflate(src, tally)) { csize += BigInt(p.length); yield p; } }
    else { for await (const p of src) { tally(p); csize += BigInt(p.length); yield p; } }
    const crcv = crc.digest();
    const dd = block(24);
    const dv = view(dd);
    dv.setUint32(0, 0x08074b50, true);
    dv.setUint32(4, crcv, true);
    dv.setBigUint64(8, csize, true);
    dv.setBigUint64(16, usize, true);
    yield dd;
    offset += csize + 24n;
    const big = usize >= U32 || csize >= U32;
    const offBig = entryOffset >= U32;
    const ce = extra([...(big ? [usize, csize] : []), ...(offBig ? [entryOffset] : [])]);
    const c = block(46);
    const w = view(c);
    w.setUint32(0, 0x02014b50, true);
    w.setUint16(4, 45, true);
    w.setUint16(6, 45, true);
    w.setUint16(8, 0x0808, true);
    w.setUint16(10, method, true);
    w.setUint16(12, time >>> 0, true);
    w.setUint16(14, date >>> 0, true);
    w.setUint32(16, crcv, true);
    w.setUint32(20, big ? 0xffffffff : Number(csize), true);
    w.setUint32(24, big ? 0xffffffff : Number(usize), true);
    w.setUint16(28, name.length, true);
    w.setUint16(30, ce.length, true);
    w.setUint32(42, offBig ? 0xffffffff : Number(entryOffset), true);
    central.push(c, name, ce);
    centralSize += BigInt(c.length + name.length + ce.length);
    count++;
  }
  const cdOffset = offset;
  for (const p of central) yield p;
  const zip64 = count >= 65535n || cdOffset >= U32 || centralSize >= U32;
  if (zip64) {
    const z = block(56);
    const v = view(z);
    const l = block(20);
    const w = view(l);
    v.setUint32(0, 0x06064b50, true);
    v.setBigUint64(4, 44n, true);
    v.setUint16(12, 45, true);
    v.setUint16(14, 45, true);
    v.setBigUint64(24, count, true);
    v.setBigUint64(32, count, true);
    v.setBigUint64(40, centralSize, true);
    v.setBigUint64(48, cdOffset, true);
    w.setUint32(0, 0x07064b50, true);
    w.setBigUint64(8, cdOffset + centralSize, true);
    w.setUint32(16, 1, true);
    yield z; yield l;
  }
  const e = block(22);
  const v = view(e);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, Number(count >= 65535n ? 65535n : count), true);
  v.setUint16(10, Number(count >= 65535n ? 65535n : count), true);
  v.setUint32(12, Number(centralSize >= U32 ? U32 : centralSize), true);
  v.setUint32(16, Number(cdOffset >= U32 ? U32 : cdOffset), true);
  yield e;
  stats.entries = Number(count);
}
export async function makeZip(entries) {
  const parts = [];
  for await (const p of zipGen(entries)) parts.push(p);
  return new Blob(parts, { type: 'application/zip' });
}

// ---- reading a ZIP saved earlier (stored or deflated entries, ZIP64 aware) ----
export async function readZip(file) {
  const size = file.size;
  const tailLen = Math.min(size, 66000);
  const tail = new Uint8Array(await file.slice(size - tailLen, size).arrayBuffer());
  const tv = new DataView(tail.buffer);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw Error('Not a ZIP file (no end-of-directory record): ' + (file.name || ''));
  let count = tv.getUint16(e + 10, true), cdSize = tv.getUint32(e + 12, true), cdOff = tv.getUint32(e + 16, true);
  if ((cdOff === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) && e >= 20 && tv.getUint32(e - 20, true) === 0x07064b50) {
    const z64Off = Number(tv.getBigUint64(e - 12, true));
    const z = new DataView(await file.slice(z64Off, z64Off + 56).arrayBuffer());
    count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
  }
  const cd = new Uint8Array(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dv = new DataView(cd.buffer);
  const dec = new TextDecoder();
  const out = new Map();
  let p = 0;
  while (p + 46 <= cd.length && dv.getUint32(p, true) === 0x02014b50) {
    const method = dv.getUint16(p + 10, true);
    let comp = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true), off = dv.getUint32(p + 42, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nl));
    let x = p + 46 + nl;
    const xend = x + xl;
    while (x + 4 <= xend) {
      const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(dv.getBigUint64(q, true)); q += 8; }
        if (comp === 0xffffffff) { comp = Number(dv.getBigUint64(q, true)); q += 8; }
        if (off === 0xffffffff) { off = Number(dv.getBigUint64(q, true)); q += 8; }
      }
      x += 4 + len;
    }
    if (!name.endsWith('/')) out.set(name, { name, method, comp, size: usize, off, file });
    p += 46 + nl + xl + cl;
  }
  return out;
}
export async function zipEntryBlob(entry) {
  const lh = new DataView(await entry.file.slice(entry.off, entry.off + 30).arrayBuffer());
  const start = entry.off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  const data = entry.file.slice(start, start + entry.comp);
  if (entry.method === 0) return new Blob([data]);
  if (entry.method === 8 && typeof DecompressionStream !== 'undefined') return new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
  throw Error('Unsupported ZIP compression method ' + entry.method + ' for ' + entry.name);
}
