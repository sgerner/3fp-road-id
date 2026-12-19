# Server text handling audit

Reviewed production JavaScript under `src/lib/server` on 2026-12-19. Grouped
named helpers by body, then compared coercion, truncation and encoding rules.
The maintenance risk is inconsistent fixes across copies. This review did
not establish an exploitable issue.

- All 24 `safeTrim` definitions and 10 one-argument `cleanText` definitions
  convert nullish input to an empty string and trim other values after
  string conversion. Share one unary helper. Keep it separate from the
  length-aware helper because array callbacks receive an index.
- Nine length-aware cleaners across social, accounting, membership, media,
  donations and merch use slice semantics for any truthy limit. Share that
  rule and preserve existing named exports. Keep positive-only limits,
  nonzero defaults, SMS null-byte removal and case folding local.
- Eight HTML encoders repeat the five replacements in `src/lib/markdown.js`.
  Reuse its encoder, retaining pre-trimming for sponsorship, volunteer
  notifications and domain receipts. Subscriber and invite templates pass
  strings or fallbacks. Preserve URL validation separately from encoding.
- Donations and merch share a string-only email check. Give it a
  payment-specific name so it cannot be mistaken for the stricter domain
  or membership handoff checks.

## Verification

Compared all 53 original helpers with their replacements on representative
inputs including nullish values, numbers, arrays, Unicode, HTML punctuation,
invalid addresses and zero or negative limits. The subscriber and invite
encoders previously converted an explicit null to the word “null”. Their
call sites supply strings, so the comparison excluded null for those two
helpers. The shared encoder would render it as empty text.

The targeted run across 18 test files had 191 passes, nine skips and no
failures. `text.test.js` covers the shared contracts.
