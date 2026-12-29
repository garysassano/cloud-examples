# cdk-agentcore-web-search

CDK app that deploys a web-grounded Q&A API: `POST` a question (with optional domain, publication date, and country filters) to `/ask`, and an Amazon Bedrock model searches the live web through the [Amazon Bedrock AgentCore Web Search API](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/web-search-api.html) (`InvokeWebSearch`) and returns a cited JSON answer with its sources.

Unlike the AgentCore Gateway Web Search connector, `InvokeWebSearch` runs directly over IAM with no gateway to provision and no third-party search API key to manage.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
  - The target Region must support the [AgentCore Web Search API](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/web-search-api.html) and [Amazon Ergo-1.0](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html) (`global.amazon.ergo-1.0`).
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain.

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

Post a question to the `WebSearchApiUrl` output. Optional request fields apply caller-enforced search guardrails (`includeDomains`, `excludeDomains`, `publishedAfter`, `publishedBefore`, `maxResults`, and `country`):

```sh
curl -sS -X POST <WebSearchApiUrl> \
  -H 'Content-Type: application/json' \
  -d '{
    "question": "How many free monthly web search queries does Amazon Bedrock AgentCore include, and what is the price after them?",
    "includeDomains": ["aws.amazon.com"],
    "publishedAfter": "2026-11-01T00:00:00Z",
    "maxResults": 5
  }' | jq
```

You can also ask an open web question with an ISO 3166-1 alpha-2 `country` hint and no domain filter:

```sh
curl -sS -X POST <WebSearchApiUrl> \
  -H 'Content-Type: application/json' \
  -d '{
    "question": "What is Amazon Ergo-1.0 and when was it launched?",
    "maxResults": 3,
    "country": "US"
  }' | jq
```

The response returns the grounded `answer` with inline markdown links, deduplicated `sources` (`title`, `url`, `publishedAt`), the `searches` executed against `InvokeWebSearch`, and aggregated Bedrock token `usage`. Measured on 2026-12-29 in `eu-west-1` with `global.amazon.ergo-1.0` across two single-search requests (cold and warm, 2 Converse rounds each), end-to-end latency was 5.0–5.6s using ~380 uncached input tokens, ~1,500–2,300 cache-write tokens, and ~410–660 output tokens.

A body without a non-empty `question`, with an invalid filter, or with any unexpected field returns `400`.

## Cleanup

```sh
pnpm destroy
```

This removes every stack resource, including the function's log group.

## Architecture Diagram

![Architecture Diagram](./src/assets/arch-diagram.svg)

## Application Details

- `agentcore-web-search-api`
  - A Regional REST API whose `POST /ask` method uses a Lambda proxy integration with `ResponseTransferMode.STREAM` and a 5-minute timeout, lifting the integration past API Gateway's 29-second buffered limit without a quota increase.
  - The stage throttles requests to 5 per second with a burst of 10 because the API is public and every request spends Bedrock tokens and web search queries.
- `agentcore-web-search-function`
  - The [handler](./src/functions/agentcore-web-search/index.ts) validates the request body with Zod, runs up to 4 `Converse` tool-use rounds (capped at 6 `InvokeWebSearch` calls per request) on `global.amazon.ergo-1.0`, and streams the final JSON response through `awslambda.HttpResponseStream.from`.
  - Caller-supplied `includeDomains`, `excludeDomains`, `publishedAfter`, `publishedBefore`, `maxResults`, and `country` constraints are enforced in handler code on every `InvokeWebSearch` call (`webSearchId: "web-search.v1"`), so the model can narrow date bounds or result counts but cannot loosen them.
  - Both the inline markdown citations in `answer` and the structured `sources` list retain and surface source titles and URLs, matching the [AgentCore Web Search acceptable use](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/web-search-api.html) requirement.
  - `maxTokens` is set to `8192` because Ergo-1.0 always reasons at a fixed effort level and draws reasoning tokens from the output limit.
  - The role follows the three-statement [global cross-Region inference policy](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html) for `bedrock:InvokeModel` on `global.amazon.ergo-1.0`, and grants `bedrock-agentcore:InvokeWebSearch` only on `arn:aws:bedrock-agentcore:<region>:aws:tool/web-search.v1` (using the literal `aws` account ID for the AWS-managed tool).
