# wrangler-playwright-ai-sdk

Wrangler app in which a Workers AI decision model (`@cf/cloudflare/clef-flash`) chooses each browser action on a Cloudflare Browser Run session over Playwright, while a text model (`@cf/google/gemma-4-26b-a4b-it`) supplies search input and extracts the final JSON.

### Related Apps

- [wrangler/playwright-anthropic-sdk](../playwright-anthropic-sdk) - Uses `@cloudflare/playwright` and Claude's browser toolset on Browser Run.
- [wrangler/webmcp-ai-sdk](../webmcp-ai-sdk) - Drives WebMCP-enabled sites over raw CDP on Chrome Lab or Kitesurf with Workers AI, without bundling Playwright.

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

Open the `workers.dev` URL from the deployment output. A `GET /` opens the [Playwright movies demo](https://debs-obrien.github.io/playwright-movies-app/), searches for "Furiosa", opens the matching movie, and reports its details as JSON. Response headers `X-Decision-Model` and `X-Steps` record the decision model and action count.

If the run fails, the Worker answers `502` with `{ "error": ..., "trace": [...] }` and still closes the browser.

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

- **Hybrid decision + text loop.** On each step, `src/browserTools.ts` captures Playwright's public AI accessibility snapshot (`page.ariaSnapshot({ mode: "ai" })`) and extracts a compact numbered list of interactive controls (`link`, `button`, `search`, `textbox`, etc., resolved with `page.getByRef()`). `src/index.ts` sends that numbered table and action history to `ai.decision("@cf/cloudflare/clef-flash")` via the AI SDK's `experimental_decide` to choose both the action (`click`, `type`, or `done`) and the target element in one decision call.
- **Text model only when generating text.** `@cf/google/gemma-4-26b-a4b-it` (with reasoning disabled via `reasoningEffort: null` and `chatTemplateKwargs: { enable_thinking: false }`) is called only when an action needs text to type (`type_text` tool) and once at the end to extract `MovieInfo` from `page.locator("body").innerText()` (`report_movie` tool).
- **Host allowlist.** A Playwright route refuses every page-level navigation off `ALLOWED_HOSTS`, whether typed, clicked, or redirected.
- **Workers Free compatible.** Measured on 2026-12-26 on a test Cloudflare account (3 runs, Workers Free plan): **25–26 neurons/run** (`4` Clef Flash calls + `3` Gemma 4 calls, `5,121–5,159` input tokens, `99–126` output tokens) in **9.4s–12.7s** — 5× fewer neurons and ~3× faster than driving the full trimmed accessibility tree with Gemma 4 alone (`135` neurons, `29.8s`).
- On the Workers Free plan, Browser Run allows 10 minutes of browser time per day and one new Chromium browser every 20 seconds. Past either limit, runs fail with a `429` until the allowance resets.
