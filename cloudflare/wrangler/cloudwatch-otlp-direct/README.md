# wrangler-cloudwatch-otlp-direct

Zero-dependency Wrangler app that streams Cloudflare Workers traces and logs directly into Amazon CloudWatch over OTLP/HTTP using Cloudflare Workers [OpenTelemetry Destinations](https://developers.cloudflare.com/workers/observability/exporting-opentelemetry-data/) and AWS bearer-token API keys—with no OpenTelemetry Collector, no AWS SDK, and no SigV4 signing.

Cloudflare Workers OTLP Destinations support static HTTP headers rather than AWS Signature Version 4. With CloudWatch's bearer-token authentication for [X-Ray OTLP traces](https://docs.aws.amazon.com/xray/latest/devguide/xray-opentelemetry-bearer-token.html) (`/v1/traces`) and [CloudWatch Logs HTTP/OTLP ingestion](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_HTTP_Endpoints.html) (`/v1/logs`), a Worker can push both signals straight into CloudWatch using IAM service-specific credentials.

### Related Apps

- [cloudflare/wrangler/federated-credentials-aws](../federated-credentials-aws) - Calls AWS S3 from a Cloudflare Worker using short-lived OIDC federated credentials instead of static bearer tokens.
- [aws/cdk/cloudwatch-logs-otlp-delivery](../../../aws/cdk/cloudwatch-logs-otlp-delivery) - The reverse direction: streams CloudWatch Logs and Transaction Search spans outbound to an external OTLP/HTTP backend.

## Prerequisites

- **_Cloudflare:_**
  - Must have a Cloudflare Workers Paid plan (required for OpenTelemetry Destinations) and `CLOUDFLARE_API_TOKEN` in your local environment with Workers Scripts edit permissions.
- **_AWS:_**
  - Must have the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) authenticated to an AWS account with permissions to manage IAM users/policies, CloudWatch Logs, and Transaction Search.
  - Must have enabled [CloudWatch Transaction Search](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Enable-TransactionSearch.html) in the target Region so traces sent to `/v1/traces` without custom log group headers land in `aws/spans`.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages Node and pnpm.

## Configuration

AWS requires a separate IAM service-specific credential (API key) for each service (`xray.amazonaws.com` for traces and `logs.amazonaws.com` for logs).

1. Create an IAM user and 30-day API key for X-Ray OTLP traces (`https://xray.<AWS_REGION>.amazonaws.com/v1/traces`):

   ```sh
   aws iam create-user --user-name cf-worker-otlp-traces
   aws iam attach-user-policy \
     --user-name cf-worker-otlp-traces \
     --policy-arn arn:aws:iam::aws:policy/AWSXRayAPIKeyAccess
   aws iam create-service-specific-credential \
     --user-name cf-worker-otlp-traces \
     --service-name xray.amazonaws.com \
     --credential-age-days 30
   ```

   Save `ServiceCredentialSecret` as `<XRAY_API_KEY>`.

2. Create a CloudWatch Log Group with bearer-token authentication enabled, a log stream, and a 30-day CloudWatch Logs API key (`https://logs.<AWS_REGION>.amazonaws.com/v1/logs`):

   ```sh
   aws logs create-log-group \
     --region <AWS_REGION> \
     --log-group-name /cloudflare/workers/cloudwatch-otlp-direct
   aws logs put-bearer-token-authentication \
     --region <AWS_REGION> \
     --log-group-identifier /cloudflare/workers/cloudwatch-otlp-direct \
     --bearer-token-authentication-enabled
   aws logs create-log-stream \
     --region <AWS_REGION> \
     --log-group-name /cloudflare/workers/cloudwatch-otlp-direct \
     --log-stream-name worker

   aws iam create-user --user-name cf-worker-otlp-logs
   aws iam put-user-policy \
     --user-name cf-worker-otlp-logs \
     --policy-name allow-otlp-logs \
     --policy-document '{
       "Version": "2012-10-17",
       "Statement": [
         {
           "Effect": "Allow",
           "Action": "logs:CallWithBearerToken",
           "Resource": "*"
         },
         {
           "Effect": "Allow",
           "Action": "logs:PutLogEvents",
           "Resource": "arn:aws:logs:<AWS_REGION>:<AWS_ACCOUNT_ID>:log-group:/cloudflare/workers/cloudwatch-otlp-direct:*"
         }
       ]
     }'
   aws iam create-service-specific-credential \
     --user-name cf-worker-otlp-logs \
     --service-name logs.amazonaws.com \
     --credential-age-days 30
   ```

   Save `ServiceCredentialSecret` as `<LOGS_API_KEY>`.

