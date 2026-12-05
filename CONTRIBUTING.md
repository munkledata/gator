# Contribution Guide

Contributions to Gator are welcome! Gator is a fork of BlueBubbles Server, restructured into an
npm workspace (`packages/{protocol,bbd,server,ui,rcs-sidecar}`). Please follow these basics:

- Write clean, commented code
- Follow TypeScript and React best practices
- Keep the `@bluebubbles/protocol` v1 wire contract frozen — changes there must be additive and
  non-breaking (deployed clients depend on it byte-for-byte)

## Prerequisites

- **Git** and **Git LFS** (`brew install git-lfs` on macOS)
- **Node.js 24.19.0** with **npm 11.19.0** (see `.nvmrc` and `packageManager`). Use npm, not
  Yarn — Yarn can hit native-build errors on this project.
- **Apple Silicon Mac running macOS 15 or later** — Intel development and runtime are unsupported;
  the daemon reads the local Messages database and uses ARM64 macOS-only native modules.
- **Go 1.26.11 or newer** and **Python 3** — `npm test` also runs the RCS sidecar's Go tests
  (`packages/rcs-sidecar/go.mod` sets the Go version) and one Python test file.
- A code editor with TypeScript, ESLint, and Prettier support (e.g. VS Code).

## Cloning & remotes

This fork lives at <https://github.com/munkledata/gator>. Fork it on GitHub, then:

```bash
git lfs install --skip-repo
git clone git@github.com:<your-username>/gator.git
cd gator
git lfs pull
git remote add upstream git@github.com:munkledata/gator.git
git fetch upstream
```

Run `git lfs install --skip-repo` before cloning so Git LFS registers its global filters without
replacing this repository's hooks. Install-time scripts are disabled, so run
`npm run hooks:install` after `npm ci --ignore-scripts` to activate the checked-in checkout, merge, commit,
and push bridges under `.husky`. They call the installed `git-lfs` hooks and fail clearly when
Git LFS is missing.

The inherited `development` branch is **unused** — all work targets **`master`** (PRs merge into
`master`).

## Building & running

```bash
corepack enable npm                    # make `npm` follow packageManager
corepack install                       # install the pinned npm 11.19.0
npm ci --ignore-scripts                # install the exact locked workspaces
npm run hooks:install                  # explicitly activate the checked-in Git hooks
npm rebuild better-sqlite3 --ignore-scripts=false  # build the Node ABI used by daemon tests
node node_modules/electron/install.js  # download Electron's own app, checked against the locked
                                       # checksums (npm ci never does)

# One-time: build the two things the Electron shell expects to exist
npm run build-ui                       # build the UI and copy it where the daemon serves it
npm run build-bbd                      # bundle the daemon the shell forks (dist/daemon-entry.cjs)

npm run start                          # launch the Electron shell (forks the daemon, opens the UI)
```

For isolated UI work with mocks or fixtures, you can run Vite on its own. It cannot replace the
Electron integration path because a plain browser does not receive the shell's per-boot session
credential. For integrated UI changes, rerun `npm run build-ui` and restart Electron.

```bash
npm run start -w @bluebubbles/ui       # isolated Vite UI on http://localhost:3000
```

## Tests, typecheck & lint

There are three package test suites: `packages/bbd` (node:test, the largest), `packages/protocol`
(node:test, frozen wire contract), and `packages/ui` (Vitest). The root commands also cover the
repository scripts, both Go modules, and the direct Python operations runner. The bbd tests load
`better-sqlite3` as a native addon, so rebuild it for your Node ABI first (`.npmrc` deliberately
blocks all other install-time scripts):

```bash
npm rebuild better-sqlite3 --ignore-scripts=false
npm test -w @bluebubbles/bbd
```

Run the gate before opening a PR. There is no hosted CI; these commands are the gate:

```bash
npm test       # all root/workspace/Go/Python tests
npm run check # npm test plus every typecheck, lint, build, and the UI bundle budget
```

Right after it builds the UI, `npm run check` checks it against the size budget in
`scripts/check-ui-bundle.mjs`. Today the budget allows at most 625 KiB of JavaScript on first load
and 854 KiB in total; a comment next to the total says why it stays there. The check also fails if
any UI JavaScript contains Zod, because the dashboard trusts the daemon's own response check. Raise a
budget only on purpose, in its own commit, and write the reason in a comment next to the number.

The separate `npm run package:smoke` command assembles and verifies an unpacked macOS app without
publishing or using a signing identity. Its last step runs Electron's own app, which the
`node node_modules/electron/install.js` setup step above downloads. GitHub Actions is disabled for
this repository and its workflows were retired on 2026-11-06. Before a release also run the browser
suite (`npm run -w @bluebubbles/ui test:e2e`) and `npm run check:security`: the npm audits against
`config/audit-allowlist.json`, Go formatting, vet, tests and `govulncheck` for both RCS modules, the
secret scan when `gitleaks` is installed, and the sidecar proof (the tracked `gator-rcs` binary
rebuilt from the committed source and compared byte for byte). Dependency updates arrive as
Dependabot pull requests (`.github/dependabot.yml`) and are merged only after those local checks
pass. Publishing to GitHub is disabled: `npm run release` fails closed; production is deployed from
local signed builds as `docs/PROD_OPS.md` describes.

## Secrets: the pre-commit guard

A `pre-commit` hook (`.husky/pre-commit` → `scripts/check-secrets.mjs`) scans the **staged diff**
and blocks the commit if it adds a credential — Google auth cookies (including the JSON form saved
in `rcs-session.json`), a PEM private key, an AWS, GitHub, Google or Slack token, an assigned
`api_token`/`password`-style value (JSON keys included), or a banned filename: `cookies.txt`,
`*session.json`, `.env`, key files (`*.pem`, `*.p12`, `*.pfx`, `*.keystore`, keychains), databases
(`*.db`, `*.sqlite`, `*.sqlite3` and their `-wal`/`-shm`/`-journal` files), `*-private.*` and
anything under `FindMyKeys/`. File names are checked for binary files too. The root `.gitignore`
also ignores the state files that hold credentials or messages (databases, `*session.json`,
`FindMyKeys/` and key files), so those do not show up in `git status`. Still never copy Gator's
app-state folder into the repository: its other folders, such as `cache/` and `error-reports/`, are
not ignored.

The guard reads the staged diff with fixed options, so personal git settings such as `diff.noprefix`,
`diff.external`, `core.quotePath` or `core.bigFileThreshold` cannot change what it sees. It also reads
every staged file as text, so a file that git would otherwise show only as "Binary files … differ"
(for example because of a `-diff` or `binary` attribute) is still scanned. If git cannot show it the
staged changes at all (for example outside a repository, or when the staged diff, binary files
included, is larger than 64 MiB), it blocks the commit rather than letting it through unchecked.

After the secret check, the same hook runs each workspace's ESLint configuration against only the
staged UI, protocol, daemon, and Electron files. It does not run Prettier, auto-fix files, tests, or
builds, so an unstaged edit is never rewritten and the slower checks stay in `npm run check`.

**Why it's strict:** in July 2026 a Google cookie jar was committed and pushed to what was then a
public fork. Rewriting history did **not** undo it — GitHub keeps unreachable commit objects, and
because the repo is a fork, the blob stayed downloadable through the _upstream_ repository, which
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
