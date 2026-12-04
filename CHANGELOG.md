# Changelog

## [0.2.0] - 2026-12-04

- Thinking levels follow OmniRoute's `thinking` flag instead of its name-based `reasoning` guess.
- `off` sends `reasoning_effort: "none"`, so thinking really turns off, and pi-effort's `/effort default` sends nothing.
- Effort variants such as `chatgpt/gpt-6.2-sol-high` offer only their own tier, so Pi no longer overrides the suffix. `-ultra` variants show as `max`.
- `no-think/` models have no thinking levels.

## [0.1.0] - 2026-12-04

- First release: model discovery, `/login omniroute`, and named server profiles with `/omniroute`.
