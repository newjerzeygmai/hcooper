// HCooper capture engine.  ASK -> RECEIVE -> SAVE -> VERIFY.
// It never parses, re-encodes or annotates Cooper's response. Original bytes go to the raw store untouched.
import { now, expand, resolve, pad, retryAfterMs, sleepMs, Sha256, extFor, getHeader, apiVersionOf } from './core.mjs';

export const TIMEOUTS = { headerMs: 120000, idleMs: 120000 };
export const BACKOFF = [5000, 10000, 30000, 60000, 120000, 300000];
export const MAX_WARNING_ATTEMPTS = 1; // retained for old callers; a warning never triggers another request
export const PEEK_MAX_BYTES = 64 * 1024 * 1024; // only the LEGACY in-memory peek hook is limited; hooks.peekStream has no size limit
export const RETRY_24H = 24 * 60 * 60 * 1000;
export const MAX_INLINE_WAIT_MS = 15 * 60 * 1000; // a retry further away than this is parked (saved with its eligibility time); the run finishes
export const RETRY_STATES = new Set(['STALLED', 'PARTIAL', 'RETRY_PENDING', '429_THROTTLED']);
export const UNFINISHED = new Set(['QUEUED', 'RECEIVING', 'PARTIAL', 'STALLED', 'RETRY_PENDING', '429_THROTTLED', '401_UNAUTHORIZED', '200_WARNING']);
export const reqIdOf = (seq) => pad(seq, 6);
export const capIdOf = (reqId, attempt) => reqId + '-' + pad(attempt, 3);


// ============ Cooper diagnostics ============
// Cooper's numeric code lives ONLY in issue[].details.coding[].code (standalone OperationOutcome, or entry[].resource.issue[] inside a Bundle).
// The general FHIR issue.code ("not-supported") is a different thing and is never read as a Cooper code.
const NUMERIC = /^\d{4,5}$/;
export function diagnosticFacts(issues) {
  const seen = new Map();
  for (const i of issues || []) {
    for (const cd of i?.details?.coding || []) {
      const code = String(cd?.code ?? '').trim();
      if (!NUMERIC.test(code)) continue;
      const message = String(i.diagnostics || i.details?.text || cd.display || '');
      const expression = (i.expression || []).map(String);
      const key = code + '|' + message + '|' + expression.join(',');
      if (!seen.has(key)) seen.set(key, { code, message, text: String(i.details?.text || ''), display: String(cd.display || ''), system: cd.system || null, severity: i.severity || null, issueCode: i.code || null, expression, location: i.location || [], count: 0 });
      seen.get(key).count += i.__count || 1;
    }
  }
  return [...seen.values()];
}
export const issueCodes = (issues) => [...new Set(diagnosticFacts(issues).map((f) => f.code))];

