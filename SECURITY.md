# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |

Older versions are not maintained. Upgrade to the latest 0.1.x patch release before reporting an issue.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository. Do not open a public issue for a vulnerability, credential, or secret.

Include:

- Affected version and Node version.
- Database mode: local SQLite file or remote libsql/Turso.
- Minimal reproduction and impact.
- Any suggested fix.

Never include live tokens, API keys, or personal data. Maintainers will review the report privately and coordinate a fix and disclosure.

## Scope

This policy covers `agenda-sqlite-backend` source, tests, and published packages. It does not cover Agenda itself, `@libsql/client`, or a consuming application.

## Security model

This library is trusted-caller only. It provides no authentication, authorization, or tenant isolation. Callers must enforce those controls before allowing untrusted users to enqueue or query jobs.

The library parameterizes SQL, validates table identifiers, bounds reads, enforces secure URLs for `authToken`, and redacts common secret formats from logs, notification errors, and stored job `failReason` values by default. Redaction is a best-effort safeguard, not a guarantee for arbitrary secret formats.
