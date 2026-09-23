# cloudflare-examples

Small, self-contained Cloudflare examples, grouped by the tool that deploys them. Where the same app exists for more than one tool, the implementations sit side by side so they can be compared directly.

## Examples

| Example                                                     | CDKTN                                                      | Wrangler                                                         | SST                          |
| ----------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------- |
| Durable Object that publishes to a queue                    | [cdktn/durable-objects-queue](cdktn/durable-objects-queue) | [wrangler/durable-objects-queue](wrangler/durable-objects-queue) |                              |
| R2 upload events logged by a queue consumer                 | [cdktn/upload-events-logger](cdktn/upload-events-logger)   | [wrangler/upload-events-logger](wrangler/upload-events-logger)   |                              |
| Web page screenshot with Browser Run and Playwright         | [cdktn/playwright-screenshot](cdktn/playwright-screenshot) | [wrangler/playwright-screenshot](wrangler/playwright-screenshot) |                              |
| Stagehand agent on Workers AI and Browser Run               |                                                            | [wrangler/playwright-stagehand](wrangler/playwright-stagehand)   |                              |
| Gatekeeper with Workers Cache under its capability bindings | [cdktn/cached-gatekeeper](cdktn/cached-gatekeeper)         |                                                                  |                              |
| API backed by an R2 bucket                                  |                                                            |                                                                  | [sst/api](sst/api)           |
| Hono API backed by an R2 bucket                             |                                                            |                                                                  | [sst/hono-api](sst/hono-api) |

Each example has its own README with prerequisites, deployment, and cleanup. Every example deploys and keeps its state independently; nothing here deploys more than one example at a time.

## Setup

[Install mise](https://mise.jdx.dev/installing-mise.html), which manages Node, pnpm, and OpenTofu for every example, then from the repository root:

```sh
mise install
pnpm install
```

CDKTN examples also need their provider bindings generated once, from the example's directory:

```sh
pnpm gen
```

## Working in the repository

This is a pnpm workspace with a single lockfile. Shared dependency versions live in the `catalog` in `pnpm-workspace.yaml`, and each example refers to them as `catalog:`; a dependency only one example uses is declared in that example alone.

```sh
pnpm lint                                   # Biome across the whole repository
pnpm check                                  # lint, typecheck, test, and synth/bundle, example by example
pnpm --filter ./wrangler/upload-events-logger check   # one example
```

Run an example's deploy, dev, and destroy commands from its own directory, as its README describes.

### Version exceptions

- `wrangler/durable-objects-queue` and `wrangler/upload-events-logger` run their tests inside the Workers runtime through `@cloudflare/vitest-plugin`, which peers on Vitest 4. They use the `vitest4` catalog until the plugin supports Vitest 5.
- `constructs` stays on 10.7 because `cdktn` 0.24 peers on `<10.8.0`.
- `wrangler/playwright-stagehand` stays on Stagehand 2.5 and Zod 3. [Browser Run supports only Stagehand v2.5.x](https://developers.cloudflare.com/browser-run/stagehand/): v3 and later are not Playwright-based and cannot drive a Browser Run session.

## License

[MIT](LICENSE)
