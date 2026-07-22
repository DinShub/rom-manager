# ROM Manager

Desktop manager for an ES-DE style ROM library — Angular 22 in the renderer,
Electron in the shell, all filesystem work behind a typed IPC boundary.

## Layout

```
electron/            main process + preload (TypeScript, bundled by esbuild)
src/shared/          contract shared by both processes: IPC types, tasks, logging
src/app/core/ipc/    renderer-side IPC client and task store
src/app/pages/       lazy-loaded routes
scripts/             build helpers
```

## Running

```bash
npm run desktop       # ng serve + Electron pointed at the dev server
npm start             # renderer only, in a browser (desktop features disabled)
```

In a plain browser tab `window.romManager` is absent; the UI stays usable and says
so instead of failing.

## Building and packaging

```bash
npm run build         # renderer (ng build) + main/preload (typecheck + esbuild)
npm run package       # Windows installer + portable build into release/
npm run package:dir   # unpacked build, for a quick smoke test
```

## Testing

```bash
npm test              # Vitest, via ng test
npm run typecheck:electron
```

## IPC in one paragraph

Channels, payloads, and the error shape live in `src/shared/ipc/contract.ts`, which
both processes import — a channel cannot be added on one side only, and the preload
allow-list is proven complete at compile time. Calls return an
`{ok: true, value} | {ok: false, error}` envelope rather than rejecting, so failures
cross the boundary with a code intact. Long jobs (scan, scrape, export) run as
cancellable tasks that stream progress events and are observed as signals through
`TaskService`.
