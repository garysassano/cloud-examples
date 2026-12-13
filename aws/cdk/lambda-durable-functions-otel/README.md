# cdk-lambda-durable-functions-otel

CDK app that traces two [Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html), one in Node.js 26 and one in Python 3.15, as a single trace with the durable execution SDK's [OpenTelemetry plugin](https://docs.aws.amazon.com/durable-execution/sdk-reference/observability/opentelemetry/), and logs and measures them with [Powertools for AWS Lambda](https://docs.aws.amazon.com/powertools/).

An order workflow in TypeScript validates an order, reserves inventory, and starts a payment workflow in Python with a chained invoke. The payment workflow authorizes the payment, waits for a settlement window, and captures it. Each execution suspends and resumes across several invocations, and the plugin in each function gives all of them the same trace ID, so CloudWatch shows the order, the payment, and Lambda's own segments as one trace. Powertools writes their logs, with the trace and span IDs on every line, and their metrics.

### Related Apps

- [cdk/lambda-durable-functions-telemetry](../lambda-durable-functions-telemetry) - Exports one record per execution with the Durable Execution Telemetry Exporter instead of traces.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for `eu-central-1`, where the app is pinned.
  - Must have enabled [Transaction Search](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Enable-TransactionSearch.html) in `eu-central-1`, so that CloudWatch accepts spans on its OTLP endpoint.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain.
