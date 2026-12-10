# AGENTS.md

Instructions for AI coding tools working in this repository: repo-specific conventions, commands, and strict rules. Explicit user requests override this file. Keep it short and current — when a rule here stops being true, update the rule in the same change.

Companion docs: `README.md` (user guide), `docs/PRODUCT.md` (problem, personas, scope), `docs/ARCHITECTURE.md` (layout and data flow), `docs/ADR.md` (decision history).

## Project snapshot

ESM TypeScript package (`agenda-sqlite-backend`) implementing Agenda v6's `AgendaBackend` interface on SQLite/libsql/Turso via `@libsql/client`. Node `>=20.0.0`. Single package; no nested `AGENTS.md` needed.

| Area                                     | Files                                                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| Public API (changing either is breaking) | `src/index.ts`, `./testing` subpath (`src/testing.ts`)                              |
| Job repository                           | `src/SQLiteJobRepository.ts`                                                        |
| Job logger                               | `src/SQLiteJobLogger.ts`                                                            |
| Notifications                            | `src/SQLiteNotificationChannel.ts`                                                  |
| Redaction                                | `src/redact.ts`                                                                     |
| Schema DDL                               | `src/schema.ts`                                                                     |
| Public types                             | `src/types.ts`                                                                      |
| Composition root                         | `src/SQLiteBackend.ts`                                                              |
| Tests                                    | `test/*.test.ts`, using `mockSQLite()` from `src/testing.ts`                        |
| Human docs                               | `README.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `SECURITY.md` |

## Source of truth

Installed Agenda declarations and runtime win over memory and over the upstream guide. Before using any Agenda API, read the matching declaration:

- `node_modules/agenda/dist/types/JobRepository.d.ts`
- `node_modules/agenda/dist/types/NotificationChannel.d.ts`
- `node_modules/agenda/dist/types/JobLogger.d.ts`
- `node_modules/agenda/dist/types/AgendaBackend.d.ts`
- `node_modules/agenda/dist/types/JobQuery.d.ts`

Upstream driver guide, background only: https://github.com/agenda/agenda/blob/main/docs/custom-database-driver.md

If guide and installed interface conflict, follow the installed interface and note the conflict.

## Commands

Run from the repository root:

```bash
npm install
npm run check        # lint + typecheck + tests + audit
npm run typecheck
npm run build
npm test
npm run test:coverage
npm audit
npm pack --dry-run
npx vitest run test/SQLiteNotificationChannel.test.ts   # one focused suite
```

Do not add formatting config or new lint plugins without explicit approval.

## Boundaries

Always:

- Work from the repository root with Node `>=20.0.0`.
- Read the source file, its test, and the matching installed Agenda declaration before editing.
- For behavior changes and bug fixes, write a failing test, watch it fail, make the smallest fix, then watch it pass.
- Run the validation for the change before declaring done.
- Treat SQL input, job data, log metadata, and notification payloads as untrusted.

Never:

- Put tokens, API keys, or secrets in source, tests, docs, logs, or git history.
- Commit `dist/`, `node_modules/`, `.env`, logs, database files, pack artifacts, or temporary scripts.
- Disable or delete a failing test to make the suite green.
- Add authentication or tenant isolation to this library. It is trusted-caller only.

Ask first before:

- Publishing, pushing, creating a remote, or changing tags.
- Adding a dependency or a lint/CI config.
- Changing public defaults, options, or behavior documented in `README.md`.
- Running tests that need live Turso, Resend, or other credentials.

## Development process

Loop: understand → decide → slice → test → review → ship.

- **Before code:** restate the task, surface assumptions, read source, test, and installed type. Ask only if the answer changes design.
- **Decide:** smallest complete change. No new abstraction, option, dependency, or config without a need. Record deviations.
- **Build in thin slices.** Each slice: failing test → smallest fix → green test → behavior-preserving refactor → focused and full checks.
- **Gate each slice:** edge cases, security boundaries, simplicity, bounded work, and compatibility with callers, docs, and changelog.
- **Finish:** fresh verification, diff review, atomic commit, CI green. Release only with version, changelog, tag, and approval.
- **Never:** guess APIs, disable tests, mix refactor with feature, add auth or tenancy, or claim done without evidence.

## Code rules

- Parameterize every SQL value. Table names must pass `assertTableName()` and be quoted.
- Keep reads bounded: `queryJobs` honors `maxQueryLimit`; `getLogs` clamps `limit`/`offset`; polling uses a fixed batch.
- Keep `redactSecrets` enabled by default for repository `failReason` storage, the logger, and the notification channel.
- `authToken` requires a secure URL for both `url` and `syncUrl`: `libsql:`, `https:`, or `wss:`.
- Remote libsql clients reject local `PRAGMA`. Run `PRAGMA` only when `client.protocol === 'file'`.
- Use `libsql://`, not `turso://`; `@libsql/client` rejects `turso:`.
- Keep the logger lazy: schema is created on first use, not in `setClient()`.
- Unit tests must use `mockSQLite()` and never require network credentials.
- One logical change per commit. Conventional Commits, imperative subject, why in the body when not obvious.
- No new dependency for a few lines. Never `npm audit fix --force`. Verify dependency changes with `npm ls` and a green suite.

