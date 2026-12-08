// Self-contained, uncompressed ZIP writer (ZIP64 supported; ARM64-safe BigInt + uint32 math; no TAR).
const enc = new TextEncoder();
const table = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i >>> 0;
  for (let j = 0; j < 8; j++) c = (c & 1) ? ((0xedb88320 ^ (c >>> 1)) >>> 0) : (c >>> 1);
  return c >>> 0;
});
export function crc32(b) {
  let c = 0xffffffff >>> 0;
  for (const v of b) c = (table[(c ^ v) & 255] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}
const block = (n) => new Uint8Array(n);
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const U32 = 0xffffffffn;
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
export function makeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0n;
  let centralSize = 0n;
  let count = 0n;
  const d = new Date();
  const date = (((Math.max(1980, Math.min(2107, d.getFullYear())) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >>> 1) & 0x1f);
  for (const e of entries) {
    const name = enc.encode(sanitizeEntryName(e.name));
    const data = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    if (name.length > 65535) throw Error('ZIP format filename length exceeded: ' + e.name);
    const size = BigInt(data.byteLength);
    const big = size >= U32;
    const offBig = offset >= U32;
    const crc = crc32(data);
    const le = extra(big ? [size, size] : []);
    const ce = extra([...(big ? [size, size] : []), ...(offBig ? [offset] : [])]);
    const h = block(30);
    const v = view(h);
    const c = block(46);
    const w = view(c);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, big ? 45 : 20, true);
    v.setUint16(6, 0x0800, true);
    v.setUint16(10, time >>> 0, true);
    v.setUint16(12, date >>> 0, true);
    v.setUint32(14, crc, true);
    v.setUint32(18, big ? 0xffffffff : Number(size), true);
    v.setUint32(22, big ? 0xffffffff : Number(size), true);
    v.setUint16(26, name.length, true);
    v.setUint16(28, le.length, true);

    w.setUint32(0, 0x02014b50, true);
    w.setUint16(4, 45, true);
    w.setUint16(6, big || offBig ? 45 : 20, true);
    w.setUint16(8, 0x0800, true);
    w.setUint16(12, time >>> 0, true);
    w.setUint16(14, date >>> 0, true);
    w.setUint32(16, crc, true);
    w.setUint32(20, big ? 0xffffffff : Number(size), true);
    w.setUint32(24, big ? 0xffffffff : Number(size), true);
    w.setUint16(28, name.length, true);
    w.setUint16(30, ce.length, true);
    w.setUint32(42, offBig ? 0xffffffff : Number(offset), true);

    parts.push(h, name, le, data);
    central.push(c, name, ce);
    offset += BigInt(h.length + name.length + le.length) + size;
    centralSize += BigInt(c.length + name.length + ce.length);
    count++;
  }
  for (const p of central) parts.push(p);
  const zip64 = count >= 65535n || offset >= U32 || centralSize >= U32;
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
    v.setBigUint64(48, offset, true);
    w.setUint32(0, 0x07064b50, true);
    w.setBigUint64(8, offset + centralSize, true);
    w.setUint32(16, 1, true);
    parts.push(z, l);
  }
  const e = block(22);
  const v = view(e);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, Number(count >= 65535n ? 65535n : count), true);
  v.setUint16(10, Number(count >= 65535n ? 65535n : count), true);
  v.setUint32(12, Number(centralSize >= U32 ? U32 : centralSize), true);
  v.setUint32(16, Number(offset >= U32 ? U32 : offset), true);
  parts.push(e);
  return new Blob(parts, { type: 'application/zip' });
}
