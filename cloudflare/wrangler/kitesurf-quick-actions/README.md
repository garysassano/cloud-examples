# wrangler-kitesurf-quick-actions

Zero-dependency Wrangler app that calls Cloudflare Browser Run's typed `env.BROWSER.quickAction()` binding on [Kitesurf](https://github.com/cloudflare/kitesurf) (Cloudflare's stateless, Workers-native browser for AI agents) or Chromium to extract structured JSON, accessibility trees, Markdown, and screenshots from a page without bundling Playwright or Puppeteer.

### Related Apps

- [wrangler/playwright-ai-sdk](../playwright-ai-sdk) - Uses `@cloudflare/playwright` and Workers AI for multi-step interactive browsing on Chromium.
- [wrangler/webmcp-ai-sdk](../webmcp-ai-sdk) - Drives WebMCP-enabled sites over raw CDP on Chrome Lab with Workers AI, without bundling Playwright.
- [wrangler/playwright-anthropic-sdk](../playwright-anthropic-sdk) - Uses `@cloudflare/playwright` and Claude's browser toolset on Chromium.
- [wrangler/playwright-screenshot](../playwright-screenshot) - Drives a multi-step TodoMVC flow with Playwright and returns a PNG screenshot.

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

Open the `workers.dev` URL from the deployment output. All endpoints default to the Furiosa movie page on Debbie O'Brien's [Playwright movies demo](https://debs-obrien.github.io/playwright-movies-app/) and render with Kitesurf (`browser: "kitesurf"`):

```sh
# List endpoints and query parameters
curl -sS https://<worker>.workers.dev/

# Extract typed movie JSON (uses Workers AI internally)
curl -sS https://<worker>.workers.dev/json

# Fetch the accessibility tree (agent-ready)
curl -sS https://<worker>.workers.dev/tree

# Fetch page Markdown
curl -sS https://<worker>.workers.dev/markdown

# Capture a PNG screenshot
curl -sS https://<worker>.workers.dev/screenshot -o furiosa.png

# Compare against Chromium instead of Kitesurf
curl -sS "https://<worker>.workers.dev/tree?browser=chromium"
```

Every action response preserves Browser Run's `X-Browser-Ms-Used` header and adds `X-Browser-Engine: kitesurf` (or `chromium`). Pass `?url=<https-url>` to target another page on the allowlisted hosts (`debs-obrien.github.io`, `example.com`).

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

- **No browser automation library.** The Worker has zero runtime dependencies (`3.45 KiB` upload / `1.33 KiB` gzipped, compared to `~6 MiB` for `@cloudflare/playwright`) because it calls `env.BROWSER.quickAction()` directly on the `BrowserRun` binding.
- **Kitesurf by default.** Passing `browser: "kitesurf"` routes the quick action to [Kitesurf on Browser Run](https://developers.cloudflare.com/browser-run/kitesurf/) instead of Chromium. Leaving `browser` unset (`?browser=chromium`) uses Browser Run's standard Chromium pool.
- **Structured extraction (`/json`).** Calls `env.BROWSER.quickAction("json", ...)` with a prompt and JSON Schema (`MovieInfo`), which renders the page at `waitUntil: "networkidle0"` and extracts the JSON via Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast` by default).
- **Allowlist.** Only `GET` requests to hosts in `ALLOWED_HOSTS` are accepted so the Worker cannot be used as an open proxy.

## Comparison

Measured on 2026-12-25 on a test Cloudflare account against the Furiosa movie page (`waitUntil: "networkidle0"`, single call per endpoint):

| Endpoint | Engine | Wall time | `X-Browser-Ms-Used` | Payload | Notes |
| --- | --- | --- | --- | --- | --- |
| `/tree` | Kitesurf | 5.57s | 4,411 ms | 5.4 KB JSON | Ran 4 back-to-back calls with no 429s |
| `/markdown` | Kitesurf | 5.62s | 4,247 ms | 12.6 KB JSON | |
| `/screenshot` | Kitesurf | 5.89s | 4,271 ms | 841 KB PNG | |
| `/json` | Kitesurf | 10.16s | 5,702 ms | 1.1 KB JSON | Exact movie title, year, rating, genres, duration |
| `/tree` | Chromium | 2.58s | 1,596 ms | 5.3 KB JSON | Immediate follow-up Chromium call hit Free-tier 429 (1 browser / 20s) |

Use Quick Actions (with Kitesurf or Chromium) for one-shot extraction, accessibility trees, Markdown, or screenshots from a known URL. Use [`wrangler/playwright-ai-sdk`](../playwright-ai-sdk) when the agent needs multi-step interaction (searching, clicking, filling forms) across pages.
