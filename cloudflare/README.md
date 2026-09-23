# cloudflare-examples

Small, self-contained Cloudflare examples, grouped by the tool that deploys them: `cdktn/`, `sst/`, and `wrangler/`. Each example has its own README, and apps built with more than one tool link to their counterparts.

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
