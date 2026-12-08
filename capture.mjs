// HCooper capture engine.  ASK -> RECEIVE -> SAVE -> VERIFY.
// It never parses, re-encodes or annotates Cooper's response. Original bytes go to the raw store untouched.
import { now, expand, resolve, pad, retryAfterMs, sleepMs, sha256Hex, extFor, getHeader } from './core.mjs';

export const TIMEOUTS = { headerMs: 120000, idleMs: 120000 };
export const BACKOFF = [5000, 10000, 30000, 60000, 120000, 300000];
export const MAX_WARNING_ATTEMPTS = 4;
export const RETRY_STATES = new Set(['STALLED', 'PARTIAL', 'RETRY_PENDING', '429_THROTTLED', '200_WARNING']);
export const UNFINISHED = new Set(['QUEUED', 'RECEIVING', 'PARTIAL', 'STALLED', 'RETRY_PENDING', '429_THROTTLED', '401_UNAUTHORIZED', '200_WARNING']);
export const reqIdOf = (seq) => pad(seq, 6);
export const capIdOf = (reqId, attempt) => reqId + '-' + pad(attempt, 3);

function outcomeOf(status, bytes) {
  if (status === 400) return '400_INVALID';
  if (status === 403) return '403_DENIED';
  if (status >= 400) return status + '_CLIENT_ERROR';
  if (status >= 300) return 'HTTP_' + status;
  if (!bytes) return '200_EMPTY';
  return String(status);
}

