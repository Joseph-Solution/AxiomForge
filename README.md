# AxiomForge

AxiomForge is a local-first knowledge tool: notes, the blocks inside them and the relations between them live in one graph, and the editor and the whiteboard are views over it. It runs in the browser (data in IndexedDB) and as a Tauri desktop app (data in SQLite).

## Install, run and test

You need [Bun](https://bun.sh/) 1.4 or newer, [Rust](https://rustup.rs/) (stable) and the [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your system. Use Bun only, not npm, yarn or pnpm.

```bash
bun install
bun run dev                  # in the browser: http://localhost:5173
bun tauri dev                # as a desktop app
bun test                     # unit and store tests (builds the Rust store)
bun run typecheck
bun run lint
bun run build
bun tauri build --no-bundle  # the release app, which the desktop end-to-end flows drive
bun run e2e                  # end-to-end flows, browser and desktop (the desktop half needs Windows)
```

## Licence

Copyright (c) 2026 Joseph-Solution. All rights reserved. No licence is granted.
