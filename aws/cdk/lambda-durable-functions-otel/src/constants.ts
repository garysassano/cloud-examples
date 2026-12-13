export const REGION = "eu-central-1";
export const STACK_NAME = "cdk-lambda-durable-functions-otel-dev";

export const ORDER_FUNCTION_NAME = "durable-otel-order-workflow";
export const PAYMENT_FUNCTION_NAME = "durable-otel-payment-workflow";
// Durable functions only accept qualified invocations; the alias pins each execution to a version.
export const ALIAS_NAME = "live";

// Powertools Metrics namespace shared by both functions; each sets its own service dimension.
export const METRICS_NAMESPACE = "DurableOrders";