3. In the Cloudflare Dashboard under **Observability → Destinations → OpenTelemetry**, create two destinations matching the names in `wrangler.jsonc`:
   - **`cloudwatch-traces`** (Type: **Traces**):
     - Endpoint: `https://xray.<AWS_REGION>.amazonaws.com/v1/traces`
     - Header: `Authorization: Bearer <XRAY_API_KEY>`
   - **`cloudwatch-logs`** (Type: **Logs**):
     - Endpoint: `https://logs.<AWS_REGION>.amazonaws.com/v1/logs`
     - Headers:
       - `Authorization: Bearer <LOGS_API_KEY>`
       - `x-aws-log-group: /cloudflare/workers/cloudwatch-otlp-direct`
       - `x-aws-log-stream: worker`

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

Send a normal request (which makes a traced outbound `fetch` and logs JSON events) and an error request:

```sh
curl -sS https://<worker>.workers.dev/
curl -sS -i https://<worker>.workers.dev/error
```

Inspect delivered logs in CloudWatch Logs:

```sh
aws logs tail /cloudflare/workers/cloudwatch-otlp-direct --region <AWS_REGION> --since 10m --format short
```

Inspect delivered spans in CloudWatch Transaction Search (`aws/spans`):

```sh
id=$(aws logs start-query --region <AWS_REGION> --log-group-name aws/spans \
  --start-time $(( $(date +%s) - 900 )) --end-time $(date +%s) \
  --query-string 'fields @timestamp, resource.attributes.service.name as service, name, status.code | filter resource.attributes.service.name = "cloudwatch-otlp-direct" | sort @timestamp desc | limit 20' \
  --query queryId --output text)
until aws logs get-query-results --region <AWS_REGION> --query-id "$id" \
  --query status --output text | grep -qvE 'Scheduled|Running'; do sleep 1; done
aws logs get-query-results --region <AWS_REGION> --query-id "$id" \
  --query 'results[*][?field!=`@ptr`].value' --output text
```

## Cleanup

Delete the Worker, both Cloudflare Observability Destinations, the CloudWatch Log Group, and both IAM users and their service-specific credentials:

```sh
pnpm wrangler delete
aws logs delete-log-group --region <AWS_REGION> --log-group-name /cloudflare/workers/cloudwatch-otlp-direct
# Delete service-specific credentials (list IDs with `aws iam list-service-specific-credentials --user-name ...`),
# detach/delete policies, and delete both IAM users.
```

## Architecture Diagram

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./src/assets/arch-diagram-dark.svg">
  <img alt="Architecture Diagram" src="./src/assets/arch-diagram.svg">
</picture>

## Application Details

- **Zero AWS SDK or OTel Collector:** `src/index.ts` has no runtime dependencies and no telemetry exporter code. Cloudflare's Workers runtime automatically wraps inbound requests, outbound `fetch` calls, and `console.*` calls into OTLP spans and log records and pushes them to the named destinations configured in `wrangler.jsonc`.
- **Two separate AWS bearer tokens:** AWS scopes IAM service-specific credentials per service (`xray.amazonaws.com` vs. `logs.amazonaws.com`). Both accept standard `Authorization: Bearer <token>` headers; `/v1/logs` also requires `x-aws-log-group` and `x-aws-log-stream` headers plus explicit bearer-token opt-in on the destination log group.
- **`persist: false`:** Setting `persist: false` under both `observability.logs` and `observability.traces` exports telemetry straight to CloudWatch without storing a second copy in Cloudflare Observability.
- **Security trade-off:** AWS recommends SigV4 with short-lived credentials wherever an environment supports it; bearer-token API keys exist specifically for platforms like Cloudflare Workers OTLP Destinations that only allow static headers. Always set `--credential-age-days` and scope the logs IAM policy to the single target log group ARN.
