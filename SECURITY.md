# Security Policy

## Sensitive assets

- **Mapping files and plugin state can reverse anonymization.** They are
  written with `0600` permissions inside `0700` directories and temporary
  files are deleted after use. Do not commit them, share them downstream, or
  paste them into issues.
- The plugin never logs original text or mapping values. Failure notices only
  contain error codes/messages.
- Do not put real personal data in test cases; use synthetic names, numbers
  and addresses.

## Endpoint boundary

- The HaS model endpoint is expected to be local or otherwise trusted. The
  plugin sends original text to it for anonymization; it is part of the trust
  boundary for sensitive data.
- `has_text.py` will connect to whatever `HAS_ANONYMIZER_BASE_URL` /
  `config.baseUrl` points at. Configure it deliberately.

## Reporting

Please open a private issue (or contact the maintainer) for vulnerabilities
instead of publishing exploit details.
