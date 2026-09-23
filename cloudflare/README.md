# cloudflare-examples

Small, self-contained Cloudflare examples. Where an app exists for more than one tool, the implementations sit side by side for comparison.

## Examples

- **Durable Objects queue:** a Durable Object publishes to a queue. [CDKTN](cdktn/durable-objects-queue) · [Wrangler](wrangler/durable-objects-queue)
- **Upload events logger:** R2 upload events are consumed from a queue and logged to another bucket. [CDKTN](cdktn/upload-events-logger) · [Wrangler](wrangler/upload-events-logger)
- **Playwright screenshot:** Browser Run and Playwright screenshot a web page. [CDKTN](cdktn/playwright-screenshot) · [Wrangler](wrangler/playwright-screenshot)
- **Playwright Stagehand:** a Stagehand agent browses with Browser Run, guided by Workers AI. [Wrangler](wrangler/playwright-stagehand)
- **Cached gatekeeper:** an agent gateway with Workers Cache beneath its capability bindings. [CDKTN](cdktn/cached-gatekeeper)
- **R2 API:** an API that stores and serves objects in R2. [SST](sst/api) · [SST with Hono](sst/hono-api)

Each example's README covers its prerequisites, deployment, and cleanup, and every example deploys independently.

## Setup

[Install mise](https://mise.jdx.dev/installing-mise.html), which provides Node, pnpm, and OpenTofu, then from the repository root:

```sh
mise install
pnpm install
```

CDKTN examples also need `pnpm gen`, once, in the example's directory to generate provider bindings.

## Development

This is a pnpm workspace with one lockfile. Shared dependency versions live in the `catalog` in `pnpm-workspace.yaml`.

```sh
pnpm lint                                           # Biome across the repository
pnpm check                                          # lint, typecheck, test, and synth or bundle every example
pnpm --filter ./wrangler/upload-events-logger check # one example
```

A few versions are held back on purpose:

- Vitest 4 for `wrangler/durable-objects-queue` and `wrangler/upload-events-logger` (the `vitest4` catalog), because `@cloudflare/vitest-plugin` does not support Vitest 5 yet.
- `constructs` 10.7, because `cdktn` 0.24 requires `<10.8.0`.
- Stagehand 2.5 and Zod 3 for `wrangler/playwright-stagehand`, because [Browser Run supports only Stagehand 2.5.x](https://developers.cloudflare.com/browser-run/stagehand/).
