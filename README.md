# Cooper Raw Records Retriever

Rewritten from scratch. Policy: **ask, then record.** Cooper responses are
stored byte-for-byte as received. No filtering, no editing, no truncation, no
silent substitutions. Every suppression is a visible log entry, and every
original option is kept.

## Files

- `index.html` — the entire UI
- `app.mjs` — orchestration, OAuth, sending, search, export
- `questions.mjs` — question normalization (all conflicts recorded, none silent)
- `transport.mjs` — raw HTTP ask-and-record layer
- `zip.mjs` — dependency-free ZIP builder (store mode, byte-exact files)

## Running

The app must be served over HTTP (not opened as file://), because the OAuth
redirect must return to this page:

    python -m http.server 8000

then open http://localhost:8000/. No build step, no dependencies.

## Question module format (JSON)

A module is an array of question objects, or one object with `variables` and
`questions`:

    [
      { "kind": "metadata", "accept": "application/fhir+json" },
      { "kind": "patient-read", "accept": "application/fhir+json" },
      { "kind": "baseline", "accept": "application/fhir+json",
        "fallbackTypes": ["Condition", "Observation", "DiagnosticReport"] },
      { "path": "Observation?patient=${patient}&code=${term}",
        "accept": "application/fhir+json", "variables": { "code": "1234-5" } },
      { "requests": [ { "path": "Patient/${patient}" } ],
        "steps":    [ { "url": "https://example.org/x" } ] }
    ]

Variable substitution is raw (not URL-encoded) for module variables; terms from
the term-template generator are URL-encoded when generated. If a variable is
missing, the question produces an explicit error entry — no request is made,
nothing is silently skipped.

## What the rewrite changed vs. the described behavior

1. Variable substitution (patient override) still happens for access context,
   but each replacement is shown on the entry as an override row
   (`patient: submitted -> authenticated`) and can be disabled with a checkbox.
2. Field conflicts (path vs url, path vs steps, kind vs steps/requests) still
   resolve the same way, but every ignored field is listed on the entry as
   "ignored: <field> (reason)".
3. A metadata/baseline question with a custom `accept` now retains that Accept
   value.
4. Generated questions (baseline and term-template) are held in a visible,
   separately clearable list with per-question source labels, and their
   inclusion in "Send every question" is a checkbox.
5. Search defaults to showing the complete matching record with no size
   limit and no cap on match count; a +/-60-character snippet mode is
   selectable. Base64 `Attachment.data` blocks can be searched via a decoded
   copy while the stored bytes remain untouched.
6. Response bodies are stored as the exact bytes received (streamed, with
   `.partial` marking on interrupted downloads). Display and search use decode
   copies; exports are byte-exact.
7. The MIME-to-extension map was expanded (png, jpg, gif, tif, svg, webp,
   mp3, wav, mp4, zip, ...) so images keep proper extensions; unknown types
   still get `.bin`. Filenames only — response contents are never modified.
8. Response headers and body sections are expanded by default (checkbox).
9. Only the button of the running operation is disabled. Search, Download ZIP,
   and Save to folder operate on a snapshot and stay available during
   retrieval. The old lock-all behavior is an option ("Lock all controls").
10. Authorization endpoint override, token endpoint override, discovery via
    `.well-known/smart-configuration` then `metadata`, PKCE, and all
    app-generated timestamps (createdAt, attemptedAt, receivedAt, finishedAt)
    are preserved.
11. ZIP export layout is preserved: `APP_REQUEST_LOGS/requests.json`,
    `APP_REQUEST_LOGS/submitted_inputs.json`, and byte-exact bodies under
    `ORIGINAL_COOPER_RESPONSES/`.

## Notes

- The token response, endpoints, and session info are app-side records, not
  clinical data; none of the timestamps in the logs come from Cooper's records.
- The ZIP builder stores files uncompressed (max ~4 GB / 65,535 entries).
- Auto-discovery requires the server to allow CORS from this page's origin;
  if it does not, fill both endpoint overrides manually.
