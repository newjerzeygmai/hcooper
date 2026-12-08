import { Sha256 } from './core.mjs';
// Storage. RAW store (requests, original response bytes, headers, logs) and ANALYSIS store are separate databases, one pair per run.
// The analyzer, viewers and exports get a READ-ONLY reader of the raw store: no write method, and only read-only IndexedDB transactions.
export const RAW_DB = 'hcooper-raw-v1';
export const ANALYSIS_DB = 'hcooper-analysis-v1';
export const RAW_STORES = ['requests', 'response_bytes', 'response_headers', 'capture_log', 'retry_log', 'recovery_bytes', 'integrity', 'meta'];
const KEYS = { requests: 'reqId', response_bytes: 'capId', response_headers: 'capId', capture_log: 'capId', retry_log: 'reqId', recovery_bytes: 'key', integrity: 'capId', meta: 'key' };
export const ANALYSIS_STORES = ['refs', 'occ', 'files', 'filedata', 'analyzed'];
const AKEYS = { refs: 'k', occ: null, files: 'id', filedata: 'id', analyzed: 'capId' };

function openIdb(name, version, stores, keys) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(Error('IndexedDB is not available in this browser'));
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of stores) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, keys[s] ? { keyPath: keys[s] } : { autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || Error('Could not open ' + name));
    req.onblocked = () => reject(Error('Database ' + name + ' is blocked by another tab'));
  });
}
function idbWrite(db, ops) {
  return new Promise((resolve, reject) => {
    if (!ops.length) return resolve(true);
    let tx;
    try { tx = db.transaction([...new Set(ops.map((o) => o[0]))], 'readwrite'); } catch (e) { return reject(e); }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || Error('IndexedDB write failed'));
    tx.onabort = () => reject(tx.error || Error('IndexedDB write aborted (browser storage may be full)'));
    try {
      for (const [s, op, v] of ops) {
        const os = tx.objectStore(s);
        if (op === 'put') os.put(v); else if (op === 'add') os.add(v); else if (op === 'delete') os.delete(v); else if (op === 'clear') os.clear();
      }
    } catch (e) { try { tx.abort(); } catch {} reject(e); }
  });
}
function idbRead(db, store, how, arg, count) {
  return new Promise((resolve, reject) => {
    try {
      const os = db.transaction(store, 'readonly').objectStore(store);
      const rq = how === 'get' ? os.get(arg) : how === 'keys' ? os.getAllKeys() : how === 'range' ? os.getAll(arg, count) : os.getAll();
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    } catch (e) { reject(e); }
  });
}
const pad8 = (n) => String(n).padStart(8, '0');
const chunkKey = (capId, seq) => capId + '|' + pad8(seq);

function makeReader(db, M) {
  const range = (p) => (db ? IDBKeyRange.bound(p, p + '\uffff') : { lower: p, upper: p + '\uffff' });
  const all = async (s) => (db ? idbRead(db, s, 'all') : [...M[s].values()]);
  const get = async (s, k) => (db ? idbRead(db, s, 'get', k) : M[s].get(k));
  async function* iterChunks(capId) {
    if (!db) {
      for (const c of [...M.recovery_bytes.values()].filter((x) => x.capId === capId).sort((x, y) => x.seq - y.seq)) yield c.bytes;
      return;
    }
    const hi = capId + '|\uffff';
    let lo = capId + '|', open = false;
    for (;;) {
      const rows = await idbRead(db, 'recovery_bytes', 'range', IDBKeyRange.bound(lo, hi, open, false), 8);
      for (const r of rows) yield r.bytes;
      if (rows.length < 8) return;
      lo = rows[rows.length - 1].key; open = true;
    }
  }
  return Object.freeze({
    readOnly: true,
    async loadAll() {
      const requests = await all('requests'), ops = await all('retry_log'), captures = await all('capture_log');
      const seqMeta = await get('meta', 'seq');
      return { requests, ops, captures, seq: Math.max(seqMeta?.value || 0, ...requests.map((r) => r.seq || 0), 0) };
    },
    // Newer captures are chunk records (no combined Blob); older ones carry a whole Blob. Both are readable here.
    async getBlob(capId) {
      const r = await get('response_bytes', capId);
      if (!r) return null;
      if (r.blob) return r.blob;
      if (!r.chunked) return null;
      const parts = [];
      for await (const c of iterChunks(capId)) parts.push(c);
      return new Blob(parts);
    },
    // Only the first maxBytes (for viewers): never assembles the whole response.
    async getPrefix(capId, maxBytes) {
      const r = await get('response_bytes', capId);
      if (r && r.blob) return r.blob.slice(0, maxBytes);
      const parts = []; let n = 0;
      for await (const c of iterChunks(capId)) { parts.push(c); n += c.length; if (n >= maxBytes) break; }
      return new Blob(parts).slice(0, maxBytes);
    },
    iterChunks,
    async *iterResponse(capId) {
      const r = await get('response_bytes', capId);
      if (r && r.blob) {
        const rs = r.blob.stream().getReader();
        for (;;) { const { done, value } = await rs.read(); if (done) return; yield value; }
      } else yield* iterChunks(capId);
    },
    async hashCapture(capId) {
      const h = new Sha256();
      let bytes = 0;
      for await (const p of this.iterResponse(capId)) { h.update(p); bytes += p.length; }
      return { sha256: h.hex(), bytes };
    },
    async getHeaders(capId) { const r = await get('response_headers', capId); return r ? r.headers : null; },
    async getChunks(capId) {
      const l = db ? await idbRead(db, 'recovery_bytes', 'range', range(capId + '|')) : [...M.recovery_bytes.values()].filter((c) => c.capId === capId);
      return l.sort((a, b) => a.seq - b.seq).map((c) => c.bytes);
    },
    async keys(s) { return db ? idbRead(db, s, 'keys') : [...M[s].keys()]; },
    getIntegrity: (capId) => get('integrity', capId),
    async getMeta(key) { const r = await get('meta', key); return r ? r.value : null; },
  });
}

