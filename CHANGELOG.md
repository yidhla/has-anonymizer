# Changelog

## 2026-12-17

### 0.5.0 — official skill turned into a DSH plugin

- Renamed the plugin to `has-anonymizer` (same name as the official skill) and
  started this GitHub repository for development.
- `has_text.py` now runs the official `has_text.has_text:main()` CLI with only
  the model transport substituted (OpenAI-compatible endpoint, optional
  `temperature`/`max_tokens`/timeout). All official CLI arguments, JSON output
  and error contracts are preserved.
- Types follow the official rule: Chinese text uses Chinese type names,
  non-Chinese text uses English type names; compact language-specific default
  open-set types; `config.types` override supported.
- Inject the official tag-format explanation once per session whenever masked
  text is forwarded to a model.
- Incremental hide with existing mapping; official mapping save permissions
  (0600) and 0700 directories for plugin state.
- Masked runtime-context sections are renamed so DSH `refreshContext()` cannot
  re-resolve unmasked provider text.
- Fail-open robustness: whole-step atomic masking, circuit breaker, time
  budget and context-editor failure notices.
- Stream restoration follows the official Tool-Seek semantics.
- Smoke test `test/plugin-smoke.mjs` (real hooks + real endpoint) covering
  masking, tag guide, overlay, English types, stream restore, permissions and
  fail-open.
