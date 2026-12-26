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
- **Workers Free compatible.** Both `@cf/cloudflare/clef-flash` and `@cf/google/gemma-4-26b-a4b-it` run within the 10,000-neuron daily free allowance, using `25–26` neurons per run.
- On the Workers Free plan, Browser Run allows 10 minutes of browser time per day and one new Chromium browser every 20 seconds. Past either limit, runs fail with a `429` until the allowance resets.

## Comparison

Measured on 2026-12-26 (and 2026-10-07 to 2026-12-25 for earlier models) on a test Cloudflare account (Workers Free plan, single `GET /` runs against the Playwright movies demo; usage read from Cloudflare's GraphQL Analytics API `aiInferenceAdaptiveGroups`):

| Model | Approach | Calls | Input tokens | Output tokens | Neurons | Time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `@cf/nvidia/nemotron-3-120b-a12b` | Full ARIA tree (untrimmed) | 12 | 279,931 | 3,217 | 13,034 | 1m46s |
| `@cf/qwen/qwen3.8-27b` (low reasoning) | Full ARIA tree (untrimmed) | 9 | 126,599 | 723 | 5,389 | 59.5s |
| `@cf/google/gemma-4-26b-a4b-it` | Full ARIA tree (untrimmed) | 14 | 22,378 | 1,917 | 240 | 49.0s |
| `@cf/google/gemma-4-26b-a4b-it` | Interactive controls + `read_page` | 10 | 16,238 | 1,558 | 190 | 56.2s |
| `@cf/zai-org/glm-4.7-flash` | Trimmed ARIA tree | 12 | 17,456 | 1,233 | 141 | 2m50s |
| `@cf/google/gemma-4-26b-a4b-it` | Trimmed ARIA tree | 8 | 9,384 | 1,919 | 135 | 29.8s |
| `@cf/cloudflare/clef-2` + `@cf/google/gemma-4-26b-a4b-it` | Interactive controls + decision model (2 runs) | 7 | 5,121 | 108 | 104 | 7.8s–10.2s |
| `@cf/cloudflare/clef-flash` + `@cf/google/gemma-4-26b-a4b-it` | Interactive controls + decision model (3 runs) | 7 | 5,121–5,159 | 99–126 | 25–26 | 9.4s–12.7s |
