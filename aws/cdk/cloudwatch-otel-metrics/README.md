# cdk-cloudwatch-otel-metrics

CDK app showcasing [CloudWatch native OpenTelemetry metrics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/metrics-otel-send.html) (`https://monitoring.<region>.amazonaws.com/v1/metrics`), [CloudWatch Pipelines for OTel metrics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/metrics-pipeline-processors.html) (`AWS::ObservabilityAdmin::TelemetryPipelines`), free [Basic OTel Enrichment](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-OTelEnrichment.html) (`AWS::CloudWatch::OTelEnrichment` with `EnableTagEnrichment: false`), and [PromQL querying](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-PromQL.html) against both custom and AWS vended metrics in one query engine.

A Node.js 26 Lambda function emits delta-temporality OTLP/protobuf counters and histograms directly to CloudWatch with SigV4 signing (no OpenTelemetry Collector). A managed CloudWatch Pipeline transforms the datapoints inline during ingestion—stamping `team` and `cost_center`, renaming `payment_method` to `payment.method`, normalizing `deployment.environment` from `dev` to `development`, and stripping a high-cardinality `debug.request_id` attribute before storage—while Basic OTel Enrichment turns Lambda's classic vended metrics into PromQL-queryable OTel datapoints at no additional charge.

### Related Apps

- [cdk/cloudwatch-logs-otlp-delivery](../cloudwatch-logs-otlp-delivery) - Streams existing CloudWatch Logs and Transaction Search spans (`aws/spans`) outbound to an OTLP/HTTP backend via native subscription filter delivery.
- [cdk/lambda-durable-functions-otel](../lambda-durable-functions-otel) - Exports OpenTelemetry traces directly to CloudWatch's X-Ray OTLP endpoint (`/v1/traces`) with SigV4 signing.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
  - Must deploy to an AWS Region where [CloudWatch OTLP metrics and PromQL](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-PromQL.html) and [CloudWatch Pipelines](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-pipelines.html) are available.
  - If the target account and Region already have `AWS::CloudWatch::OTelEnrichment` enabled, pass `-c enrichment=false` because OTel enrichment is an account-region singleton.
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

To skip the account-level `AWS::CloudWatch::OTelEnrichment` singleton (for example, if your account already manages it elsewhere) or deploy without the CloudWatch Pipeline:

```sh
pnpm run deploy -c enrichment=false
pnpm run deploy -c pipeline=false
```

## Usage

Invoke `checkout-metrics-producer` to emit delta OTLP counter and histogram datapoints directly to `https://monitoring.<region>.amazonaws.com/v1/metrics`:

```sh
aws lambda invoke \
  --function-name checkout-metrics-producer \
  --payload '{"count":10}' \
  --cli-binary-format raw-in-base64-out \
  /tmp/out.json && cat /tmp/out.json
```

Wait 1–2 minutes for ingestion, then query both the pipeline-transformed custom OTel metrics and Lambda's enriched vended `Invocations` metric using the Prometheus-compatible API (`POST /api/v1/query`, signed with SigV4 for service `monitoring`):

```sh
pnpm query-promql
```

You can also pass any PromQL expression directly:

```sh
pnpm query-promql '{"checkout.orders.total", "@resource.service.name"="checkout-metrics-producer"}'
```

## Cleanup

```sh
pnpm destroy
```

Pass the same context values (`-c enrichment=false`, `-c pipeline=false`) used at deploy time. `pnpm destroy` deletes the Lambda function, its log group, the CloudWatch Telemetry Pipeline, and (when managed by the stack) turns off `AWS::CloudWatch::OTelEnrichment`. Already ingested metrics remain in CloudWatch until their 15-month retention expires.

## Architecture Diagram

![Architecture Diagram](./src/assets/arch-diagram.svg)

## Application Details

- **Direct OTLP/protobuf ingestion with delta temporality:** [cloudwatch-metric-exporter.ts](./src/functions/producer/cloudwatch-metric-exporter.ts) serializes metrics with `ProtobufMetricsSerializer` from `@opentelemetry/otlp-transformer` and signs `POST /v1/metrics` with `@smithy/signature-v4` (`service: "monitoring"`). It selects `AggregationTemporality.DELTA`, which fits ephemeral Lambda execution environments and is required for CloudWatch Metrics Pipeline destructive processors.
- **Inline CloudWatch Metrics Pipeline (`CfnTelemetryPipelines`):** Runs at zero additional processing fee on incoming OTLP metrics matching `resource.attributes["service.name"] == "checkout-metrics-producer"`. It applies `add_attributes`, `delete_attributes` (removing `debug.request_id` before storage), `rename_attributes` (`payment_method` → `payment.method`), and `substitute_attribute_values` (`dev` → `development`). Destructive processors apply only to delta custom metrics; cumulative and AWS vended metrics pass through unchanged.
- **Free Basic OTel Enrichment (`CfnOTelEnrichment`):** Explicitly sets `EnableTagEnrichment: false` so CloudWatch converts classic `AWS/Lambda` vended metrics into PromQL-queryable OTel datapoints (with `cloud.resource_id`, account, region, and scope) at no additional charge. Omitting `EnableTagEnrichment` defaults to paid Resource Tag Enrichment and requires `AWS::ObservabilityAdmin::TelemetryEnrichment` first.
- **Prometheus 3.0 UTF-8 PromQL syntax and native histograms:** Because OTel metric names and resource labels contain dots (`checkout.orders.total`, `@resource.service.name`), CloudWatch PromQL queries quote them inside `{...}` selectors. Delta OTel histograms are stored as native Prometheus 3.0 histograms directly under their metric name (`checkout.order.duration_ms`), so `histogram_quantile(0.95, sum by ("payment.method") (sum_over_time({"checkout.order.duration_ms", ...}[15m])))` works without `_bucket` suffixes. Newly enabled Basic OTel Enrichment begins emitting enriched `AWS/Lambda` vended datapoints (`Invocations`, `Duration`) after a ~6-minute propagation window.

## Comparison

List prices as of 2026-12-26 (US East / standard commercial list rates from the [Amazon CloudWatch pricing page](https://aws.amazon.com/cloudwatch/pricing/); exact rates vary slightly by Region):

| Aspect | CloudWatch Native OTel Metrics (`/v1/metrics`) | Classic CloudWatch Metrics / EMF |
| --- | --- | --- |
| Ingestion & storage pricing | Per-GB ingested (~$0.50/GB, 15 months retention included) | $0.30 per unique metric/dimension combination per month (first 10,000), plus `PutMetricData` API or EMF log ingestion |
| High-cardinality labels | Up to 150 labels per datapoint; cardinality does not multiply monthly per-metric charges | Every unique dimension combination creates a separate billed metric (max 30 dimensions) |
| Inline label stripping / enrichment | Native via CloudWatch Pipelines (`TelemetryPipelines`) at no extra fee (delta custom metrics) | Requires modifying emitters or running an OTel Collector |
| Querying | PromQL (`Query Studio`, CloudWatch Alarms, Prometheus-compatible HTTP API, Grafana) | CloudWatch Metric Math and Metrics Insights SQL |
| Query API cost | $0.01 per million samples scanned via API (console and CloudWatch dashboards free) | `GetMetricData` per 1,000 metrics requested |
