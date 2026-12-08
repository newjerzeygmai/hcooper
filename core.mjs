// core.mjs — unrestricted question normalization & raw HTTP transport.
// Zero hardcoded caps, zero filters, zero redactions, full ARM64-safe byte handling.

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

export function normalizeQuestion(q, ctx = {}) {
  const warnings = [];
  const overrides = [];
  const ignoredFields = [];

  if (!q || typeof q !== 'object' || Array.isArray(q)) {
    return { error: 'Question is not a JSON object. No request was made.', warnings, overrides, ignoredFields };
  }

  const baseUrl = String(ctx.baseUrl || '').replace(/\/+$/, '');
  const vars = { ...(ctx.moduleVariables || {}), ...(q.variables || {}) };
  for (const k of Object.keys(q.variables || {})) {
    const inherited = (ctx.moduleVariables || {})[k];
    if (k in (ctx.moduleVariables || {}) && String(q.variables[k]) !== String(inherited)) {
      overrides.push({ field: k, from: inherited, to: q.variables[k], reason: 'question variable overrides module variable' });
    }
  }
  if (ctx.allowPatientSubstitution && ctx.session?.patient != null) {
    if (vars.patient !== undefined && String(vars.patient) !== String(ctx.session.patient)) {
      overrides.push({ field: 'patient', from: vars.patient, to: ctx.session.patient, reason: 'authenticated patient context' });
    }
    vars.patient = ctx.session.patient;
  }

  const accept = q.accept ?? null;
  const kind = q.kind ?? null;

  const resolve = (template) => {
    let u = String(template).replace(/\$\{([^}]+)\}/g, (m, k) => (k in vars ? String(vars[k]) : '\u0000' + k + '\u0001'));
    const miss = /\u0000([^\u0001]+)\u0001/.exec(u);
    if (miss) return { error: `Variable \${${miss[1]}} is not defined. No request was made for: ${template}` };
    return { url: /^https?:\/\//i.test(u) ? u : baseUrl + '/' + u.replace(/^\//, '') };
  };

  function single(template, phase, tag) {
    const r = resolve(template);
    if (r.error) return { error: r.error, warnings, overrides, ignoredFields };
    return { requests: [{ url: r.url, accept, phase, tag, method: q.method || 'GET', body: q.body ?? null }], warnings, overrides, ignoredFields };
  }

  const runtimeFields = ['path', 'url', 'steps', 'requests'];
  const ignoreRuntime = () => {
    for (const f of runtimeFields) if (f in q) ignoredFields.push(`${f} (ignored: kind=${kind})`);
  };

  if (kind === 'metadata' || kind === 'baseline') {
    ignoreRuntime();
    if (accept === null) warnings.push(`kind=${kind} has no accept field; request sent without an Accept header.`);
    return single('metadata', 'connection discovery', kind === 'baseline' ? 'baseline-metadata' : 'metadata');
  }

  if (kind === 'patient-read') {
    ignoreRuntime();
    if (vars.patient === undefined) {
      return {
        error: 'patient-read requires a patient identifier (not connected, or authenticated-patient substitution is disabled). No request was made.',
        warnings, overrides, ignoredFields,
      };
    }
    return single('Patient/${patient}', 'clinical request', 'patient-read');
  }

  if (kind !== null) {
    return { error: `Unknown kind "${kind}". No request was made. Fields present: ${Object.keys(q).join(', ')}`, warnings, overrides, ignoredFields };
  }

  if (q.path != null || q.url != null) {
    if (q.path != null && q.url != null) ignoredFields.push('url (ignored: path takes precedence)');
    if (q.steps != null) ignoredFields.push('steps (ignored: path takes precedence)');
    if (q.requests != null) ignoredFields.push('requests (ignored: path takes precedence)');
    return single(q.path ?? q.url, 'clinical request', 'direct');
  }

  const requests = [];
  let found = false;
  for (const [listName, list] of [['requests', q.requests], ['steps', q.steps]]) {
    if (!Array.isArray(list)) continue;
    found = true;
    list.forEach((item, i) => {
      if (!item || typeof item !== 'object' || (item.path == null && item.url == null)) {
        warnings.push(`${listName}[${i}] skipped: no path or url on this item.`);
        return;
      }
      const r = resolve(item.path ?? item.url);
      if (r.error) { warnings.push(`${listName}[${i}]: ${r.error}`); return; }
      requests.push({
        url: r.url,
        accept: item.accept ?? accept,
        phase: 'clinical request',
        tag: `${listName}[${i}]`,
        method: item.method || q.method || 'GET',
        body: item.body ?? q.body ?? null,
      });
    });
  }
  if (!found) {
    return { error: 'Question has no kind, path, url, requests, or steps. No request was made.', warnings, overrides, ignoredFields };
  }
  if (!requests.length) {
    return { error: 'All request items in this question failed to resolve. See warnings. No request was made.', warnings, overrides, ignoredFields };
  }
  return { requests, warnings, overrides, ignoredFields };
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
  if (spec.headers && typeof spec.headers === 'object') {
    for (const [k, v] of Object.entries(spec.headers)) headers[k] = String(v);
  }
  const fetchOpts = { method: spec.method || 'GET', headers, redirect: 'follow' };
  if (spec.body != null && fetchOpts.method.toUpperCase() !== 'GET' && fetchOpts.method.toUpperCase() !== 'HEAD') {
    fetchOpts.body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/fhir+json';
  }
  const chunks = [];
  let partial = false;
  try {
    entry.attemptedAt = now();
    const res = await fetch(spec.url, fetchOpts);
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