function parts(url, base) {
  try {
    const b = String(base || '').replace(/\/$/, '');
    const u = new URL(url);
    const rel = url.startsWith(b) ? u.href.slice(b.length + 1) : u.pathname.replace(/^\//, '');
    const path = rel.split('?')[0].split('/').filter(Boolean);
    return { u, resourceType: path[0] || null, instance: path.length === 2, params: [...new Set(u.searchParams.keys())] };
  } catch { return { u: null, resourceType: null, instance: false, params: [] }; }
}
const shapeNames = (params) => [...new Set(params.filter((n) => n !== 'patient'))].sort();
export const requestShape = (url, base) => { const p = parts(url, base); return (p.resourceType || '?') + '?' + shapeNames(p.params).join('&'); };
const jaccard = (a, b) => { const A = new Set(a), B = new Set(b); const i = [...A].filter((x) => B.has(x)).length; const u = new Set([...A, ...B]).size; return u ? i / u : 1; };

// ============ Rules: matched on code + message + status + resource type + API version, never on the number alone ============
// Action: {type:'record', outcome, learn} | {type:'correct', paths:[{path,note}]} | {type:'retry', afterMs} | {type:'unresolved', reason}
const paramFromExpression = (f) => (f.expression[0] || '').replace(/^.*\./, '') || (f.message.match(/provided\s+([\w.:-]+)\s+is not supported/i) || [])[1] || null;
async function identifierCorrection(ctx, f) {
  const { u, resourceType } = ctx.req;
  const raw = u?.searchParams.get('identifier');
  if (!raw) return { type: 'unresolved', reason: 'no identifier parameter in the request URL' };
  const [sysPart, valPart] = raw.includes('|') ? [raw.split('|')[0], raw.split('|').slice(1).join('|')] : ['', raw];
  const value = valPart || raw;
  if (sysPart && f.code === '59103') return { type: 'unresolved', reason: 'identifier already carries a system' };
  const rows = ctx.lookupIdentifier ? await ctx.lookupIdentifier(value, { resourceType, apiVersion: ctx.apiVersion }) : [];
  const systems = [...new Set(rows.map((r) => r.system))];
  if (systems.length !== 1) return { type: 'unresolved', reason: systems.length ? 'identifier ' + value + ' has ' + systems.length + ' known systems for ' + resourceType + '; ambiguity stays unresolved' : 'no ' + resourceType + ' identifier ' + value + ' has been returned by Cooper yet' };
  const n = new URL(ctx.cap.url);
  n.searchParams.set('identifier', systems[0] + '|' + value);
  return { type: 'correct', paths: [{ path: n.href, note: 'identifier system ' + systems[0] + ' (single returned namespace)' }] };
}
export const CORRECTION_RULES = [
  { id: 'retry-24h', code: '59167', act: () => ({ type: 'retry', afterMs: RETRY_24H }) },
  { id: 'completeness', code: '4119', act: () => ({ type: 'record', outcome: '200_COMPLETENESS_WARNING' }) },
  { id: 'records-excluded', code: '59204', act: () => ({ type: 'record', outcome: '200_RECORDS_EXCLUDED' }) },
  { id: 'param-ignored', code: '59137', status: '2xx', message: /not supported and has been ignored/i,
    act: (c, f) => ({ type: 'record', outcome: '200_PARAM_IGNORED', learn: { kind: 'unsupported-param', param: paramFromExpression(f) } }) },
  { id: 'id-search-filters', code: '59100', message: /_id.*(not respect|ignore|does not|do not)|additional filters/i,
    act: (c) => ({ type: 'record', outcome: '200_LOCAL_FILTER_REQUIRED', learn: { kind: 'local-filter-required', params: c.req.params.filter((n) => !['_id', 'patient'].includes(n)) } }) },
  { id: 'unknown-param', code: '59100', message: /unknown parameter:?\s*([\w.:-]+)/i,
    act: (c, f, m) => ({ type: 'record', outcome: '200_PARAM_UNSUPPORTED', learn: { kind: 'unsupported-param', param: m[1] } }) },
  { id: 'namespace-unrecognized', code: '59100', message: /system.*not recognized|not recognized/i,
    act: () => ({ type: 'unresolved', reason: 'namespace not recognized; needs a verified identifier/coding system from returned data' }) },
  { id: 'identifier-missing-system', code: '59103', act: identifierCorrection },
  { id: 'identifier-complete', code: '59133', act: identifierCorrection },
];
const statusClass = (st) => (st >= 200 && st < 300 ? '2xx' : st >= 400 && st < 500 ? '4xx' : 'other');
export async function applyRules(ctx, facts) {
  const out = [];
  for (const f of facts) {
    let hit = null;
    for (const r of CORRECTION_RULES) {
      if (r.code !== f.code) continue;
      if (r.status && r.status !== statusClass(ctx.status)) continue;
      if (r.resourceTypes && !r.resourceTypes.includes(ctx.req.resourceType)) continue;
      if (r.apiVersions && !r.apiVersions.includes(ctx.apiVersion)) continue;
      const m = r.message ? f.message.match(r.message) : [];
      if (!m) continue;
      hit = { rule: r.id, fact: f, action: await r.act(ctx, f, m) };
      break;
    }
    out.push(hit || { rule: null, fact: f, action: { type: 'unresolved', reason: 'no verified rule for code ' + f.code + ': ' + f.message } });
  }
  return out;
}

// ============ Error-only advisory database (read-only reference data) ============
// Consulted ONLY after an error response has been saved (HTTP >= 400, a Cooper diagnostic code, or a local transfer error).
// It never sends, rewrites, pre-filters or suppresses anything; HTTP 403 is report-only.
export function advisoryReady(db) { return !!db && db.schema === 'hcooper-error-advisory/v1' && Array.isArray(db.rules); }
const norm = (s) => String(s || '').toLowerCase().replace(/[0-9]+/g, '#').replace(/\s+/g, ' ').trim();
const EVIDENCE = new WeakMap();
function evidenceIndex(db) {
  let m = EVIDENCE.get(db);
  if (!m) {
    m = new Map();
    for (const e of db.evidence || []) { const key = [e.api_version, e.resource_type, e.cooper_code].join('|'); if (!m.has(key)) m.set(key, []); m.get(key).push(e); }
    EVIDENCE.set(db, m);
  }
  return m;
}
// Compares Cooper's actual answer with the ~750 detailed historical evidence records: same API version + resource type + code, scored on HTTP status, message text and parameter names.
export function matchEvidence(db, q) {
  const list = evidenceIndex(db).get([q.apiVersion, q.resourceType, q.code].join('|')) || [];
  if (!list.length) return null;
  const qm = norm(q.message), qp = [...new Set(q.params)].sort().join('&');
  const scored = list.map((e) => ({ e, s: (e.http_status === q.status ? 4 : 0) + (norm(e.diagnostics) === qm ? 2 : 0) + ([...(e.parameter_names || [])].sort().join('&') === qp ? 1 : 0) }));
  const best = Math.max(...scored.map((x) => x.s));
  const top = scored.filter((x) => x.s === best).map((x) => x.e);
  const tier = best === 7 ? 'exact' : best === 6 ? 'same status + message' : best >= 4 ? 'same status' : 'same code only';
  const runs = [...new Set(top.flatMap((e) => Object.keys(e.run_counts || {})))].sort();
  return { tier, evidenceIds: top.slice(0, 5).map((e) => e.evidence_id), occurrences: top.reduce((a, e) => a + (e.occurrences || 0), 0), runs, statusesSeen: [...new Set(list.map((e) => e.http_status))].sort(), examples: top.flatMap((e) => e.examples || []).slice(0, 3).map((x) => ({ run: x.run, request_template: x.request_template })) };
}
// Parameter-name shapes that returned a clean HTTP 200 before for this resource (not an allowlist; never validates values).
export function similarShapes(db, apiVersion, resourceType, params) {
  const names = shapeNames(params);
  return (db.observed_successful_parameter_shapes?.entries || []).filter((e) => e.api_version === apiVersion && e.resource_type === resourceType)
    .map((e) => ({ parameters: e.parameters, runs: e.runs, similarity: Number(jaccard(names, shapeNames(e.parameters)).toFixed(2)) })).sort((a, b) => b.similarity - a.similarity).slice(0, 3);
}
export async function consultAdvisory(db, { status, facts, req, apiVersion, cap, lookupIdentifier }) {
  if (!advisoryReady(db)) return [];
  const byId = new Map(db.rules.map((r) => [r.cooper_code || r.id.replace(/^COOPER-/, ''), r]));
  const out = [];
  const base = (rule, extra = {}) => ({ source: 'error-advisory', ruleId: rule?.id || null, classification: rule?.classification || null, disposition: rule?.disposition || 'unresolved', verification: rule?.verification || null, capId: cap.capId, ...extra });
  const denied = status === 403;
  const shapes = denied ? [] : similarShapes(db, apiVersion, req.resourceType, req.params);
  if (!facts.length) {
    const r = byId.get('NO_CODE');
    if (r && status >= 400) out.push(base(r, { suggestion: r.suggestion, reportOnly: denied || undefined, evidence: matchEvidence(db, { apiVersion, resourceType: req.resourceType, code: 'NO_CODE', status, message: '', params: req.params }) || undefined }));
    return out;
  }
  for (const f of facts) {
    const variant = (db.diagnostic_variants || []).find((v) => v.code === f.code && f.message.toLowerCase().includes(String(v.message_contains).toLowerCase()));
    const rule = byId.get(f.code);
    const evidence = matchEvidence(db, { apiVersion, resourceType: req.resourceType, code: f.code, status, message: f.message, params: req.params }) || undefined;
    if (!rule && !variant) { out.push({ source: 'error-advisory', ruleId: null, code: f.code, disposition: 'unresolved', suggestion: 'No rule for Cooper code ' + f.code + ' in the database; original evidence preserved. Not guessed.', capId: cap.capId, evidence }); continue; }
    const reportOnly = denied || rule?.disposition === 'report_only' || /authorization/.test(rule?.classification || '');
    const adv = base(rule, { code: f.code, message: f.message, suggestion: variant?.suggestion || rule.suggestion, variant: variant?.message_contains || null, reportOnly: reportOnly || undefined, evidence });
    if (!reportOnly && shapes.length) adv.successfulShapes = shapes;
    if (!reportOnly && (rule?.classification === 'identifier_system_missing' || rule?.classification === 'identifier_incomplete')) {
      const raw = req.u?.searchParams.get('identifier');
      const value = raw ? (raw.includes('|') ? raw.split('|').slice(1).join('|') : raw) : null;
      if (value) {
        const fromDb = (db.observed_identifier_index?.entries || []).filter((e) => e.value === value && e.resource_type === req.resourceType && e.api_version === apiVersion).flatMap((e) => e.systems.map((s) => s.system));
        const live = lookupIdentifier ? (await lookupIdentifier(value, { resourceType: req.resourceType, apiVersion })).map((r) => r.system) : [];
        const systems = [...new Set([...fromDb, ...live])];
        adv.candidates = systems;
        if (systems.length === 1) { const n = new URL(cap.url); n.searchParams.set('identifier', systems[0] + '|' + value); adv.suggestedPath = n.href; adv.disposition = 'suggested'; }
        else { adv.disposition = 'unresolved'; adv.suggestion += systems.length ? ' (' + systems.length + ' namespaces match: ambiguous, left unresolved)' : ' (no matching namespace observed: unresolved)'; }
      }
    }
    out.push(adv);
  }
  return out;
}
export function localTransferAdvice(db, error) {
  if (!advisoryReady(db) || !db.local_transfer_advice) return [];
  return [{ source: 'error-advisory', ruleId: 'LOCAL_TRANSFER', disposition: 'advice', suggestion: db.local_transfer_advice.suggestions.slice(1, 2).join(' '), error: String(error || ''), verification: db.local_transfer_advice.verification }];
}

// ============ Learned knowledge, consulted ONLY when an error happens ============
// Reuses what this app recorded in earlier runs: corrections tried before (worked / failed), parameters Cooper ignored, local-filter cases,
// request shapes that succeeded, and authorization restrictions for this same client + granted scope. Every entry carries its evidence references.
const scopeHash = (s) => String(s || '').split(/\s+/).filter(Boolean).sort().join(' ');
export async function consultLearned(K, { facts, req, apiVersion, cap, status, settings, session }) {
  const kinds = ['correction', 'unsupported-param', 'local-filter-required', 'successful-request', 'auth-restriction'];
  const [corr, unsup, local, ok, auth] = await Promise.all(kinds.map((k) => K.facts(k)));
  const rt = req.resourceType, shape = requestShape(cap.url, settings.base);
  const advice = [];
  const mk = (kind, extra) => ({ source: 'learned', kind, disposition: 'advice', capId: cap.capId, ...extra });
  const corrections = corr.filter((f) => f.key[1] === apiVersion && f.key[2] === shape);
  if (status !== 403) {
    for (const f of corrections.filter((x) => facts.some((d) => d.code === x.key[0]))) advice.push(mk('previous-correction', { code: f.key[0], suggestion: 'This exact problem (code ' + f.key[0] + ', ' + shape + ') was corrected before into ' + f.key[3] + ': tried ' + f.count + '×, last result ' + (f.data.worked ? 'WORKED' : 'did NOT work') + '.', lastWorked: !!f.data.worked, toShape: f.key[3], evidence: f.evidence }));
    for (const f of unsup.filter((x) => x.key[0] === rt && x.key[1] === apiVersion && req.params.includes(x.key[2]))) advice.push(mk('known-unsupported-param', { param: f.key[2], suggestion: 'Cooper has ignored/rejected "' + f.key[2] + '" for ' + rt + ' before (' + f.count + '×). Compare data locally instead of re-asking.', evidence: f.evidence }));
    for (const f of local.filter((x) => x.key[0] === rt && x.key[1] === apiVersion && (x.data.params || []).some((p) => req.params.includes(p)))) advice.push(mk('known-local-filter', { suggestion: 'For ' + rt + ' Cooper does not honour extra filters (' + (f.data.params || []).join(', ') + ') in this kind of search; evaluate them locally.', evidence: f.evidence }));
    const good = ok.filter((x) => x.key[0] === rt && x.key[1] === apiVersion).map((x) => ({ shape: x.key[2], similarity: Number(jaccard(shapeNames(req.params), x.key[2].split('?')[1] ? x.key[2].split('?')[1].split('&') : []).toFixed(2)), seen: x.count, evidence: x.evidence })).sort((a, b) => b.similarity - a.similarity).slice(0, 3);
    if (good.length) advice.push(mk('successful-shapes', { suggestion: 'Request shapes that succeeded cleanly for ' + rt + ' in earlier runs (parameter names only; values must still be verified).', shapes: good }));
  } else {
    for (const f of auth.filter((x) => x.key[0] === (settings.client || '?') && x.key[1] === scopeHash(session?.scope) && x.key[2] === (rt || '?') && x.key[3] === (req.instance ? 'instance' : 'search'))) advice.push(mk('previous-authorization-restriction', { reportOnly: true, suggestion: 'Cooper denied this kind of request before for this client and granted scope (' + f.count + '×). Report only.', evidence: f.evidence }));
  }
  return { advice, corrections };
}

// ============ 403 classification using the granted scopes ============
export function scopeAllows(scope, type, need) {
  return String(scope || '').split(/\s+/).some((t) => {
    const m = t.match(/^(?:patient|user|system)\/([A-Za-z*]+)\.(\*|read|[cruds]+)$/);
    return !!m && (m[1] === '*' || m[1] === type) && (m[2] === '*' || m[2] === 'read' || m[2].includes(need));
  });
}
export function classify403({ scope, url, base, facts }) {
  const p = parts(url, base);
  const text = (facts || []).map((f) => f.message + ' ' + f.text).join(' ');
  if (scope && p.resourceType && !scopeAllows(scope, p.resourceType, p.instance ? 'r' : 's')) return '403_RESOURCE_NOT_GRANTED';
  if (/exclu/i.test(text)) return '403_SUBRESOURCE_EXCLUDED';
  if (!facts?.length) return '403_DENIED_NO_EXPLANATION';
  return p.instance ? '403_RECORD_DENIED' : '403_DENIED_EXPLAINED';
}

// ============ Persistent learning (recording): every fact keeps references to the original Cooper responses that support it ============
export async function learnFromCapture(K, c) {
  const { cap, req, st, p, facts, results, settings, session, rawDb } = c;
  const at = now();
  const apiVersion = apiVersionOf(settings.base);
  const ev = { rawDb, capId: cap.capId, reqId: req.reqId, at };
  const pr = parts(cap.url, settings.base);
  await K.learnFact({ kind: 'api-version', key: [apiVersion], data: { base: settings.base }, evidence: ev, at });
  if (Array.isArray(p?.identifiers) && p.identifiers.length) for (let i = 0; i < p.identifiers.length; i += 2000) await K.learnIdentifiers(p.identifiers.slice(i, i + 2000), { apiVersion, rawDb, capId: cap.capId, reqId: req.reqId, at }); // legacy in-memory peek; the streaming path learns in batches while reading
  for (const f of facts) await K.learnFact({ kind: 'diagnostic-meaning', key: [f.code, f.message.replace(/\d{3,}/g, '#'), String(st)], data: { code: f.code, message: f.message, text: f.text, severity: f.severity, issueCode: f.issueCode, httpStatus: st }, evidence: ev, at });
  for (const r of results) {
    const l = r.action.learn;
    if (!l || !pr.resourceType) continue;
    if (l.kind === 'unsupported-param' && l.param) await K.learnFact({ kind: 'unsupported-param', key: [pr.resourceType, apiVersion, l.param], data: { rule: r.rule, code: r.fact.code, message: r.fact.message }, evidence: ev, at });
    if (l.kind === 'local-filter-required') await K.learnFact({ kind: 'local-filter-required', key: [pr.resourceType, apiVersion, (l.params || []).sort().join('&')], data: { rule: r.rule, params: l.params }, evidence: ev, at });
  }
  if (st >= 200 && st < 300 && !facts.some((f) => !['4119', '59204'].includes(f.code))) await K.learnFact({ kind: 'successful-request', key: [pr.resourceType, apiVersion, requestShape(cap.url, settings.base)], data: { example: cap.url, bytes: cap.bytes }, evidence: ev, at });
  if (req.correctionOf) await K.learnFact({ kind: 'correction', key: [req.correctionCode || '?', apiVersion, req.correctionFromShape || '?', requestShape(cap.url, settings.base)], data: { fromReq: req.correctionOf, fromCap: req.source, toReq: req.reqId, resultStatus: st, worked: st < 300 && !facts.length, rule: req.correctionRule }, evidence: ev, at });
  if (st === 403) await K.learnFact({ kind: 'auth-restriction', key: [settings.client || '?', scopeHash(session?.scope), pr.resourceType || '?', pr.instance ? 'instance' : 'search'], data: { outcome: c.outcome, scope: session?.scope || null, scopedTo: 'this client and this granted scope only' }, evidence: ev, at });
}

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
  const migrate = [];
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
      accept: x.accept || settings.accept, variables: x.variables || {}, label: x.label || '', correctionOf: x.correctionOf || null, correctionCode: x.correctionCode || null, correctionRule: x.correctionRule || null, correctionFromShape: x.correctionFromShape || null, correctionDepth: x.correctionDepth || 0, input: x.original || null, problem: x.problem || null, queuedAt: now(),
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
    if (op.state === '200_WARNING') { op.state = 'CAPTURED'; op.outcome = '200_WARNING'; op.error = undefined; op.finishedAt = op.finishedAt || now(); migrate.push(op); }
    if (RETRY_STATES.has(op.state)) {
      // A hold (Cooper's "try again in 24 h") is an eligibility timestamp that survives restarts and Resume; it is never reset.
      if (op.holdUntil && op.holdUntil > Date.now()) op.nextRetryAt = op.holdUntil;
      else { delete op.holdUntil; if (!(op.state === '429_THROTTLED' && op.nextRetryAt > Date.now())) op.nextRetryAt = 0; }
      retrying.add(e);
    } else e.todo = 'fetch';
    queue.push(e);
  }
  async function scheduleRetry(e, retryAfter, hold = false) {
    const { op } = e.item;
    op.nextRetryAt = Date.now() + (retryAfter != null ? retryAfter : delayFor(op.attemptCount));
    if (hold) op.holdUntil = op.nextRetryAt; else delete op.holdUntil;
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
    const hasher = new Sha256();
    let size = 0, seq = 0, err = null;
    try {
      if (r.body && typeof r.body.getReader === 'function') {
        const reader = r.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            hasher.update(value); size += value.length;
            await S.putChunk(capId, seq++, value);
          }
          arm(idleMs, 'idle-timeout');
        }
      } else if (typeof r.arrayBuffer === 'function') {
        const ab = new Uint8Array(await r.arrayBuffer());
        if (ab.length) { hasher.update(ab); size = ab.length; await S.putChunk(capId, seq++, ab); }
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
      await S.putCapture(cap);   // the partial capture and its chunks are preserved; the next attempt is a separate capture id
      note(op, { attempt: n, capId, state: cap.reason, error: cap.error, bytes: size });
      try { const adv = localTransferAdvice(hooks.advisory, cap.error); if (adv.length) op.advice = adv; } catch {}
      if (reason === 'user') return settle(e, 'PARTIAL', { error: cap.error });
      record(op, (reason === 'header-timeout' || reason === 'idle-timeout') ? 'STALLED' : (size > 0 ? 'PARTIAL' : 'RETRY_PENDING'), { error: cap.error });
      return scheduleRetry(e, null);
    }
    cap.bytes = size;
    cap.chunkCount = seq;
    cap.complete = true;
    cap.finishedAt = now();
    cap.sha256 = hasher.hex();
    await S.finishCapture(cap);
    change(item, 'captured', { cap });

    const st = cap.status;
    if (st === 429) { note(op, { attempt: n, capId, state: '429_THROTTLED' }); record(op, '429_THROTTLED'); return scheduleRetry(e, retryAfterMs(getHeader(headers, 'retry-after'))); }
    if (st === 401) { note(op, { attempt: n, capId, state: '401_UNAUTHORIZED' }); return settle(e, '401_UNAUTHORIZED', { error: 'HTTP 401: reconnect, then Resume' }); }
    if (st >= 500) { note(op, { attempt: n, capId, state: 'RETRY_PENDING', status: st }); record(op, 'RETRY_PENDING', { error: 'HTTP ' + st }); return scheduleRetry(e, null); }
    // ---- learn from the ENTIRE response, whatever its size (streamed; JSON and XML alike). The original is already saved; analysis failure never stops retrieval. ----
    let p = null;
    const ct = String(headers['content-type'] || '').toLowerCase();
    const apiVersion = apiVersionOf(settings.base);
    const textual = cap.bytes > 0 && !(st >= 300 && st < 400) && (!ct || /json|xml|text\//.test(ct));
    if (textual && hooks.peekStream) {
      const lctx = { apiVersion, rawDb: hooks.rawDb, capId, reqId: req.reqId, at: now() };
      try { p = await hooks.peekStream(store.iterResponse(capId), cap, headers, async (batch) => { if (hooks.knowledge) await hooks.knowledge.learnIdentifiers(batch, lctx); }); }
      catch (pe) { note(op, { attempt: n, capId, state: 'peek-failed', error: String(pe?.message || pe) }); }
      if (p?.error) note(op, { attempt: n, capId, state: 'stream-read-stopped', error: p.error });
      if (p?.learnError) note(op, { attempt: n, capId, state: 'identifier-learning-failed', error: p.learnError });
      if (p?.bigStrings?.length) note(op, { attempt: n, capId, state: 'large-embedded-text', count: p.bigStrings.length, note: 'embedded text over 1 MiB (for example base64) is saved in the original but not decoded here' });
    } else if (textual && hooks.peek) {
      if (cap.bytes > PEEK_MAX_BYTES) note(op, { attempt: n, capId, state: 'analysis-skipped', error: cap.bytes + ' bytes exceeds the legacy in-memory limit; use peekStream' });
      else {
        try { p = await hooks.peek(await store.getBlob(capId), cap, headers); }
        catch (pe) { note(op, { attempt: n, capId, state: 'peek-failed', error: String(pe?.message || pe) }); }
      }
    }
    const facts = diagnosticFacts(p?.issues || []);
    const codes = [...new Set(facts.map((f) => f.code))];
    if (codes.length) op.issueCodes = codes;
    note(op, { attempt: n, capId, state: 'CAPTURED', status: st, bytes: cap.bytes, ...(codes.length ? { issueCodes: codes } : {}) });
    if (st >= 200 && st < 300 && settings.followNext && !op.nextFollowed && !signal?.aborted && p?.next?.length) {
      const fresh = p.next.map((nx) => addRequest({ path: nx.url, stage: 'Next page', source: capId, sourcePath: nx.path, accept: req.accept }, req.reqId, e.seen));
      op.nextFollowed = true;
      await S.putRequests(fresh);
    }
    const rp = parts(cap.url, settings.base);
    const lookupIdentifier = hooks.knowledge ? (v, o) => hooks.knowledge.lookupIdentifier(v, o) : null;
    const ctx = { cap, status: st, req: { ...rp, reqId: req.reqId }, apiVersion, lookupIdentifier };
    // Learned rules, the advisory database and learned knowledge are consulted only when there IS an error: HTTP >= 400 or a Cooper diagnostic code.
    const isError = st >= 400 || facts.length > 0;
    let results = [];
    if (isError) { try { results = await applyRules(ctx, facts); } catch (re) { note(op, { attempt: n, capId, state: 'rules-failed', error: String(re?.message || re) }); } }
    let advice = [];
    if (isError && hooks.advisory) { try { advice = await consultAdvisory(hooks.advisory, { status: st, facts, req: ctx.req, apiVersion, cap, lookupIdentifier }); } catch (ae) { note(op, { attempt: n, capId, state: 'advisory-failed', error: String(ae?.message || ae) }); } }
    let corrections = [];
    if (isError && hooks.knowledge) { try { const L = await consultLearned(hooks.knowledge, { facts, req: ctx.req, apiVersion, cap, status: st, settings, session }); advice.push(...L.advice); corrections = L.corrections; } catch (le) { note(op, { attempt: n, capId, state: 'learned-consult-failed', error: String(le?.message || le) }); } }
    const outcome403 = st === 403 ? classify403({ scope: session?.scope, url: cap.url, base: settings.base, facts }) : null;
    const learnNow = async () => {
      if (!hooks.knowledge) return;
      try { await learnFromCapture(hooks.knowledge, { cap, req, st, p, facts, results, settings, session, rawDb: hooks.rawDb, outcome: outcome403 }); }
      catch (le) { note(op, { attempt: n, capId, state: 'learn-failed', error: String(le?.message || le) }); }
    };
    const retry = st === 403 ? null : results.find((x) => x.action.type === 'retry');
    if (retry) {
      await learnNow();
      note(op, { attempt: n, capId, state: 'RETRY_24H', code: retry.fact.code });
      record(op, 'RETRY_PENDING', { outcome: st + '_' + retry.fact.code, error: 'Cooper asked for a retry after 24 hours (' + retry.fact.code + '); eligible ' + new Date(Date.now() + retry.action.afterMs).toISOString() });
      if (advice.length) op.advice = advice;
      return scheduleRetry(e, retry.action.afterMs, true);   // saved with holdUntil; the run does not wait for it
    }
    const outcomes = [outcome403, ...results.filter((x) => x.action.type === 'record').map((x) => x.action.outcome)].filter(Boolean);
    const unresolved = st === 403 ? [] : results.filter((x) => x.action.type === 'unresolved' && !advice.some((a) => a.suggestedPath && a.code === x.fact.code));
    // Suggested corrections (learned dictionary + advisory database). 403 is report-only. Nothing is sent unless hooks.autoCorrect is on.
    const suggestions = [];
    if (st !== 403) {
      for (const w of results.filter((x) => x.action.type === 'correct')) for (const pth of w.action.paths) suggestions.push({ path: pth.path, note: pth.note, code: w.fact.code, rule: w.rule, source: 'learned-dictionary' });
      for (const a of advice) if (a.suggestedPath && !suggestions.some((s) => s.path === a.suggestedPath)) suggestions.push({ path: a.suggestedPath, note: 'advisory ' + a.ruleId + ' (single observed namespace)', code: a.code, rule: a.ruleId, source: 'error-advisory' });
    }
    for (const s of suggestions) { // has this exact correction been tried before, and did it work?
      const prev = corrections.find((f) => f.key[0] === s.code && f.key[3] === requestShape(s.path, settings.base));
      if (prev) s.previously = prev.data.worked ? 'worked' : 'failed';
    }
    if (suggestions.length) {
      for (const s of suggestions) if (!advice.some((a) => a.suggestedPath === s.path)) advice.push({ source: s.source, ruleId: s.rule, code: s.code, disposition: 'suggested', suggestion: s.note, suggestedPath: s.path, capId });
      for (const a of advice) { const s = suggestions.find((x) => x.path === a.suggestedPath); if (s?.previously) { a.previously = s.previously; if (s.previously === 'failed') a.disposition = 'previously_failed'; } }
      const sendable = suggestions.filter((s) => s.previously !== 'failed');
      if (hooks.autoCorrect && sendable.length && (req.correctionDepth || 0) < 1) {
        const shape = requestShape(cap.url, settings.base);
        const made = sendable.map((s) => addRequest({ path: s.path, stage: 'Correction', source: capId, accept: req.accept, variables: {}, correctionOf: req.reqId, correctionCode: s.code, correctionRule: s.rule, correctionFromShape: shape, correctionDepth: (req.correctionDepth || 0) + 1, label: 'Correction of ' + req.reqId + ' (' + s.code + '/' + s.rule + '): ' + s.note + (s.previously ? ' [previously ' + s.previously + ']' : '') }, req.reqId, new Set()));
        await S.putRequests(made);
        outcomes.push(st + '_CORRECTED_BY_' + made.map((m) => m.req.reqId).join(','));
      } else outcomes.push(st + (suggestions.every((s) => s.previously === 'failed') ? '_CORRECTION_PREVIOUSLY_FAILED' : '_CORRECTION_SUGGESTED'));
    }
    if (advice.length) op.advice = advice;
    if (unresolved.length) op.unresolved = unresolved.map((x) => ({ code: x.fact.code, rule: x.rule, reason: x.action.reason, message: x.fact.message }));
    await learnNow();
    if (unresolved.length && st >= 400 && st !== 403) return settle(e, 'UNRESOLVED_CORRECTION', { outcome: outcomes.join(' + ') || st + '_UNRESOLVED', error: unresolved.map((x) => x.fact.code + ': ' + x.action.reason).join('; ') });
    if (unresolved.length) outcomes.push(st + '_UNRESOLVED_DIAGNOSTICS');
    if (!outcomes.length) outcomes.push(p?.warning && st < 300 ? '200_WARNING' : outcomeOf(st, cap.bytes));
    return settle(e, 'CAPTURED', { outcome: [...new Set(outcomes)].join(' + '), error: undefined });
  }

  const first = items.length;
  for (const x of plans) addRequest(typeof x === 'string' ? { path: x } : x);
  for (const it of resume) adopt(it);
  await S.putRequests(items.slice(first));
  for (const op of migrate) await S.putOp(op);

  let ptr = 0, fatal = null, parked = 0;
  for (;;) {
    if (signal?.aborted || noFetch) break;
    while (ptr < queue.length && !queue[ptr].todo) ptr++;
    let e = null;
    if (ptr < queue.length) e = queue[ptr];
    else if ((autoRetry || resume.length || plans.length === 0) && retrying.size) {
      const due = [...retrying].sort((a, b) => a.item.op.nextRetryAt - b.item.op.nextRetryAt)[0];
      const wait = due.item.op.nextRetryAt - Date.now();
      if (wait > MAX_INLINE_WAIT_MS) { parked = retrying.size; break; } // everything left is later than this: finish the run; eligibility times stay saved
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
  hooks.onParked?.(parked);
  return items;
}