export async function createRawStore({ memory = false, dbName = RAW_DB } = {}) {
  if (!memory && typeof indexedDB === 'undefined') throw Error('IndexedDB is not available in this browser');
  const M = Object.fromEntries(RAW_STORES.map((s) => [s, new Map()]));
  const db = memory ? null : await openIdb(dbName, 1, RAW_STORES, KEYS);
  const w = async (ops) => {
    if (db) return idbWrite(db, ops);
    for (const [s, op, v] of ops) {
      if (op === 'put') M[s].set(v[KEYS[s]], v);
      else if (op === 'delete') {
        if (v && typeof v === 'object' && 'lower' in v) { for (const k of [...M[s].keys()]) if (k >= v.lower && k <= v.upper) M[s].delete(k); } else M[s].delete(v);
      } else if (op === 'clear') M[s].clear();
    }
    return true;
  };
  const range = (p) => (db ? IDBKeyRange.bound(p, p + '\uffff') : { lower: p, upper: p + '\uffff' });
  const rd = makeReader(db, M);
  return {
    persistent: !!db,
    dbName,
    ...rd,
    async openReader() { return db ? makeReader(await openIdb(dbName, 1, RAW_STORES, KEYS), null) : makeReader(null, M); },
    putRequests: (items) => w([...items.flatMap((i) => [['requests', 'put', i.req], ['retry_log', 'put', i.op]]), ['meta', 'put', { key: 'seq', value: Math.max(...items.map((i) => i.req.seq)) }]]),
    putOp: (op) => w([['retry_log', 'put', op]]),
    putCapture: (cap, headers) => w([['capture_log', 'put', cap], ...(headers ? [['response_headers', 'put', { capId: cap.capId, headers }]] : [])]),
    putChunk: (capId, seq, bytes) => w([['recovery_bytes', 'put', { key: chunkKey(capId, seq), capId, seq, bytes }]]),
    finishCapture: (cap, blob) => (blob ? w([
      ['response_bytes', 'put', { capId: cap.capId, blob }],
      ['integrity', 'put', { capId: cap.capId, algorithm: 'SHA-256', sha256: cap.sha256, bytes: cap.bytes }],
      ['capture_log', 'put', cap],
      ['recovery_bytes', 'delete', range(cap.capId + '|')],
    ]) : w([
      ['response_bytes', 'put', { capId: cap.capId, chunked: true, chunkCount: cap.chunkCount, bytes: cap.bytes }],
      ['integrity', 'put', { capId: cap.capId, algorithm: 'SHA-256', sha256: cap.sha256, bytes: cap.bytes }],
      ['capture_log', 'put', cap],
    ])),
    putMeta: (key, value) => w([['meta', 'put', { key, value }]]),
  };
}

export async function createAnalysisStore({ memory = false, dbName = ANALYSIS_DB } = {}) {
  const mem = memory || typeof indexedDB === 'undefined';
  const M = Object.fromEntries(ANALYSIS_STORES.map((s) => [s, s === 'occ' ? [] : new Map()]));
  const db = mem ? null : await openIdb(dbName, 1, ANALYSIS_STORES, AKEYS);
  const w = async (ops) => {
    if (db) return idbWrite(db, ops);
    for (const [s, op, v] of ops) {
      if (s === 'occ') { if (op === 'add') M.occ.push(v); continue; }
      if (op === 'put') M[s].set(v[AKEYS[s]], v);
    }
    return true;
  };
  const all = async (s) => (db ? idbRead(db, s, 'all') : s === 'occ' ? [...M.occ] : [...M[s].values()]);
  return {
    persistent: !!db,
    loadRefs: () => all('refs'), loadOcc: () => all('occ'), loadFiles: () => all('files'), loadAnalyzed: () => all('analyzed'),
    write: w,
    async getFileBlob(id) { const r = db ? await idbRead(db, 'filedata', 'get', id) : M.filedata.get(id); return r ? r.blob : null; },
  };
}