## Invariants; do not regress

- Retention deletes only delivered rows (`id <= cursor`) and runs after delivery.
- Polling cursor initializes once; reconnect preserves pending notifications and subscribers.
- Poll failures emit `error` and trigger reconnect.
- Empty `ids`/`names` filters match nothing, even beside a singular `id`/`name` filter.
- `saveJob` with a vanished `_id` returns the original job without inserting a duplicate.
- Stale locks are reclaimed even when `nextRunAt` is null or in the future.
- `getQueueSize` uses strict `< now`.
- Metadata redaction covers class instances, BigInt, arrays, and a total character budget.
- Default notification source is unset; an Agenda instance name is used when present.

## Change map

| Change                     | Touch these files                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| New backend option         | `src/types.ts`, `src/SQLiteBackend.ts`, consuming class, `README.md`, tests                             |
| Schema change              | `src/schema.ts`, `SQLiteJobRepository.connect()`, `test/schema.test.ts`, `CHANGELOG.md`                 |
| Notification change        | `src/SQLiteNotificationChannel.ts`, notification tests, `README.md`                                     |
| Logger or redaction change | `src/SQLiteJobLogger.ts`, `src/redact.ts`, `src/SQLiteJobRepository.ts` (failReason only), logger tests |
| Public export change       | `src/index.ts`, `README.md`, `CHANGELOG.md`                                                             |

## Validation by change type

- Code or test change: `npm run check` and `npm run format:check`. If formatting fails, run `npm run format`, then both checks again.
- Schema change: also run `npm run build`.
- Docs-only change: no test run needed.
- Release: all checks plus `npm pack --dry-run`.

Fix every failure before finishing. Report only commands run for the current change.

## Live integration checks

Real-world validation happens in a separate consumer app, not in this package's test suite. The email-worker demo used for live Turso and local SQLite runs lives outside this repo at `../agenda-email-worker-demo` in this workspace. Its credentials stay in its own `.env`; never copy them here. Sending real email or writing to a shared Turso database is an external side effect: ask before running it.

## Skills

Use the matching skill available in your environment. Skill names differ between agents.

- Behavior change or bug fix: use the test-first skill.
- Framework or API question: verify against official docs and installed types.
- Input, redaction, or dependency review: use the security-review skill.
- Refactor: use the simplification skill if present; preserve behavior.
- Before merge: use the review skill to check the diff.
- Before claiming completion: run the verification skill or its equivalent.
- Commit messages: use the commit-message skill if present.

If no matching skill exists, follow the same discipline directly.

## Contribution and release

`CONTRIBUTING.md` is the guide for contributors working from a fork. `CODE_OF_CONDUCT.md` governs conduct; `SECURITY.md` defines private vulnerability reporting. README carries the design rationale. GitHub settings, labels, and releases are maintainer-only; agents do not publish, push to `main`, or trigger releases.

## Definition of done

Required tests observed red then green, validation passed for the change type, no secrets or unrelated files in the diff, and public docs updated if behavior changed.
