# cdk-lambda-durable-functions-telemetry

CDK app that runs a chained [Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) workflow across two runtimes — an order workflow in Node.js 26 and a payment workflow in Rust — and observes both with the [Durable Execution Telemetry Exporter](https://docs.aws.amazon.com/durable-execution/sdk-reference/observability/telemetry/exporter/).

The exporter is a plugin for each runtime's durable execution SDK (`@aws/durable-execution-sdk-js-telemetry-exporter` in Node.js and `aws-durable-execution-sdk-telemetry-exporter` in Rust) that runs in the function's own process. When an execution ends, both plugins write records in the same schema (`recordType`: `DurableExecutionTelemetry`, `schemaVersion`: `1.0`) with the execution's status, timing, input, output, error, and every step, wait, and chained invoke. This app sends every record from both functions to three shared destinations: each function's log group for CloudWatch Logs Insights, a DynamoDB table for lookups by execution, and an S3 bucket that Athena queries through a Glue table.

### Related Apps

- [cdk/lambda-durable-functions-otel](../lambda-durable-functions-otel) - Traces a Node.js and a Python durable function as one trace with the OpenTelemetry plugin instead of exporting records.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for `eu-central-1`, where the app is pinned.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain (including Rust and `cargo-lambda`).

## Installation

```sh
mise install
pnpm install
```

## Development

The Rust payment workflow includes local unit tests powered by the SDK's `LocalRunner` (no AWS credentials or wall-clock waits required):

```sh
cargo test --manifest-path src/functions/payment-workflow/Cargo.toml
```

## Deployment

```sh
pnpm run deploy
```

## Usage

Start 100 executions, or pass another count:

```sh
pnpm start-executions
pnpm start-executions 500
```

Each execution starts in the Node.js `durable-order-workflow` and chains into the Rust `durable-payment-workflow`. Orders above 1,000 are declined in the Rust payment workflow (about one in five fails `authorize-payment`, and the Node.js order workflow releases the inventory reservation). Approved orders wait 5 seconds in Rust's `settlement-window` and capture the payment with retries.

### CloudWatch Logs Insights

Each record is a JSON line in `/aws/lambda/durable-order-workflow` and `/aws/lambda/durable-payment-workflow`. To list the slowest failed Rust payment executions, run this query on `/aws/lambda/durable-payment-workflow`:

```text
filter message like /DurableExecutionTelemetry/
| parse message '"executionName":"*"' as executionName
| parse message '"status":"*"' as status
| parse message '"durationMs":*,' as durationMs
| filter status = "FAILED"
| display executionName, status, tonumber(durationMs) as ms
| sort ms desc
```

### DynamoDB

The table keeps every record from both functions, keyed by execution ARN (`pk`) and emit time (`sk`). To read the error of every failed payment execution:

```sh
aws dynamodb scan --region eu-central-1 --table-name durable-order-telemetry \
  --filter-expression '#status = :failed' \
  --expression-attribute-names '{"#status": "status"}' \
  --expression-attribute-values '{":failed": {"S": "FAILED"}}' \
  --query 'Items[].[functionName.S, executionName.S, error.M.name.S, error.M.message.S]' \
  --output table
```

The [telemetry MCP server](https://docs.aws.amazon.com/durable-execution/sdk-reference/observability/telemetry/mcp/) lets an agent list, read, and query the same records. To add it to Claude Code:

```sh
claude mcp add durable-telemetry \
  --env DURABLE_TELEMETRY_DESTINATION_TYPE=dynamodb \
  --env DURABLE_TELEMETRY_DYNAMODB_TABLE_NAME=durable-order-telemetry \
  --env DURABLE_TELEMETRY_REGION=eu-central-1 \
  -- npx -y @aws/durable-execution-sdk-js-telemetry-mcp
```

The server asks you to confirm that its credentials are read-only before its first query, because the agent writes the queries.

### Athena

The S3 exporters in both Node.js and Rust write one object per execution under `durable-execution-telemetry/year=/month=/day=`. To see how every operation behaved across both runtimes:

```sh
id=$(aws athena start-query-execution --region eu-central-1 \
  --work-group durable-order-telemetry \
  --query-execution-context Database=durable_order_telemetry \
  --query-string "SELECT functionname, op.name, count(*) AS runs,
      count_if(op.status = 'FAILED') AS failed, max(op.attempt) AS max_attempt,
      approx_percentile(op.durationms, 0.5) AS p50_ms
    FROM durable_execution_telemetry CROSS JOIN UNNEST(operations) AS t(op)
    GROUP BY functionname, op.name ORDER BY functionname, op.name" \
  --query QueryExecutionId --output text)
until aws athena get-query-execution --region eu-central-1 --query-execution-id "$id" \
  --query QueryExecution.Status.State --output text | grep -qvE 'QUEUED|RUNNING'; do sleep 1; done
aws athena get-query-results --region eu-central-1 --query-execution-id "$id" \
  --query 'ResultSet.Rows[*].Data[*].VarCharValue' --output text
```

Measured on 2026-12-25 in `eu-central-1` across 20 chained executions (`pnpm start-executions 20`), where waits and chained invokes have no attempt count:

```text
functionname              name               runs  failed  max_attempt  p50_ms
durable-order-workflow    charge-payment     20    4                    5657
durable-order-workflow    release-inventory  4     0       1            0
durable-order-workflow    reserve-inventory  20    0       2            0
durable-order-workflow    validate-order     20    0       1            0
durable-payment-workflow  authorize-payment  20    4       1            26
durable-payment-workflow  capture-payment    16    0       2            25
durable-payment-workflow  settlement-window  16    0                    5000
```

### Lambda APIs

Lambda keeps each execution's history for a day. Listing by function takes a version, not the alias:

```sh
version=$(aws lambda get-alias --region eu-central-1 --function-name durable-order-workflow \
  --name live --query FunctionVersion --output text)
aws lambda list-durable-executions-by-function --region eu-central-1 \
  --function-name durable-order-workflow --qualifier "$version" \
  --query 'DurableExecutions[].[DurableExecutionName, Status]' --output text
```

## Cleanup

```sh
pnpm destroy
```

This removes every stack resource, including both functions, their aliases and log groups, the table, the bucket with its records and Athena results, the Glue database and table, and the Athena workgroup. Lambda creates the bucket auto-delete function's log group outside the stack, so it remains until you delete it.

## Architecture Diagram

![Architecture Diagram](./src/assets/arch.svg)

## Application Details

- `durable-order-workflow`
  - A Node.js 26 function on arm64, with `durableConfig` set, which can only be set when the function is created. Each invocation may run for 30 seconds; an execution, waits included, may run for 15 minutes.
  - Durable functions accept only qualified invocations, so `start-executions` invokes the `live` alias, which points at the latest published version. An execution stays on the version it started on, even if the alias moves while it waits.
  - The [workflow](./src/functions/order-workflow/index.ts) validates the order, reserves inventory with up to five attempts, and invokes `durable-payment-workflow:live` with `context.invoke`. During the chained invoke, the order function suspends without compute until the Rust payment execution ends; if the payment fails, it runs `release-inventory` and returns `declined`.
  - `start-executions` names each order execution after its order ID, so starting the same order twice does not start a second execution.
- `durable-payment-workflow`
  - A Rust function (`provided.al2023` on arm64) built with `cargo-lambda-cdk`, using `aws-durable-execution-sdk` and `aws-durable-execution-sdk-telemetry-exporter` (with only the `dynamodb` and `s3` Cargo features enabled).
  - The [workflow](./src/functions/payment-workflow/src/main.rs) authorizes the payment once with `StepSemantics::AtMostOnce` and `RetryDecision::Stop` (declining orders above 1,000 with `TypedError::new(PaymentDeclinedError(...))`), waits 5 seconds in `settlement-window`, and captures the payment with up to five attempts.
- Telemetry
  - Both plugins emit one record per execution when it ends (`on-complete`, the default) in the same `DurableExecutionTelemetry` `1.0` schema, so both functions' records land in the same DynamoDB table and Athena table without schema adapters.
  - Each function's role may only `PutItem` to the table and `PutObject` under the exporter's prefix. The log exporter writes to standard output and needs no permissions. A failed export never fails the execution.
- Athena
  - The Glue table uses partition projection, so Athena computes each day's partition from the S3 key layout, and a new day needs no crawler or `MSCK REPAIR TABLE`.
  - The JSON SerDe is case-sensitive, with a mapping for each camelCase key, so keys inside `input` and `output` keep their case for `json_extract_scalar`.
  - The workgroup writes query results under `athena-results/`, outside the table's location, so queries never read their own results back as records.
- Quotas
  - Lambda's default durable function quotas in `eu-central-1` include 3,000 invocations per second that start an execution, 5 million running executions, and 300 `GetDurableExecution` and 150 `ListDurableExecutionsByFunction` requests per second. US East (N. Virginia), US West (Oregon), and Europe (Ireland) have twice these defaults. See [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html#durable-functions-quotas).

## Comparison

Measured on 2026-12-25 in `eu-central-1` across 20 chained executions (`1,024 MB`, `arm64`):

| | Node.js 26: `durable-order-workflow` | Rust (`provided.al2023`): `durable-payment-workflow` |
| --- | --- | --- |
| **SDK & telemetry plugin** | `@aws/durable-execution-sdk-js` + `@aws/durable-execution-sdk-js-telemetry-exporter` | `aws-durable-execution-sdk` 1.2 + `aws-durable-execution-sdk-telemetry-exporter` 1.0 |
| **Exporter dependencies** | Imports AWS SDK clients for every destination supported by the exporter (8 client packages in `package.json`, bundled with `bundleAwsSDK: true`) | Every exporter is behind a Cargo feature (`features = ["dynamodb", "s3"]`), so only DynamoDB and S3 clients are compiled |
| **Error typing in records** | Custom `Error` subclass; requires `keepNames: true` in esbuild so minification preserves class names | `durable::TypedError::new(PaymentDeclinedError(...))` records the Rust type name directly on the wire |
| **Local testing** | Vitest / Jest with JS test runner | `cargo test` with `durable::test_util::LocalRunner` (replays waits instantly without wall-clock sleep) |
| **Cold start (`initDurationMs`)** | 239–242 ms | 34–43 ms |
| **Peak memory (`maxMemoryUsedMB`)** | 124–129 MB | 29–30 MB |
| **Artifact size** | 787 KB JS bundle (runs on managed `nodejs26.x` runtime) | 12 MB stripped static `bootstrap` binary (`provided.al2023`) |
