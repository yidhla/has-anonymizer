# Credits / Upstream

## Official HaS anonymizer skill

- **XuanwuSkill / `has-anonymizer` v1.0.3** (ClawHub):
  <https://clawhub.ai/XuanwuSkill/has-anonymizer>
- Source package: `https://clawhub.ai/api/download?slug=has-anonymizer&ownerHandle=xuanwuskill&version=1.0.3`
  (zip sha256 `51a71b38e58c344f0c4d3152602d24dd04e61294e68fa0e4baa9b6f7ffe980f5`)
- License: **MIT-0**
- `has_text_official/has_text/` is a verbatim copy of the official skill's
  `scripts/has_text/` directory (tests and `__pycache__` omitted). See
  `docs/OFFICIAL.md`.

## HaS models

- HaS_Text_0209 text model: <https://huggingface.co/xuanwulab/HaS_Text_0209_0.6B_Q8>
  (model card license: Apache-2.0)
- HaS_Image_0209 image model (not vendored here): <https://huggingface.co/xuanwulab/HaS_Image_0209_FP32>

The models are **not** bundled in this repository. The optimized prompt
templates in `has_text_official/has_text/prompts.py` come from the official
skill and must be matched exactly.

## DeepSeek Harness

- Host plugin APIs: <https://github.com/deepseek-ai/deepseek-harness>
  (plugin hooks `system-prompt/assemble`, `agent/pre-step`, `llm/stream`;
  generic context projection via the context-editor plugin's
  `applyOverlay` / `injectUserMessage`).
