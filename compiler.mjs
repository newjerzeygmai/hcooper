// HCooper compiler: reads saved questions and the ORIGINAL saved answers and writes one JSON array.
// It never contacts Cooper and never modifies the archive. Valid JSON answers are inserted as their exact original text
// (no trimming, re-indenting or re-serializing). Every captured attempt is listed.
// `reader` needs only getBlob(capId); it can be the live run or an archive that was saved earlier.
const questionOf = (method, target) => (method || 'GET') + ' ' + (target || '');
export async function* compileAnswers(items, reader) {
  yield '[\n';
  let first = true;
  const emit = (s) => { const out = (first ? '' : ',\n') + s; first = false; return out; };
  for (const it of items) {
    const body = it.req.body != null && String(it.req.method || 'GET').toUpperCase() !== 'GET' ? ',"request_body":' + JSON.stringify(it.req.body) : '';
    if (!it.caps.length) {
      const question = questionOf(it.req.method, it.req.path);
      yield emit('{"question":' + JSON.stringify(question) + body + ',"attempt":null,"status":null,"answer":null,"answer_note":' + JSON.stringify('no response captured (request state ' + it.op.state + (it.op.error ? ': ' + it.op.error : '') + ')') + '}');
      continue;
    }
    for (const c of it.caps) {
      // the URL that was actually submitted for this attempt (not the unresolved template)
      const question = questionOf(c.method || it.req.method, c.url || it.req.path);
      const file = c.complete ? '01_COOPER_RAW/' + c.capId + '.' + c.ext : '06_RECOVERY/' + c.capId + '_partial.' + c.ext;
      let answer = null, note = null;
      if (!c.complete) {
        note = 'interrupted transfer (' + (c.reason || 'unknown') + '); partial bytes are in ' + file;
      } else {
        const blob = await reader.getBlob(c.capId);
        if (!blob) note = 'original file is missing from storage (' + file + ')';
        else if (blob.size === 0) note = 'empty response (0 bytes)';
        else {
          const text = await blob.text();
          try { JSON.parse(text); answer = text; } catch { note = 'not valid JSON' + (c.ext !== 'json' ? ' (' + c.ext + ' content)' : ''); }
        }
      }
      yield emit('{"question":' + JSON.stringify(question) + body + ',"attempt":' + c.attempt + ',"status":' + c.status + ',"answer":' + (answer ?? 'null') + (note ? ',"answer_note":' + JSON.stringify(note) + ',"original_file":' + JSON.stringify(file) : '') + '}');
    }
  }
  yield '\n]\n';
}
