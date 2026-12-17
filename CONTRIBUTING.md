# Contributing

## Layout

- `index.js` — DSH Host plugin: hook wiring, language-matched types, tag guide,
  fail-open/atomic masking, stream restoration.
- `has_text.py` — transport-only entry point over the official text CLI.
- `has_text_official/` — verbatim official `has_text` package. **Do not edit
  algorithm files here**; adapt only in `has_text.py` (or vendor a new official
  release with its checksum recorded in `docs/OFFICIAL.md`).
- `test/plugin-smoke.mjs` — real-hook smoke test against a live HaS endpoint.
- `docs/` — behavior, official-source notes, rule mapping, benchmarks.

## Checks before opening a PR

```bash
make check        # node --check + python compile
make test         # smoke test; needs HAS_ANONYMIZER_BASE_URL / config.baseUrl
```

CI runs `make check` only (the model endpoint is not available on GitHub
runners).

## Rules

- Do not commit credentials, real mapping files, original private text, LAN
  addresses or personal paths; tests must use synthetic data.
- Keep the official prompt templates byte-for-byte identical.
- Behavior changes update `docs/DETAIL.md`, `docs/SKILL-PLUGIN.md` and the
  smoke test in the same commit.
- Commit style: concise imperative, e.g. `feat: ...`, `fix: ...`, `docs: ...`.