// timeouts {headerMs, idleMs}, backoff [ms...], maxWarningAttempts are all caller-configurable.
export async function runCapture({ plans = [], resume = [], items, settings, session, signal, store, hooks = {}, timeouts = {}, backoff = BACKOFF, maxWarningAttempts = MAX_WARNING_ATTEMPTS, autoRetry = false, noFetch = false, fetcher = fetch, nextSeq }) {
  const S = {};
  for (const k of ['putRequests', 'putOp', 'putCapture', 'putChunk', 'finishCapture']) {
    S[k] = async (...a) => { try { return await store[k](...a); } catch (err) { if (err && typeof err === 'object') err.fromStore = true; throw err; } };
  }
  const headerMs = timeouts.headerMs ?? TIMEOUTS.headerMs;
  const idleMs = timeouts.idleMs ?? TIMEOUTS.idleMs;
  const bo = backoff && backoff.length ? backoff : BACKOFF;
  const change = (item, phase, info) => hooks.onChange?.(item, phase, info);
  const queue = [];
  const retrying = new Set();
  const sessionOrigin = session?.base ? new URL(session.base).origin : '';
  const delayFor = (n) => bo[Math.min(Math.max(n, 1) - 1, bo.length - 1)];
  const record = (op, state, extra = {}) => { op.state = state; op.updatedAt = now(); Object.assign(op, extra); };
  const note = (op, entry) => { op.history.push({ at: now(), ...entry }); };

  function addRequest(x, parent = null, seen = new Set()) {
    const seq = nextSeq();
    const reqId = reqIdOf(seq);
    const req = {
      reqId, seq, parent, stage: x.stage || 'Regular', source: x.source || null, sourcePath: x.sourcePath || null,
      path: x.path, method: x.method || 'GET', headers: x.headers || null, body: x.body ?? null,
      accept: x.accept || settings.accept, variables: x.variables || {}, label: x.label || '', input: x.original || null, problem: x.problem || null, queuedAt: now(),
    };
    const op = { reqId, state: 'QUEUED', attemptCount: 0, history: [], updatedAt: now() };
    const item = { req, op, caps: [] };
    items.push(item);
    const e = { item, x, seen, todo: 'fetch' };
    queue.push(e);
    change(item, 'queued');
    return item;
  }
  function adopt(item) {
    const e = { item, x: item.req, seen: new Set(), todo: null };
    const { op } = item;
    if (RETRY_STATES.has(op.state)) {
      if (!(op.state === '429_THROTTLED' && op.nextRetryAt > Date.now())) op.nextRetryAt = 0;
      retrying.add(e);
    } else e.todo = 'fetch';
    queue.push(e);
  }
  async function scheduleRetry(e, retryAfter) {
    const { op } = e.item;
    op.nextRetryAt = Date.now() + (retryAfter != null ? retryAfter : delayFor(op.attemptCount));
    e.todo = null;
    retrying.add(e);
    await S.putOp(op);
    change(e.item, 'retry');
  }
  async function settle(e, state, extra) {
    const { op } = e.item;
    record(op, state, extra);
    if (!UNFINISHED.has(state)) op.finishedAt = now();
    await S.putOp(op);
    change(e.item, 'state');
  }

  async function attempt(e) {
    const { item } = e;
    const { req, op } = item;
    if (req.problem || !String(req.path || '').trim()) {
      const msg = req.problem || 'Empty request path';
      note(op, { attempt: op.attemptCount, state: 'INVALID_REQUEST', error: msg });
      return settle(e, 'INVALID_REQUEST', { error: msg });
    }
    const n = op.attemptCount + 1;
    op.attemptCount = n;
    delete op.nextRetryAt;
    let url;
    try {
      url = resolve(expand(req.path, { patient: session?.patient, ...req.variables }), settings.base);
      if (req.parent && !e.seenAdded) {
        if (e.seen.has(url)) throw Error('Repeated pagination URL in same chain (cycle)');
        e.seen.add(url);
        e.seenAdded = true;
      }
    } catch (err) {
      note(op, { attempt: n, state: 'INVALID_REQUEST', error: String(err.message || err) });
      return settle(e, 'INVALID_REQUEST', { error: String(err.message || err) });
    }
    const h = { Accept: req.accept };
    if (req.headers && typeof req.headers === 'object') for (const [k, v] of Object.entries(req.headers)) h[k] = String(v);
    const same = Boolean(session?.access && sessionOrigin && new URL(url).origin === sessionOrigin);
    if (same && session.expires && Date.now() >= session.expires) {
      note(op, { attempt: n, state: '401_UNAUTHORIZED', error: 'session token expired' });
      return settle(e, '401_UNAUTHORIZED', { error: 'Session token expired; reconnect, then Resume' });
    }
    if (same) h.Authorization = 'Bearer ' + session.access;
    const method = (req.method || 'GET').toUpperCase();
    const opts = { method, headers: h, redirect: 'follow', cache: 'no-store' };
    if (req.body != null && method !== 'GET' && method !== 'HEAD') {
      opts.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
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
    const sentAt = now();
    record(op, 'RECEIVING', { lastUrl: url });
    await S.putOp(op);
    change(item, 'sent');

    let r;
    try {
      arm(headerMs, 'header-timeout');
      r = await fetcher(url, opts);
    } catch (err) {
      cleanup();
      note(op, { attempt: n, state: reason || 'network', error: String(err?.message || err), url });
      if (reason === 'user') return settle(e, 'QUEUED');
      record(op, reason === 'header-timeout' ? 'STALLED' : 'RETRY_PENDING', { error: String(err?.message || err) });
      return scheduleRetry(e, null);
    }
    const capId = capIdOf(req.reqId, n);
    const headers = Object.fromEntries(r.headers.entries());
    const cap = { capId, reqId: req.reqId, attempt: n, url, method, sentAt, receivedAt: now(), status: r.status, statusText: r.statusText, responseURL: r.url || url, redirected: !!r.redirected, ext: extFor(headers['content-type']), complete: false, bytes: 0 };
    await S.putCapture(cap, headers);
    item.caps.push(cap);
    arm(idleMs, 'idle-timeout');
    const chunks = [];
    let size = 0, seq = 0, err = null;
    try {
      if (r.body && typeof r.body.getReader === 'function') {
        const reader = r.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            chunks.push(value); size += value.length;
            await S.putChunk(capId, seq++, value);
          }
          arm(idleMs, 'idle-timeout');
        }
      } else if (typeof r.arrayBuffer === 'function') {
        const ab = new Uint8Array(await r.arrayBuffer());
        if (ab.length) { chunks.push(ab); size = ab.length; await S.putChunk(capId, seq++, ab); }
      }
    } catch (e2) {
      if (e2 && e2.fromStore) { cleanup(); throw e2; }
      err = e2;
    }
    cleanup();
    if (err) {
      cap.bytes = size;
      cap.reason = reason || 'network';
      cap.error = String(err?.message || err);
      cap.finishedAt = now();
      await S.putCapture(cap);
      note(op, { attempt: n, capId, state: cap.reason, error: cap.error, bytes: size });
      if (reason === 'user') return settle(e, 'PARTIAL', { error: cap.error });
      record(op, (reason === 'header-timeout' || reason === 'idle-timeout') ? 'STALLED' : (size > 0 ? 'PARTIAL' : 'RETRY_PENDING'), { error: cap.error });
      return scheduleRetry(e, null);
    }
    const blob = new Blob(chunks);
    chunks.length = 0;
    cap.bytes = blob.size;
    cap.complete = true;
    cap.finishedAt = now();
    try { cap.sha256 = blob.size <= 1.5e9 ? await sha256Hex(blob) : null; } catch { cap.sha256 = null; }
    await S.finishCapture(cap, blob);
    change(item, 'captured', { cap });

    const st = cap.status;
    if (st === 429) { note(op, { attempt: n, capId, state: '429_THROTTLED' }); record(op, '429_THROTTLED'); return scheduleRetry(e, retryAfterMs(getHeader(headers, 'retry-after'))); }
    if (st === 401) { note(op, { attempt: n, capId, state: '401_UNAUTHORIZED' }); return settle(e, '401_UNAUTHORIZED', { error: 'HTTP 401: reconnect, then Resume' }); }
    if (st >= 500) { note(op, { attempt: n, capId, state: 'RETRY_PENDING', status: st }); record(op, 'RETRY_PENDING', { error: 'HTTP ' + st }); return scheduleRetry(e, null); }
    let warn = false;
    if (st >= 200 && st < 300 && cap.bytes > 0 && hooks.peek) {
      try {
        const p = await hooks.peek(blob, cap, headers);
        if (p) {
          warn = !!p.warning;
          if (settings.followNext && !op.nextFollowed && !signal?.aborted && p.next?.length) {
            const fresh = p.next.map((nx) => addRequest({ path: nx.url, stage: 'Next page', source: capId, sourcePath: nx.path, accept: req.accept }, req.reqId, e.seen));
            op.nextFollowed = true;
            await S.putRequests(fresh);
          }
        }
      } catch (pe) { note(op, { attempt: n, capId, state: 'peek-failed', error: String(pe?.message || pe) }); }
    }
    note(op, { attempt: n, capId, state: 'CAPTURED', status: st, bytes: cap.bytes });
    if (warn && n < maxWarningAttempts) { record(op, '200_WARNING', { error: 'server returned warning issues; capture kept, asking again' }); return scheduleRetry(e, null); }
    return settle(e, 'CAPTURED', { outcome: warn ? '200_WARNING_FINAL' : outcomeOf(st, cap.bytes), error: undefined });
  }

  const first = items.length;
  for (const x of plans) addRequest(typeof x === 'string' ? { path: x } : x);
  for (const it of resume) adopt(it);
  await S.putRequests(items.slice(first));

  let ptr = 0, fatal = null;
  for (;;) {
    if (signal?.aborted || noFetch) break;
    while (ptr < queue.length && !queue[ptr].todo) ptr++;
    let e = null;
    if (ptr < queue.length) e = queue[ptr];
    else if ((autoRetry || resume.length || plans.length === 0) && retrying.size) {
      const due = [...retrying].sort((a, b) => a.item.op.nextRetryAt - b.item.op.nextRetryAt)[0];
      const wait = due.item.op.nextRetryAt - Date.now();
      if (wait > 0) {
        await sleepMs(wait, signal, (left) => change(due.item, 'waiting', { left, pending: retrying.size }));
        if (signal?.aborted) break;
      }
      retrying.delete(due);
      due.todo = 'fetch';
      e = due;
    }
    if (!e) break;
    e.todo = null;
    try {
      await attempt(e);
    } catch (err) {
      if (err && err.fromStore) {
        e.item.op.error = 'STORAGE ERROR: ' + (err.message || err);
        if (e.item.op.state === 'RECEIVING') e.item.op.state = e.item.caps.length ? 'PARTIAL' : 'QUEUED';
        fatal = err;
        break;
      }
      record(e.item.op, 'RETRY_PENDING', { error: 'internal: ' + String(err?.message || err) });
      note(e.item.op, { state: 'internal-error', error: String(err?.message || err) });
      try { await scheduleRetry(e, null); } catch {}
    }
  }
  if (fatal) throw fatal;
  return items;
}
