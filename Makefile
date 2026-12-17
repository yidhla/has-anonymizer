NODE ?= node
PYTHON ?= python3

.PHONY: check test

check:
	$(NODE) --check index.js
	$(PYTHON) -m py_compile has_text.py
	$(PYTHON) -m py_compile has_text_official/has_text/*.py has_text_official/has_text/commands/*.py

# Requires a reachable HaS endpoint (see README.md).
test: check
	$(NODE) test/plugin-smoke.mjs
