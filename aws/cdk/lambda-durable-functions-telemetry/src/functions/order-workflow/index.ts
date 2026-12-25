import { randomUUID } from "node:crypto";
import {
  type DurableContext,
  createRetryStrategy,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import {
  DynamoDBExporter,
  LambdaLogExporter,
  S3Exporter,
  durableExecutionTelemetry,
} from "@aws/durable-execution-sdk-js-telemetry-exporter";

const { TELEMETRY_TABLE_NAME, TELEMETRY_BUCKET_NAME, PAYMENT_FUNCTION } = process.env;
if (!TELEMETRY_TABLE_NAME || !TELEMETRY_BUCKET_NAME || !PAYMENT_FUNCTION) {
  throw new Error("Missing TELEMETRY_TABLE_NAME, TELEMETRY_BUCKET_NAME or PAYMENT_FUNCTION");
}

interface Order {
  orderId: string;
  amount: number;
}

interface Payment {
  authorizationId: string;
  captureId: string;
}

// One record per execution when it ends, sent to every exporter in parallel.
// An exporter that fails is logged and skipped; it never fails the execution.
const telemetry = durableExecutionTelemetry({
  exporters: [
    // The function's own log group, for Logs Insights. Needs no permissions.
    new LambdaLogExporter(),
    // One item per record, keyed by execution ARN and emit time, for lookups by execution.
    new DynamoDBExporter({ tableName: TELEMETRY_TABLE_NAME }),
    // One object per execution under year=/month=/day= partitions, for Athena.
    new S3Exporter({ bucket: TELEMETRY_BUCKET_NAME }),
  ],
});

export const handler = withDurableExecution(
  async (order: Order, context: DurableContext) => {
    await context.step("validate-order", async () => {
      if (!order.orderId || !(order.amount > 0)) throw new Error("invalid order");
    });

    // A flaky dependency: each attempt fails 30% of the time, and the SDK retries with backoff.
    // Every attempt is checkpointed, so the record shows how many it took.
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

    // Starts the Rust payment workflow as its own durable execution and suspends this one,
    // without compute, until it ends. Lambda then invokes this function again with its result.
    let payment: Payment;
    try {
      payment = await context.invoke<Order, Payment>("charge-payment", PAYMENT_FUNCTION, order);
    } catch {
      // A declined payment fails the Rust execution (which writes a FAILED telemetry record).
      // Release the stock here and complete the order workflow as declined.
      await context.step("release-inventory", async () => reservationId);
      return { orderId: order.orderId, status: "declined" };
    }

    return { orderId: order.orderId, reservationId, ...payment, status: "completed" };
  },
  { plugins: [telemetry] },
);
