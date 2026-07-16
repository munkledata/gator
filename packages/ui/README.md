# Gator Server UI

`@bluebubbles/ui` is the Gator server's admin dashboard — a single-page app that runs
"as a browser pointed at localhost": it talks to the `bbd` daemon over HTTP + Socket.IO
exactly as a phone client would, plus a few host-only actions via the Electron shell's
`window.bbShell` bridge. The production build is copied into the daemon's static dir and
served by `bbd` (`npm run build-ui` from the repo root).

## Stack

- **Vite** (build + dev server) · **React 18** + **TypeScript**
- **Mantine 7** (UI components, dark-mode) · **Redux Toolkit** + **react-redux** (state)
- **react-router-dom** (HashRouter) · **socket.io-client** (live events)
- Tested with **Vitest** (jsdom + Testing Library) and **Playwright** (E2E)

## Develop

```bash
npm run start -w @bluebubbles/ui        # Vite dev server on http://localhost:3000
                                        # (talks to a running daemon over HTTP/Socket)
npm run build -w @bluebubbles/ui        # production build → packages/ui/build
```

## Test

```bash
npm test -w @bluebubbles/ui             # Vitest (co-located *.test.ts(x))
npm run test:coverage -w @bluebubbles/ui  # v8 coverage; a 70% line/statement floor is enforced
npm run test:e2e -w @bluebubbles/ui     # Playwright
```
