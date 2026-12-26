# cdk-ecs-application-signals

CDK app showcasing [Amazon CloudWatch Application Signals](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Application-Monitoring-Sections.html) on Amazon ECS Fargate with a Python 3.13 FastAPI service auto-instrumented by the AWS Distro for OpenTelemetry (ADOT), a CloudWatch Agent sidecar, a request-based [Service Level Objective (SLO)](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-ServiceLevelObjectives.html), and [Dynamic Instrumentation](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Application-Signals-DynamicInstrumentation.html) (`AWS::ApplicationSignals::InstrumentationConfig`).

Dynamic Instrumentation captures runtime arguments, local variables, return values, and stack traces from live code without restarting or redeploying—something AWS supports on ECS, EKS, and EC2 (not Lambda). Here, a permanent `PROBE` instruments `orders.calculate_discount` while the service runs, writing correlated runtime snapshots to `/aws/service-events/orders-api` alongside automatic [Service Events](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Application-Signals-ServiceEvents.html) exception snapshots from `/orders/error`.

### Related Apps

- [cdk/cloudwatch-otel-metrics](../cloudwatch-otel-metrics) - Sends custom OTLP metrics directly from Lambda to CloudWatch without a collector or sidecar.
- [cdk/ecs-gateway](../ecs-gateway) - Runs ECS Fargate services on ARM64 in public subnets without NAT gateways.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
  - If the target account and Region already have Application Signals account discovery enabled (`AWS::ApplicationSignals::Discovery`), pass `-c discovery=false`.
- **_Docker:_**
  - Must be [installed](https://docs.docker.com/get-docker/) and running to build the ARM64 Python image.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain.

## Installation

```sh
mise install
pnpm install
```

## Deployment

Deploy the ECS service, ALB, and Dynamic Instrumentation probe first:

```sh
pnpm run deploy
```

If Application Signals discovery is already enabled in the target account and Region:

```sh
pnpm run deploy -c discovery=false
```

After exercising the service (see [Usage](#usage)) so Application Signals discovers `orders-api` and `GET /orders/{order_id}`, redeploy with `-c slo=true` to attach the request-based availability SLO (CloudFormation rejects `AWS::ApplicationSignals::ServiceLevelObjective` if the target service and operation have not emitted telemetry yet):

```sh
pnpm run deploy -c slo=true
```

## Usage

Set `URL` to the `ServiceUrl` output from `pnpm run deploy`, then exercise normal requests (triggering the Dynamic Instrumentation probe on `calculate_discount`), a slow request, and an error request (triggering Service Events):

```sh
URL="http://<alb-dns-name>"
curl -sS "$URL/orders/ord-101?amount=200&tier=gold"
curl -sS "$URL/orders/ord-102?amount=80&tier=silver"
curl -sS "$URL/orders/slow"
curl -sS -i "$URL/orders/error"
```

Inspect Dynamic Instrumentation probe snapshots (`event.name = "aws.dynamic_instrumentation.snapshot"`) and Service Events exception snapshots written to `/aws/service-events/orders-api`:

```sh
aws logs tail /aws/service-events/orders-api --since 10m --format short
```

Open **CloudWatch → Application Signals → Services → `orders-api`** in the AWS console to inspect golden metrics (latency, faults, errors, throughput), the **Instrumentation** tab (probe status `ACTIVE`), **Errors** (Service Events exception snapshots), and **SLOs** (`orders-api-availability` with 60-minute burn-rate tracking).

## Cleanup

```sh
pnpm destroy
```

Pass the same context values (`-c discovery=false`, `-c slo=true`) used at deploy time. `pnpm destroy` deletes the ECS service, task definition, ALB, VPC, SLO, Dynamic Instrumentation probe, and task log groups. The `/aws/service-events/orders-api` log group created automatically by Dynamic Instrumentation and Service Events stays outside the stack; delete it manually if you want a clean account:

```sh
aws logs delete-log-group --log-group-name /aws/service-events/orders-api
```

## Architecture Diagram

![Architecture Diagram](./src/assets/arch-diagram.svg)

## Application Details

- **ADOT Python auto-instrumentation + CloudWatch Agent sidecar:** The `app` container installs `aws-opentelemetry-distro` and runs `uvicorn` under `opentelemetry-instrument`, exporting traces and Application Signals metrics over OTLP/HTTP to the `cloudwatch-agent` sidecar on `http://localhost:4316` and polling Dynamic Instrumentation configurations through the agent's local proxy on `http://localhost:2000`. Setting `OTEL_AWS_DYNAMIC_INSTRUMENTATION_ENABLED=true`, `OTEL_SERVICE_NAME=orders-api`, and `OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=ecs:orders-demo` wires the running Python process into Dynamic Instrumentation.
- **Task role permissions for Dynamic Instrumentation:** `CloudWatchAgentServerPolicy` covers CloudWatch metrics, X-Ray traces, and CloudWatch Logs, but does not yet grant `application-signals:ListInstrumentationConfigurations` or `application-signals:ReportInstrumentationConfigurationStatus`, so the stack adds both explicitly to the ECS task role.
- **Why Python for Dynamic Instrumentation:** In Application Signals Dynamic Instrumentation, Python (and Java) support both function-level and line-level `BREAKPOINT` and permanent `PROBE` configurations, whereas JavaScript/TypeScript currently supports only line-level temporary breakpoints.
- **Declarative SLO and Probe in CDK:** `CfnInstrumentationConfig` declares a permanent `PROBE` capturing `order_id`, `amount`, `tier`, `discount_rate`, `final_amount`, return value, and stack trace on `orders.calculate_discount` (snapshots land in `/aws/service-events/orders-api` alongside Service Events exception snapshots). `CfnServiceLevelObjective` (enabled via `-c slo=true` after initial traffic) defines a 7-day rolling 99% availability SLO on `GET /orders/{order_id}` with 60-minute burn-rate alerting (`AVAILABILITY` request-based SLIs omit `ComparisonOperator` and `MetricThreshold`, which apply only to `LATENCY`).
- **Zero-NAT Fargate layout:** Tasks run on ARM64 in public subnets with `assignPublicIp: true` and `natGateways: 0`, avoiding hourly NAT Gateway charges for a workshop stack.
