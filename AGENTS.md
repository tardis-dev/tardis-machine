# tardis-machine

Public npm package and Docker image. Locally runnable server providing HTTP and WebSocket APIs for tick-level historical market data replay and consolidated real-time cryptocurrency market data streaming. Uses `tardis-dev` under the hood.

## Build & Test

Use the Node.js version from `.nvmrc` and its bundled npm.

```bash
npm run build          # tsc
npm test               # build + type-check tests + node:test
npm run test:update-snapshots
npm run check-format   # prettier check
```

The default suite uses five-minute raw and one-minute normalized historical replays. Keep complete raw WebSocket snapshots because they are regression coverage for the public replay protocol. Test replay slices are cached in `~/.cache/tardis-machine-test` so fresh worktrees avoid re-downloading fixtures; remove that directory (`rm -rf ~/.cache/tardis-machine-test`) to reset the test cache. Set `RUN_LIVE_TESTS=1` to include upstream authorization and broad real-time exchange diagnostics.

## Editing Rules

- Keep API behavior compatible with public docs — this is a published npm package
- Preserve backpressure handling in WebSocket paths
- Maintain mapper correctness in `src/ws/subscriptionsmappers.ts`
- Avoid heavy synchronous logic on request paths
- Run the repo formatter/check-format before handoff and before staging, committing, or opening a PR. Do not run Prettier after every edit by default.

## Validation

- `npm run build && npm test`
- `npm run check-format`

## Operational Docs

- [ARCHITECTURE.md](ARCHITECTURE.md) — dual-server design, HTTP/WS routing, session management
- [ADD_NEW_EXCHANGE.md](ADD_NEW_EXCHANGE.md) — consume new `tardis-dev` exchange support and add native replay subscription mapping

## Publishing

Published via GitHub Actions (`publish.yaml`). Do not publish manually unless explicitly requested.
If npm publishing succeeds but the Docker build fails, verify the version is public and run `publish_docker.yaml` for that existing version.

## Keeping Docs Current

When you change code, check if any docs in this repo become stale as a result — if so, update them. When following a workflow doc, if the steps don't match reality, fix the doc so the next run is better.
