# Contributing

This guide is for contributors working from a fork. Maintainers handle repository settings, labels, and releases.

## Ground rules

- Follow `CODE_OF_CONDUCT.md`. Read it before opening an issue or pull request.
- Search existing issues before starting new work. Comment on an issue before implementing it so effort is not duplicated.
- Use the bug report and feature request issue templates.
- Never put API keys, database tokens, or personal data in issues, pull requests, logs, or code.
- Questions about Agenda itself belong in the Agenda repository. Questions about this driver belong here.

## Pick something to work on

Good first contributions include:

- Documentation fixes and examples.
- Failing tests for behavior that is not covered.
- Small bug fixes with a clear reproduction.

Larger changes should start with an issue where the behavior is agreed before code is written.

## Fork and local setup

Requires Node `>=20.0.0`.

```bash
git clone <your-fork-url>
cd agenda-sqlite-backend
npm install
npm run check
```

`npm run check` runs lint, typecheck, tests, and audit. It must pass before a pull request.

Unit tests use `src/testing.ts` (`mockSQLite()`). They do not need Turso, Resend, or any credential. Do not add tests that require live services.

Useful commands:

| Command                 | Purpose                            |
| ----------------------- | ---------------------------------- |
| `npm run check`         | Run all standard checks            |
| `npm run lint`          | Run ESLint                         |
| `npm run typecheck`     | Compile source and test configs    |
| `npm test`              | Run vitest suite                   |
| `npm run test:coverage` | Run tests with coverage thresholds |
| `npm run build`         | Build `dist/`                      |
| `npm audit`             | Check dependency advisories        |
| `npm pack --dry-run`    | Verify package contents            |

## Make a change

1. Create a short-lived branch from `main`:
   - `feature/<short-name>`
   - `fix/<short-name>`
   - `docs/<short-name>`
   - `chore/<short-name>`
2. Read the source file, its test, and the matching installed Agenda declaration under `node_modules/agenda/dist/types/`.
3. For behavior changes and bug fixes, write a failing test first. Watch it fail, implement the smallest fix, then watch it pass.
4. Keep one logical change per commit. Do not mix refactors with behavior changes.
5. Follow existing code patterns. Do not add dependencies or abstractions without a reason.
6. Update `CHANGELOG.md` for user-visible changes. Breaking changes need a migration note.

The README is the home for design rationale. Keep it aligned with behavior.

## Commit messages

Use Conventional Commits with an imperative subject:

```text
fix(notification): keep outbox cursor across reconnect

Reconnect reset the cursor to MAX(id), dropping notifications published
while the channel was offline.
```

Good types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `build`.

## Open a pull request

Fill in `.github/PULL_REQUEST_TEMPLATE.md`. Include:

- What changed and why.
- The issue it addresses.
- `npm run check` output.
- Compatibility notes if behavior differs from Agenda's official backends.
- A changelog entry for user-visible changes.

Keep the pull request small. Do not commit `dist/`, `node_modules/`, `.env`, logs, database files, pack artifacts, temporary scripts, or generated output.

Maintainers will review the change. Respond to feedback by pushing new commits to your branch. A maintainer merges the pull request.

## Review focus

Reviewers check that:

- Tests pass and the build succeeds.
- SQL values are parameterized and table names pass `assertTableName()`.
- Reads stay bounded in `queryJobs`, `getLogs`, and notification polling.
- No secrets appear in source, tests, docs, or logs.
- `authToken` remains restricted to secure URLs for both `url` and `syncUrl`.
- Local `PRAGMA` statements remain limited to `file:` clients.
- Redaction stays on by default for logs, notification errors, and stored job `failReason` values.
- The library remains trusted-caller only.

## Conduct and security

Code of conduct reports: follow `CODE_OF_CONDUCT.md`. Do not file them as public issues.

Vulnerabilities: follow `SECURITY.md`. Use private reporting; never paste live tokens into a report.

## License

We accept contributions under the MIT license.
