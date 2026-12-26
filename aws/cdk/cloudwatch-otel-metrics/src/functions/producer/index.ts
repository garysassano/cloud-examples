import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import type { Context } from "aws-lambda";
import { CloudWatchMetricExporter } from "./cloudwatch-metric-exporter.js";

const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "eu-central-1";
const serviceName = process.env.OTEL_SERVICE_NAME ?? "checkout-metrics-producer";

const exporter = new CloudWatchMetricExporter(region);
const reader = new PeriodicExportingMetricReader({
  exporter,
  // Flush explicitly at the end of each invocation rather than on a background timer.
  exportIntervalMillis: 60_000,
});
const meterProvider = new MeterProvider({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: serviceName,
    // The CloudWatch Metrics Pipeline substitutes "dev" -> "development" and stamps
    // resource attributes `team` and `cost_center` inline during ingestion.
    "deployment.environment": "dev",
  }),
  readers: [reader],
});

const meter = meterProvider.getMeter("checkout-service", "1.0.0");

const ordersCounter = meter.createCounter("checkout.orders.total", {
  description: "Total checkout orders processed",
  unit: "{order}",
});

const orderDurationMs = meter.createHistogram("checkout.order.duration_ms", {
  description: "Checkout order processing latency in milliseconds",
  unit: "ms",
});

interface OrderEvent {
  count?: number;
  paymentMethod?: string;
  currency?: string;
  country?: string;
  status?: "ok" | "declined";
}

const PAYMENT_METHODS = ["card", "apple_pay", "sepa", "klarna"] as const;
const CURRENCIES = ["EUR", "USD", "GBP"] as const;
const COUNTRIES = ["DE", "IT", "FR", "NL", "ES"] as const;

export async function handler(event: OrderEvent, context: Context) {
  const count = Math.max(1, Math.min(event.count ?? 5, 50));
  const recorded: Array<{
    paymentMethod: string;
    currency: string;
    country: string;
    status: string;
    durationMs: number;
  }> = [];

  for (let i = 0; i < count; i++) {
    const paymentMethod =
      event.paymentMethod ?? PAYMENT_METHODS[i % PAYMENT_METHODS.length] ?? "card";
    const currency = event.currency ?? CURRENCIES[i % CURRENCIES.length] ?? "EUR";
    const country = event.country ?? COUNTRIES[i % COUNTRIES.length] ?? "DE";
    const status = event.status ?? (i % 5 === 4 ? "declined" : "ok");
    const durationMs = 25 + ((i * 37) % 180);

    // Deliberately emits `payment_method` (renamed to `payment.method` by the pipeline)
    // and high-cardinality `debug.request_id` (stripped by the pipeline before storage).
    const attributes = {
      payment_method: paymentMethod,
      currency,
      country,
      status,
      "debug.request_id": `${context.awsRequestId}-${i}`,
    };

    ordersCounter.add(1, attributes);
    orderDurationMs.record(durationMs, attributes);
    recorded.push({ paymentMethod, currency, country, status, durationMs });
  }

  await meterProvider.forceFlush();

  console.info(
    JSON.stringify({
      message: "Exported delta OTLP metrics to CloudWatch",
      region,
      serviceName,
      datapoints: recorded.length,
    }),
  );

  return {
    exported: recorded.length,
    endpoint: `https://monitoring.${region}.amazonaws.com/v1/metrics`,
    sample: recorded.slice(0, 3),
  };
}
