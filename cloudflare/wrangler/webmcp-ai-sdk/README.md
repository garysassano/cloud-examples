# wrangler-webmcp-ai-sdk

Wrangler app that drives a [WebMCP](https://developers.cloudflare.com/browser-run/features/webmcp/)-enabled website with [Workers AI](https://developers.cloudflare.com/workers-ai/) (`@cf/google/gemma-4-26b-a4b-it`) and the Vercel AI SDK over Cloudflare Browser Run's typed binding — without bundling Playwright or Puppeteer.

### Related Apps

- [wrangler/playwright-ai-sdk](../playwright-ai-sdk) - Uses `@cloudflare/playwright` and accessibility-tree snapshots to drive sites that do not expose WebMCP tools.
- [wrangler/kitesurf-quick-actions](../kitesurf-quick-actions) - Zero-dependency Worker using `env.BROWSER.quickAction()` on Kitesurf or Chromium for one-shot extraction, Markdown, accessibility trees, and screenshots.
- [wrangler/playwright-anthropic-sdk](../playwright-anthropic-sdk) - Uses `@cloudflare/playwright` and Claude's browser toolset on Browser Run.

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

Open the `workers.dev` URL from the deployment output. Both endpoints open Google Chrome Labs' [L'Atelier Hotel Chain](https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/) WebMCP demo in a Browser Run Chrome Lab session:

```sh
# Inspect the WebMCP tools registered by the page (no Workers AI call)
curl -sS https://<worker>.workers.dev/tools

# Run the Gemma 4 26B WebMCP agent (defaults to location=Paris, amenity=breakfast)
curl -sS https://<worker>.workers.dev/

# Override the search location or amenity
curl -sS "https://<worker>.workers.dev/?location=Paris&amenity=breakfast"
```

The agent response includes `X-WebMCP-Steps` and `X-WebMCP-Tools-Called` headers so you can inspect the step count and sequence of page tools invoked. If the run fails (for example, if the Workers Free Browser Run rate limit is hit), the Worker returns `502` with `{ "error": ... }` and still closes the browser session.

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

- **No Playwright or Puppeteer bundle.** `src/cdp.ts` acquires a [Chrome Lab](https://developers.cloudflare.com/browser-run/features/lab/) session with `env.BROWSER.script(..., { lab: true })`, opens a page-scoped CDP WebSocket via `env.BROWSER.connectSession(sessionId, { targetId })`, and closes the session in `finally` with `env.BROWSER.closeSession(sessionId)`. Total upload size is `1,459 KiB` (`258.6 KiB` gzipped), compared to `6,052 KiB` (`1,189.8 KiB` gzipped) for [`wrangler/playwright-ai-sdk`](../playwright-ai-sdk).
- **Dynamic WebMCP tool discovery.** After enabling the `WebMCP` CDP domain (`WebMCP.enable`) and navigating to the page, the client tracks `WebMCP.toolsAdded` and `WebMCP.toolsRemoved` events live. Each turn of the agent loop converts the currently registered `document.modelContext` tools into Vercel AI SDK tools (`jsonSchema(...)`) backed by `WebMCP.invokeTool` and `WebMCP.toolResponded`. When `search_location` navigates to the results page, newly registered tools (`filter_search_results`, `get_hotel_search_results`, `reset_filters`) become available automatically on the next turn.
- **No navigation tool exposed to the model.** Because the Worker navigates to the demo URL directly and only gives the model the page's declared WebMCP tools plus the terminal `report_hotels` tool, the model cannot browse off-site or inject selectors.
- **Workers Free compatible.** Uses `@cf/google/gemma-4-26b-a4b-it` through `createAI` from `agents/models/ai-sdk`. On the Workers Free plan, Browser Run allows 10 minutes of browser time per day and one new Chromium session every 20 seconds; past either limit, requests return `502` wrapping Browser Run's `429`.

## Comparison

Measured on 2026-12-25 on a test Cloudflare account (Workers Free plan, `@cf/google/gemma-4-26b-a4b-it`):

| Example | Browser engine | Upload (gzip) | Live test result |
| --- | --- | --- | --- |
| `wrangler/webmcp-ai-sdk` | Chrome Lab (raw CDP + WebMCP) | 1,459 KiB (259 KiB) | `/tools`: 2.51s (3 tools); `/`: returned `Montmartre Suites` ($160/night, breakfast) |
| `wrangler/playwright-ai-sdk` | Chromium (`@cloudflare/playwright`) | 6,052 KiB (1,190 KiB) | `/`: 29.8s, 8 calls, 135 Neurons on the Playwright movies demo |
| `wrangler/kitesurf-quick-actions` | Kitesurf (`env.BROWSER.quickAction`) | 3.45 KiB (1.33 KiB) | `/tree`: 5.57s; `/json`: 10.16s (one-shot, no multi-step agent loop) |

Use `wrangler/webmcp-ai-sdk` when target sites expose structured `document.modelContext` tools. Use [`wrangler/playwright-ai-sdk`](../playwright-ai-sdk) for multi-step interaction on conventional sites without WebMCP, and [`wrangler/kitesurf-quick-actions`](../kitesurf-quick-actions) for one-shot extraction or screenshots from a known URL.
