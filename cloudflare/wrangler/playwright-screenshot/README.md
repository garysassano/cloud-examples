# wrangler-playwright-screenshot

Wrangler app that takes a web page screenshot using Browser Run with Playwright.

### Related Apps

- [cdktn/playwright-screenshot](../../cdktn/playwright-screenshot) - Built with CDKTN instead of Wrangler.
- [wrangler/kitesurf-quick-actions](../kitesurf-quick-actions) - Takes screenshots (and extracts JSON, Markdown, or accessibility trees) with `env.BROWSER.quickAction()` on Kitesurf or Chromium without bundling Playwright.

## Architecture Diagram

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./src/assets/arch-diagram-dark.svg">
  <img alt="Architecture Diagram" src="./src/assets/arch-diagram.svg">
</picture>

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

## Cleanup

```sh
pnpm wrangler delete
```
