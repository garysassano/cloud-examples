# wrangler-webmcp-ai-sdk

Wrangler app that drives a [WebMCP](https://developers.cloudflare.com/browser-run/features/webmcp/)-enabled website with [Workers AI](https://developers.cloudflare.com/workers-ai/) (`@cf/google/gemma-4-26b-a4b-it`) and the Vercel AI SDK over Cloudflare Browser Run's native binding — supporting both Chrome Lab and [Kitesurf](https://github.com/cloudflare/kitesurf) over raw CDP without bundling Playwright or Puppeteer.

### Related Apps

- [wrangler/playwright-ai-sdk](../playwright-ai-sdk) - Uses `@cloudflare/playwright` and accessibility-tree snapshots to drive sites that do not expose WebMCP tools.
- [wrangler/playwright-anthropic-sdk](../playwright-anthropic-sdk) - Uses `@cloudflare/playwright` and Claude's browser toolset on Browser Run.
- [wrangler/kitesurf-quick-actions](../kitesurf-quick-actions) - Calls Kitesurf Quick Actions for one-shot extraction without a multi-step agent loop.

## Prerequisites

- **_Cloudflare:_**
  - Must have set the `CLOUDFLARE_API_TOKEN` variable in your local environment, with the `Workers Scripts:Edit` and `Account Settings:Read` permissions.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages Node and pnpm.

## Installation

```sh
mise install
pnpm install
```

## Deployment

```sh
pnpm run deploy
```

## Usage

Open the `workers.dev` URL from the deployment output. Both endpoints open Google Chrome Labs' [L'Atelier Hotel Chain](https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/) WebMCP demo in a Browser Run session (Chrome Lab by default, or Kitesurf with `?browser=kitesurf`):

```sh
# Inspect the WebMCP tools registered by the page (no Workers AI call)
curl -sS https://<worker>.workers.dev/tools

# Inspect WebMCP tools using Kitesurf instead of Chrome Lab
curl -sS "https://<worker>.workers.dev/tools?browser=kitesurf"

# Run the Gemma 4 26B WebMCP agent (defaults to location=Paris, amenity=breakfast)
curl -sS https://<worker>.workers.dev/

# Run the full multi-step WebMCP agent on Kitesurf
curl -sS "https://<worker>.workers.dev/?browser=kitesurf&location=Paris&amenity=breakfast"
```

The agent response includes `X-Browser-Engine`, `X-WebMCP-Steps`, and `X-WebMCP-Tools-Called` headers so you can inspect the backend, step count, and sequence of page tools invoked. If the run fails (for example, if the Workers Free Chromium rate limit is hit on Chrome Lab), the Worker returns `502` with `{ "error": ... }` and still closes the browser session.

## Cleanup

```sh
pnpm wrangler delete
```

## Architecture Diagram

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./src/assets/arch-diagram-dark.svg">
  <img alt="Architecture Diagram" src="./src/assets/arch-diagram.svg">
</picture>

## Application Details

- **No Playwright or Puppeteer bundle.** `src/cdp.ts` speaks raw CDP over a WebSocket acquired through the native `env.BROWSER` binding — no Playwright bundle and no external API token. Total upload size is `1,462 KiB` (`259 KiB` gzipped), compared to `6,073 KiB` (`1,195 KiB` gzipped) for [`wrangler/playwright-ai-sdk`](../playwright-ai-sdk).
- **Two Browser Run CDP backends (`?browser=chrome-lab` | `kitesurf`).**
  - **Chrome Lab (default):** Acquires a session via `env.BROWSER.script(..., { lab: true })`, opens a page-scoped CDP WebSocket via `env.BROWSER.connectSession(sessionId, { targetId })`, and closes the session in `finally` with `env.BROWSER.closeSession(sessionId)`.
  - **Kitesurf (`?browser=kitesurf`):** Upgrades a browser-level CDP WebSocket directly through `env.BROWSER.fetch("http://fake.host/v1/devtools/browser?browser=kitesurf", { headers: { Upgrade: "websocket" } })`, attaches to a page target via `Target.attachToTarget({ targetId, flatten: true })`, and runs the entire multi-step WebMCP loop while that WebSocket stays open — closing the socket cleans up the stateless Kitesurf instance automatically and avoids Chromium's Free-tier 1-browser-per-20s launch limit.
- **Dynamic WebMCP tool discovery.** After enabling the `WebMCP` CDP domain (`WebMCP.enable`) and navigating to the page, the client tracks `WebMCP.toolsAdded` and `WebMCP.toolsRemoved` events live. Each turn of the agent loop converts the currently registered `document.modelContext` tools into Vercel AI SDK tools (`jsonSchema(...)`) backed by `WebMCP.invokeTool` and `WebMCP.toolResponded`. When `search_location` navigates to the results page, newly registered tools (`filter_search_results`, `get_hotel_search_results`, `reset_filters`) become available automatically on the next turn.
- **No navigation tool exposed to the model.** Because the Worker navigates to the demo URL directly and only gives the model the page's declared WebMCP tools plus the terminal `report_hotels` tool, the model cannot browse off-site or inject selectors.
- **Workers Free compatible.** Uses `@cf/google/gemma-4-26b-a4b-it` through `createAI` from `agents/models/ai-sdk`. On the Workers Free plan, Browser Run allows 10 minutes of browser time per day and one new Chromium session every 20 seconds on Chrome Lab; Kitesurf runs back-to-back without hitting that Chromium launch limit.

## Comparison

Measured on 2026-12-26 (and 2026-12-25 for Quick Actions) on a test Cloudflare account (Workers Free plan):

| Example | Browser engine | Upload (gzip) | Live test result |
| --- | --- | --- | --- |
| `wrangler/webmcp-ai-sdk` | Chrome Lab (raw CDP + WebMCP) | 1,462 KiB (259 KiB) | `/tools`: 2.97s (3 tools); `/`: returned `Montmartre Suites` ($160/night, breakfast); back-to-back hit Free-tier 429 |
| `wrangler/webmcp-ai-sdk` (`?browser=kitesurf`) | Kitesurf (raw CDP + WebMCP) | 1,462 KiB (259 KiB) | `/tools`: 2.41s–2.99s (3 tools, no 429s); `/`: 49.6s, 7 steps, 86 Neurons, returned `Montmartre Suites` ($160/night, breakfast) |
| `wrangler/playwright-ai-sdk` | Chromium (`@cloudflare/playwright`) | 6,073 KiB (1,195 KiB) | `/`: 10.3s median (3 runs), 7 calls, 25 Neurons (`clef-flash` + `gemma-4-26b-a4b-it`) on the Playwright movies demo |
| `wrangler/kitesurf-quick-actions` | Kitesurf (`env.BROWSER.quickAction`) | 3.45 KiB (1.33 KiB) | `/tree`: 5.57s; `/json`: 10.16s (one-shot, no multi-step agent loop) |

Use `wrangler/webmcp-ai-sdk` when target sites expose structured `document.modelContext` tools. Use [`wrangler/playwright-ai-sdk`](../playwright-ai-sdk) for multi-step interaction on conventional sites without WebMCP, and [`wrangler/kitesurf-quick-actions`](../kitesurf-quick-actions) for one-shot extraction or screenshots from a known URL.
