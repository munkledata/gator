# Contribution Guide

Contributions to Gator are welcome! Gator is a fork of BlueBubbles Server, restructured into an
npm workspace (`packages/{protocol,bbd,server,ui,rcs-sidecar}`). Please follow these basics:

* Write clean, commented code
* Follow TypeScript and React best practices
* Keep the `@bluebubbles/protocol` v1 wire contract frozen — changes there must be additive and
  non-breaking (deployed clients depend on it byte-for-byte)

## Prerequisites

* **Git**
* **Node.js 24+** with **npm** (see `.nvmrc`). Use npm, not Yarn — Yarn can hit native-build
  errors on this project.
* **macOS** — the daemon reads the local Messages database and uses macOS-only native modules.
* A code editor with TypeScript, ESLint, and Prettier support (e.g. VS Code).

## Cloning & remotes

This fork lives at <https://github.com/munkledata/gator>. Fork it on GitHub, then:

```bash
git clone git@github.com:<your-username>/gator.git
cd gator
git remote add upstream git@github.com:munkledata/gator.git
git fetch upstream
```

The inherited `development` branch is **unused** — all work targets **`master`** (PRs merge into
`master`).

## Building & running

```bash
npm install                            # installs all workspaces; postinstall rebuilds native addons

# One-time: build the two things the Electron shell expects to exist
npm run build-ui                       # build the UI and copy it where the daemon serves it
npm run build-bbd                      # bundle the daemon the shell forks (dist/daemon-entry.cjs)

npm run start                          # launch the Electron shell (forks the daemon, opens the UI)
```

For fast UI iteration, run the Vite dev server on its own and point a browser at it:

```bash
npm run start -w @bluebubbles/ui       # Vite dev server (talks to a running daemon)
```

## Tests, typecheck & lint

There are three package test suites: `packages/bbd` (node:test, the largest), `packages/protocol`
(node:test, frozen wire contract), and `packages/ui` (Vitest — run with
`npm test -w @bluebubbles/ui`). Root-level build tooling has its own tests too: `npm test` at the
repo root runs `scripts/**/*.test.mjs` (e.g. the version-bump helper). The bbd tests load
`better-sqlite3` as a native addon, so rebuild it for your Node ABI first (the postinstall builds
it against Electron's ABI):

```bash
npm rebuild better-sqlite3
npm test -w @bluebubbles/bbd
```

Typecheck and lint before opening a PR:

```bash
npm run typecheck -w @bluebubbles/bbd
npm run lint -w @bluebubbles/bbd
```

CI runs these on every pull request and on pushes to `master`.

## Secrets: the pre-commit guard

A `pre-commit` hook (`.husky/pre-commit` → `scripts/check-secrets.mjs`) scans the **staged diff**
and blocks the commit if it adds a credential — Google auth cookies, a PEM private key, AWS/GitHub/
Google/Slack tokens, an assigned `api_token`/`password`-style value, or a banned filename
(`cookies.txt`, `session.json`, `.env`, `*.pem`, `*.p12`).

**Why it's strict:** in July 2026 a Google cookie jar was committed and pushed to what was then a
public fork. Rewriting history did **not** undo it — GitHub keeps unreachable commit objects, and
because the repo is a fork, the blob stayed downloadable through the *upstream* repository, which
we don't control. There is no self-service fix once a secret is pushed; it has to be rotated. The
only cheap moment to stop it is before the commit.

Every rule requires an actual **value**, not just a well-known key name, so files that legitimately
discuss these keys (`packages/bbd/src/config/sanitize.ts`, the audit reports, the tests) don't trip
it. If you do hit a false positive:

```bash
git commit --no-verify
```

Please fix the pattern in `scripts/check-secrets.mjs` (and add a case to
`scripts/check-secrets.test.mjs`) rather than making `--no-verify` a habit.

**If you ever do push a secret:** rotate it immediately — assume it is compromised. Do not rely on
a history rewrite. See `docs/SECURITY_REMEDIATION_2026-07-30.md` for the full procedure, including
the GitHub Support request needed to purge the objects.

## Submitting changes

1. Branch off `master`: `git checkout -b <your-name>/<feature>`
2. Commit with a clear message describing the problem and the fix
3. Push to your fork and open a Pull Request against `munkledata/gator` `master`
4. Include: the problem, what your change does, and how you verified it
