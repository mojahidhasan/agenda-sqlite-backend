## Summary

What changed and why?

Closes #

## Type of change

- [ ] Bug fix (`fix`)
- [ ] New feature (`feat`)
- [ ] Documentation (`docs`)
- [ ] Refactor or chore (`refactor`/`chore`)
- [ ] Breaking change — requires a major version bump

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm audit`
- [ ] Added or updated tests for behavior changes

Paste the relevant command output below. Remove secrets before pasting logs.

## Compatibility

- [ ] No change to public API or defaults
- [ ] Behavior change documented in `CHANGELOG.md`
- [ ] Installed Agenda 6.2.8 declarations checked against the change

## Checklist

- [ ] One logical change; no mixed refactor and behavior change
- [ ] SQL values parameterized; table names validated
- [ ] Reads remain bounded
- [ ] Secrets not added to source, tests, docs, or logs
- [ ] Redaction remains on by default
- [ ] No `dist/`, `.env`, logs, or temporary scripts committed
