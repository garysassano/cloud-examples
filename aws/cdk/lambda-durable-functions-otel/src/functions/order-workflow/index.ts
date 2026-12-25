import { randomUUID } from "node:crypto";
import {
  type DurableContext,
  createPowertoolsLogger,
  createRetryStrategy,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { createOtelPluginFactory } from "@aws/durable-execution-sdk-js-otel";
import { Logger } from "@aws-lambda-powertools/logger";
import { MetricUnit, Metrics } from "@aws-lambda-powertools/metrics";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { CloudWatchSpanExporter } from "./cloudwatch-span-exporter.js";

const { AWS_REGION, AWS_LAMBDA_FUNCTION_NAME, PAYMENT_FUNCTION } = process.env;
if (!AWS_REGION || !AWS_LAMBDA_FUNCTION_NAME || !PAYMENT_FUNCTION) {
  throw new Error("Missing AWS_REGION, AWS_LAMBDA_FUNCTION_NAME or PAYMENT_FUNCTION");
}

interface Order {
  orderId: string;
  amount: number;
}

interface Payment {
  authorizationId: string;
  captureId: string;
}

// Service name and namespace come from POWERTOOLS_SERVICE_NAME and POWERTOOLS_METRICS_NAMESPACE.
const logger = new Logger();
const metrics = new Metrics();
// Adds the active trace and span IDs to every line written through the durable context.
const durableLogger = createPowertoolsLogger(logger);

// An application-owned provider that sends OTLP/protobuf to CloudWatch. The plugin builds it
// once per execution environment, passes in its deterministic ID generator, which gives every
// invocation of an execution the same trace, and flushes it at the end of every invocation.
const otel = createOtelPluginFactory({
  tracerProviderFactory: (createIdGenerator) => {
    const provider = new NodeTracerProvider({
      idGenerator: createIdGenerator(),
      resource: resourceFromAttributes({ "service.name": AWS_LAMBDA_FUNCTION_NAME }),
      spanProcessors: [new BatchSpanProcessor(new CloudWatchSpanExporter(AWS_REGION))],
    });
    provider.register();
    return provider;
  },
});

const workflow = withDurableExecution(
  async (order: Order, context: DurableContext) => {
    // The durable logger drops lines from code that replay runs again, so each is written once.
    context.configureLogger({ customLogger: durableLogger });
    context.logger.info("Order received", { orderId: order.orderId, amount: order.amount });

    await context.step("validate-order", async () => {
      if (!order.orderId || !(order.amount > 0)) throw new Error("invalid order");
    });

    // A flaky dependency: each attempt fails 30% of the time, and the SDK retries with backoff.
    const reservationId = await context.step(
      "reserve-inventory",
      async () => {
        if (Math.random() < 0.3) throw new Error("inventory service timed out");
        return randomUUID();
      },
      {
        retryStrategy: createRetryStrategy({
          maxAttempts: 5,
          initialDelay: { seconds: 1 },
          maxDelay: { seconds: 5 },
        }),
      },
    );

    // Starts the Python payment workflow as its own durable execution and suspends this one,
    // without compute, until it ends. Lambda then invokes this function again with its result.
    let payment: Payment;
    try {
      payment = await context.invoke<Order, Payment>("charge-payment", PAYMENT_FUNCTION, order);
    } catch (error) {
      // A declined payment fails the payment execution. Release the stock, and end the order
      // as declined rather than failed.
      context.logger.warn("Payment failed", { orderId: order.orderId, error });
      await context.step("release-inventory", async () => reservationId);
      await context.step("record-decline", async () => {
        metrics.addMetric("OrdersDeclined", MetricUnit.Count, 1);
      });
      return { orderId: order.orderId, status: "declined" };
    }

    // A step, so the metric is recorded once per execution rather than on every replay.
    await context.step("record-completion", async () => {
      metrics.addMetric("OrdersCompleted", MetricUnit.Count, 1);
    });
    context.logger.info("Order completed", { orderId: order.orderId });

    return { orderId: order.orderId, status: "completed", reservationId, ...payment };
  },
  { plugins: [otel] },
);

// Publishes what the invocation recorded when it returns, including when the execution suspends.
export const handler: typeof workflow = async (event, context) => {
  try {
    return await workflow(event, context);
  } finally {
    if (metrics.hasStoredMetrics()) metrics.publishStoredMetrics();
  }
};
