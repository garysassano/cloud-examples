# cloud-examples

[![License](https://img.shields.io/github/license/garysassano/cloud-examples)](LICENSE)
[![Node.js 26](https://img.shields.io/badge/Node.js-26-5FA04E?logo=nodedotjs&logoColor=white)](mise.toml)
[![pnpm 12](https://img.shields.io/badge/pnpm-12-F69220?logo=pnpm&logoColor=white)](mise.toml)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](pnpm-workspace.yaml)
[![OpenTofu 1](https://img.shields.io/badge/OpenTofu-1-FFDA18?logo=opentofu&logoColor=black)](mise.toml)

A workshop of AWS and Cloudflare examples, from a single function to multi-account apps. Each one is kept on current releases and revised when AWS or Cloudflare ship something new, so the examples double as a place to try those features out. They are grouped by provider and then by the tool that deploys them:

- [`aws/`](aws/): AWS, with [`cdk/`](aws/cdk/) and [`cdktn/`](aws/cdktn/).
- [`cloudflare/`](cloudflare/): Cloudflare, with [`wrangler/`](cloudflare/wrangler/) and [`cdktn/`](cloudflare/cdktn/).

Each example has its own README, and apps built with more than one tool link to their counterparts.

The repository is a single pnpm workspace; `pnpm check` from the root lints, typechecks, tests, and builds every example, and `pnpm --filter "./aws/**" check` limits it to one provider. Examples that read credentials or account IDs from the environment refuse to synthesize without them; each one's README lists what it needs.