// ---------------- KNOWLEDGE: survives across runs; every record points back to the original Cooper responses that support it ----------------
export const KNOWLEDGE_DB = 'hcooper-knowledge-v1';
const MAX_EVIDENCE = 5;
const mergeEvidence = (old, add) => { const all = [...(old || []), ...(add || [])]; return all.length <= MAX_EVIDENCE ? all : [...all.slice(0, 2), ...all.slice(-(MAX_EVIDENCE - 2))]; };
function openKnowledge(name) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(Error('IndexedDB is not available in this browser'));
    const rq = indexedDB.open(name, 1);
    rq.onupgradeneeded = () => {
      const db = rq.result;
      if (!db.objectStoreNames.contains('identifiers')) db.createObjectStore('identifiers', { keyPath: 'id' }).createIndex('value', 'value');
      if (!db.objectStoreNames.contains('facts')) db.createObjectStore('facts', { keyPath: 'id' }).createIndex('kind', 'kind');
    };
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error || Error('Could not open ' + name));
    rq.onblocked = () => reject(Error('Database ' + name + ' is blocked by another tab'));
  });
}
export async function createKnowledgeStore({ memory = false, dbName = KNOWLEDGE_DB } = {}) {
  const mem = memory || typeof indexedDB === 'undefined';
  const M = { identifiers: new Map(), facts: new Map() };
  const db = mem ? null : await openKnowledge(dbName);
  const upsert = (storeName, list) => {
    if (!list.length) return Promise.resolve(0);
    if (!db) { for (const [id, make] of list) M[storeName].set(id, make(M[storeName].get(id))); return Promise.resolve(list.length); }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const os = tx.objectStore(storeName);
      tx.oncomplete = () => resolve(list.length);
      tx.onerror = () => reject(tx.error || Error('knowledge write failed'));
      tx.onabort = () => reject(tx.error || Error('knowledge write aborted'));
      for (const [id, make] of list) { const g = os.get(id); g.onsuccess = () => os.put(make(g.result)); }
    });
  };
  const all = (storeName) => (db ? idbRead(db, storeName, 'all') : Promise.resolve([...M[storeName].values()]));
  const byKind = (kind) => (db ? new Promise((res, rej) => { const rq = db.transaction('facts', 'readonly').objectStore('facts').index('kind').getAll(kind); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); }) : Promise.resolve([...M.facts.values()].filter((f) => f.kind === kind)));
  return {
    persistent: !!db,
    async learnIdentifiers(list, ctx) {
      const seen = new Map();
      for (const x of list) seen.set([x.resourceType, ctx.apiVersion, x.system, x.value].join('|'), x);
      const ops = [...seen].map(([id, x]) => [id, (old) => ({
        id, kind: 'identifier', resourceType: x.resourceType, apiVersion: ctx.apiVersion, system: x.system, value: x.value, use: x.use || old?.use || null,
        verification: 'returned-by-cooper', count: (old?.count || 0) + 1, firstSeen: old?.firstSeen || ctx.at, lastSeen: ctx.at,
        evidence: mergeEvidence(old?.evidence, [{ rawDb: ctx.rawDb, capId: ctx.capId, reqId: ctx.reqId, path: x.path, at: ctx.at }]),
      })]);
      return upsert('identifiers', ops);
    },
    async lookupIdentifier(value, { resourceType, apiVersion } = {}) {
      const rows = db ? await new Promise((res, rej) => { const rq = db.transaction('identifiers', 'readonly').objectStore('identifiers').index('value').getAll(value); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); }) : [...M.identifiers.values()].filter((r) => r.value === value);
      return rows.filter((r) => (!resourceType || r.resourceType === resourceType) && (!apiVersion || r.apiVersion === apiVersion));
    },
    async learnFact({ kind, key, data = {}, evidence, at }) {
      const id = kind + '|' + key.join('|');
      return upsert('facts', [[id, (old) => ({ id, kind, key, data: { ...(old?.data || {}), ...data }, count: (old?.count || 0) + 1, firstSeen: old?.firstSeen || at, lastSeen: at, evidence: mergeEvidence(old?.evidence, evidence ? [evidence] : []) })]]);
    },
    // Reference documents (e.g. the error-advisory database) are stored whole, replacing any earlier copy.
    async putDocument(kind, key, doc) {
      const id = kind + '|' + key;
      return upsert('facts', [[id, () => ({ id, kind, key: [key], data: { doc }, count: 1, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), evidence: [] })]]);
    },
    async getDocument(kind) { return (await byKind(kind))[0]?.data?.doc || null; },
    // facts(kind) uses the kind index, so asking for one kind never reads the stored reference documents.
    async facts(kind) { return kind ? byKind(kind) : (await all('facts')).filter((f) => f.kind !== 'advisory-database'); },
    async identifiers() { return all('identifiers'); },
    async unsupportedParams(resourceType, apiVersion) {
      return new Set((await byKind('unsupported-param')).filter((f) => f.key[0] === resourceType && f.key[1] === apiVersion).map((f) => f.key[2]));
    },
  };
}