- **_Docker:_**
  - Must be [installed](https://docs.docker.com/get-docker/) in your system and running at deployment, to bundle the Python function.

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

Start 20 executions, or pass another count:

```sh
pnpm start-executions
pnpm start-executions 50
```

The script prints each execution's trace ID. Orders above 1,000 are declined, so about one in five is, and each execution takes 10 to 30 seconds. Every inventory and capture attempt can fail and be retried.

### Traces

In the CloudWatch console, open **Transaction Search** and search for a trace ID. **Group by nodes** nests the spans under their parents.

The spans are also in the `aws/spans` log group. To list a trace's spans from the AWS CLI, set `trace` to an ID the script printed, without the `1-` prefix and the dash in the middle:

```sh
trace=6b1e83f80239896b004a997772cbead3
id=$(aws logs start-query --region eu-central-1 --log-group-name aws/spans \
  --start-time $(( $(date +%s) - 3600 )) --end-time $(date +%s) \
  --query-string "fields resource.attributes.service.name as service, name,
      attributes.durable.operation.type as type, status.code as status
    | filter traceId = '$trace' and ispresent(attributes.durable.execution.arn)
    | sort startTimeUnixNano asc" \
  --query queryId --output text)
until aws logs get-query-results --region eu-central-1 --query-id "$id" \
  --query status --output text | grep -qvE 'Scheduled|Running'; do sleep 1; done
aws logs get-query-results --region eu-central-1 --query-id "$id" \
  --query 'results[*][?field!=`@ptr`].value' --output text
```

For a declined order, it prints something like this. The payment workflow fails, the order workflow catches the failed invoke, releases the inventory, and ends as declined:

```text
durable-otel-order-workflow    Workflow                                     OK
durable-otel-order-workflow    Invocation                                   OK
durable-otel-order-workflow    validate-order                STEP           OK
durable-otel-order-workflow    validate-order attempt 1      STEP           OK
durable-otel-order-workflow    reserve-inventory attempt 1   STEP           OK
durable-otel-order-workflow    reserve-inventory             STEP           OK
durable-otel-order-workflow    charge-payment                CHAINED_INVOKE ERROR
durable-otel-payment-workflow  Workflow                                     ERROR
durable-otel-payment-workflow  Invocation                                   ERROR
durable-otel-payment-workflow  authorize-payment             STEP           ERROR
durable-otel-payment-workflow  authorize-payment attempt 1   STEP           ERROR
durable-otel-order-workflow    Invocation                                   OK
durable-otel-order-workflow    release-inventory             STEP           OK
durable-otel-order-workflow    release-inventory attempt 1   STEP           OK
durable-otel-order-workflow    record-decline attempt 1      STEP           OK
durable-otel-order-workflow    record-decline                STEP           OK
```

The payment spans' parent is the `charge-payment` span, through Lambda's segment for the payment invocation. The same trace also holds Lambda's own segments for every invocation, which the query leaves out.

### Logs

Powertools writes one JSON line per log call, and the plugin adds `traceId`, `spanId`, and `otelTraceSampled`, also to the durable SDK's own lines, such as a failed step. To follow one order through both functions, run this Logs Insights query on `/aws/lambda/durable-otel-order-workflow` and `/aws/lambda/durable-otel-payment-workflow`, with the same trace ID:

```text
fields @timestamp, service, message, spanId
| filter traceId = '6b1e83f80239896b004a997772cbead3'
| sort @timestamp asc
```

### Metrics

Both functions write [embedded metric format](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format.html) lines that CloudWatch turns into the `OrdersCompleted`, `OrdersDeclined`, and `PaymentsCaptured` metrics in the `DurableOrders` namespace, one data point per execution:

```sh
for metric in OrdersCompleted OrdersDeclined PaymentsCaptured; do
  service=$([ "$metric" = PaymentsCaptured ] && echo payments || echo orders)
  aws cloudwatch get-metric-statistics --region eu-central-1 --namespace DurableOrders \
    --metric-name "$metric" --dimensions Name=service,Value="$service" \
    --start-time "$(date -u -d '-1 hour' +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" \
    --period 3600 --statistics Sum --query "[\`$metric\`, Datapoints[0].Sum]" --output text
done
```

## Cleanup

```sh
pnpm destroy
```

This removes both functions, their aliases, and their log groups. The spans stay in the `aws/spans` log group, which belongs to the account's Transaction Search, until its retention expires, and the `DurableOrders` metrics stay until CloudWatch expires them after 15 months.

## Architecture Diagram

![Architecture Diagram](./src/assets/arch.svg)

## Application Details

- `durable-otel-order-workflow`
  - A Node.js 26 function on arm64 with `durableConfig` set, which can only be set when the function is created. Each invocation may run for 30 seconds; an execution, waits included, may run for 15 minutes.
  - The [workflow](./src/functions/order-workflow/index.ts) validates the order and reserves inventory with up to five attempts. It then starts the payment workflow with `context.invoke` and suspends, without compute, until that execution ends; Lambda then invokes it again with the result. A declined payment fails the payment execution, so the invoke throws, and the workflow releases the reservation in a step and returns `declined` instead of failing.
  - The bundle is ESM with a `createRequire` banner, because OpenTelemetry's context manager is CommonJS and calls `require("async_hooks")`. It keeps class names, which the spans' exception events record, and includes the AWS SDK rather than using the runtime's copy.
- `durable-otel-payment-workflow`
  - A Python 3.15 function on arm64, with the same limits. The construct installs the dependencies in [uv.lock](./src/functions/payment-workflow/uv.lock) with uv in Docker, in the build image for the runtime and architecture, without the `dev` group.
  - The [workflow](./src/functions/payment-workflow/index.py) authorizes the payment at most once, with no retries, so a decline fails the execution. It then waits 5 seconds, during which it suspends, and captures the payment with up to five attempts.
- Tracing
  - Each function builds its own OpenTelemetry provider rather than using an ADOT Lambda layer, so the OpenTelemetry versions are locked with the function code; the ADOT Python layer lists runtimes up to `python3.14`. The provider batches spans and sends them as OTLP/protobuf to `https://xray.eu-central-1.amazonaws.com/v1/traces`, signed with SigV4 and the function's role: a [small exporter](./src/functions/order-workflow/cloudwatch-span-exporter.ts) in Node.js, and an [auth hook](./src/functions/payment-workflow/sigv4_auth.py) on the OTLP exporter's `requests` session in Python. The plugin flushes the provider at the end of every invocation.
  - The plugin derives every span ID from the execution and operation, so the invocations of one execution add to the same spans rather than starting new ones. It uses the execution view, the default: operations are children of a `Workflow` span, which it exports when the execution ends, and an operation that suspends is exported when it completes, with its full duration.
  - Both functions use active tracing. Lambda records its own segments in the same trace, and the role may call `xray:PutTraceSegments`, which the OTLP endpoint also checks.
  - The trace ID comes from the `X-Amzn-Trace-Id` header of the invocation that starts an execution, and Lambda passes it to the payment workflow through the chained invoke. `start-executions` sends `Sampled=1`, so every execution is traced. Without it, Lambda samples about one request a second and 5% of the rest, and the plugin drops the durable spans of an execution Lambda did not sample.
- Logs
  - Both functions log through the durable context with a Powertools Logger, so lines from code that a replay runs again are written once. The Node.js function wraps its Logger with the SDK's `createPowertoolsLogger`, which adds the trace fields. In Python, the plugin adds them through a filter on the root logger's handlers, and Powertools Logger writes through its own handler, so the function adds the plugin's `OtelContextLogFilter` to its Logger.
  - Logs and the Lambda platform's records use the JSON log format.
- Metrics
  - Each metric is added inside a step, which runs once per execution, rather than in code that replays. Each function publishes what an invocation added when the invocation returns, including when the execution suspends, and skips invocations that added nothing.

## Comparison

The two functions build the same kind of workflow with each runtime's durable SDK and OpenTelemetry plugin: `@aws/durable-execution-sdk-js` 3.2.0 with `@aws/durable-execution-sdk-js-otel` 2.1.0, and `aws-durable-execution-sdk-python` 3.1.0 with `aws-durable-execution-sdk-python-otel` 2.1.0, both with Powertools.

| | Node.js 26: order workflow | Python 3.15: payment workflow |
| --- | --- | --- |
| Durable handler | `withDurableExecution(handler, { plugins: [otel] })` | `durable_execution(workflow, plugins=[otel])`, called rather than used as `@durable_execution(plugins=...)`, a form whose return type the SDK's annotations leave out, so ty rejects it |
| Tracer provider | `createOtelPluginFactory({ tracerProviderFactory })`: the plugin calls the factory once per execution environment and passes in its deterministic ID generator | `create_otel_plugin_factory(OtelPluginConfig(tracer_provider=provider))`: the function builds the provider at import |
| Export to CloudWatch | A [span exporter](./src/functions/order-workflow/cloudwatch-span-exporter.ts) that serializes with `ProtobufTraceSerializer` and signs with `@smithy/signature-v4` | The standard `OTLPSpanExporter`, with a botocore SigV4 [auth hook](./src/functions/payment-workflow/sigv4_auth.py) on its `requests` session |
| Trace IDs in logs | The SDK's `createPowertoolsLogger(logger)`, set with `context.configureLogger({ customLogger })` | The plugin's `OtelContextLogFilter` added to the Powertools `Logger`, set with `context.set_logger(logger)` |
| Metrics | Published in `finally` when `metrics.hasStoredMetrics()` | Flushed in `finally` when `metrics.metric_set` is not empty; `@metrics.log_metrics` warns on every invocation that adds none, such as the first one, which suspends at the wait |
| Packaging | `NodejsFunction`: an esbuild ESM bundle with a `createRequire` banner | `PythonFunction`: dependencies from `uv.lock`, installed by uv in Docker |
| ADOT Lambda layer, which this example doesn't use | The JavaScript layer v0.15.0 lists `nodejs26.x` | The Python layer v0.24.0 lists runtimes up to `python3.14` |
