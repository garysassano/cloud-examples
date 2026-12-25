import { randomBytes, randomUUID } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { ALIAS_NAME, ORDER_FUNCTION_NAME, REGION } from "../constants.js";

const COUNT = Number(process.argv[2] ?? 20);
const CONCURRENCY = 20;

const lambda = new LambdaClient({ region: REGION });

// Amounts above 1,000 are declined, so about one order in five fails.
const orders = Array.from({ length: COUNT }, (_, index) => ({
  orderId: `order-${index + 1}-${randomUUID().slice(0, 8)}`,
  amount: Math.round(10 + Math.random() * 1240),
  // An X-Ray trace ID: the start time in seconds, then 96 random bits.
  traceId: `1-${Math.floor(Date.now() / 1000).toString(16)}-${randomBytes(12).toString("hex")}`,
}));

let next = 0;
const worker = async () => {
  while (next < orders.length) {
    const entry = orders[next++];
    if (!entry) break;
    const { traceId, ...order } = entry;
    const command = new InvokeCommand({
      FunctionName: ORDER_FUNCTION_NAME,
      Qualifier: ALIAS_NAME,
      // Asynchronous, so each call returns once the execution has started.
      InvocationType: "Event",
      // Names the execution; starting the same name again is a no-op rather than a duplicate.
      DurableExecutionName: order.orderId,
      Payload: JSON.stringify(order),
    });
    // Without a trace header, Lambda samples about one request a second plus 5% of the rest.
    // Sampled=1 traces every execution, and the plugins keep this trace ID for all its spans.
    command.middlewareStack.add(
      (next) => (args) => {
        (args.request as { headers: Record<string, string> }).headers["X-Amzn-Trace-Id"] =
          `Root=${traceId};Sampled=1`;
        return next(args);
      },
      { step: "build", name: "traceHeader" },
    );
    await lambda.send(command);
  }
};
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, COUNT) }, worker));

const declined = orders.filter((order) => order.amount > 1000).length;
console.log(`Started ${COUNT} executions; ${declined} will be declined. Trace IDs:`);
for (const { orderId, amount, traceId } of orders) {
  console.log(`${traceId}  ${orderId}  ${amount}${amount > 1000 ? "  (declined)" : ""}`);
}
