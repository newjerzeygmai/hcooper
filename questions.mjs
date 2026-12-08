// questions.mjs — question normalization.
// Policy: nothing is silently dropped or replaced. Every ignored field,
// overridden variable, or failed instruction is returned on the result and
// displayed in the log entry for that question.

export function normalizeQuestion(q, ctx = {}) {
  const warnings = [];
  const overrides = [];
  const ignoredFields = [];

  if (!q || typeof q !== 'object' || Array.isArray(q)) {
    return { error: 'Question is not a JSON object. No request was made.', warnings, overrides, ignoredFields };
  }

  const baseUrl = String(ctx.baseUrl || '').replace(/\/+$/, '');

  // --- variables: explicit, visible precedence ---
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

  // Raw substitution, matching original behavior. Terms are URL-encoded by the
  // term-template generator before reaching here; variables are substituted as-is.
  const resolve = (template) => {
    let u = String(template).replace(/\$\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : '\u0000' + k));
    const miss = /\u0000(\w+)/.exec(u);
    if (miss) return { error: `Variable \${${miss[1]}} is not defined. No request was made for: ${template}` };
    return { url: /^https?:\/\//i.test(u) ? u : baseUrl + '/' + u.replace(/^\//, '') };
  };

  function single(template, phase, tag) {
    const r = resolve(template);
    if (r.error) return { error: r.error, warnings, overrides, ignoredFields };
    return { requests: [{ url: r.url, accept, phase, tag }], warnings, overrides, ignoredFields };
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

  // --- no kind: path / url / requests / steps ---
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
      requests.push({ url: r.url, accept: item.accept ?? accept, phase: 'clinical request', tag: `${listName}[${i}]` });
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
