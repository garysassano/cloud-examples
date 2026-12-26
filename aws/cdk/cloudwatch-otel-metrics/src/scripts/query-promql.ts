import { fromEnv } from "@aws-sdk/credential-provider-env";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";

const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "eu-central-1";
const customQuery = process.argv[2];

const signer = new SignatureV4({
  service: "monitoring",
  region,
  credentials: fromEnv(),
  sha256: Hash.bind(null, "sha256"),
});

async function runPromql(query: string): Promise<unknown> {
  const url = new URL(`https://monitoring.${region}.amazonaws.com/api/v1/query`);
  const body = new URLSearchParams({ query }).toString();

  const { headers } = await signer.sign({
    method: "POST",
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    headers: {
      host: url.hostname,
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });

  const { host: _, ...fetchHeaders } = headers;
  const response = await fetch(url, { method: "POST", headers: fetchHeaders, body });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`PromQL query failed (${response.status}): ${text}`);
  }
  return JSON.parse(text);
}

const queries = customQuery
  ? [{ title: "Custom PromQL query", query: customQuery }]
  : [
      {
        title: "Custom OTel counter (enriched by CloudWatch Pipeline, debug.request_id stripped)",
        query:
          'sum by ("payment.method", "status", "@resource.team", "@resource.deployment.environment") (sum_over_time({"checkout.orders.total", "@resource.service.name"="checkout-metrics-producer"}[15m]))',
      },
      {
        title: "Custom OTel native histogram p95 latency (ms) by payment method",
        query:
          'histogram_quantile(0.95, sum by ("payment.method") (sum_over_time({"checkout.order.duration_ms", "@resource.service.name"="checkout-metrics-producer"}[15m])))',
      },
      {
        title: "AWS vended Lambda Invocations via free Basic OTel Enrichment",
        query: 'sum_over_time({"Invocations", "FunctionName"="checkout-metrics-producer"}[15m])',
      },
    ];

for (const { title, query } of queries) {
  console.log(`\n=== ${title} ===`);
  console.log(`Query: ${query}`);
  const result = await runPromql(query);
  console.log(JSON.stringify(result, null, 2));
}
