import path from "node:path";
import { PythonFunction } from "@aws-cdk/aws-lambda-python-alpha";
import {
  Alias,
  Architecture,
  type DurableConfig,
  LoggingFormat,
  Runtime,
  Tracing,
} from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { Duration, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";
import {
  ALIAS_NAME,
  METRICS_NAMESPACE,
  ORDER_FUNCTION_NAME,
  PAYMENT_FUNCTION_NAME,
} from "../constants.js";

// Also swaps each role's basic execution policy for AWSLambdaBasicDurableExecutionRolePolicy,
// which adds the checkpoint and state permissions.
const durableConfig: DurableConfig = {
  executionTimeout: Duration.minutes(15),
  retentionPeriod: Duration.days(1),
};

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    // Python payment workflow
    // The uv.lock makes the construct install dependencies with uv, in the SAM build image for
    // the function's runtime and architecture. Its default uv is old.
    const paymentFn = new PythonFunction(this, "PaymentWorkflow", {
      functionName: PAYMENT_FUNCTION_NAME,
      entry: path.join(import.meta.dirname, "..", "functions", "payment-workflow"),
      index: "index.py",
      handler: "handler",
      runtime: Runtime.PYTHON_3_15,
      architecture: Architecture.ARM_64,
      memorySize: 1024,
      // Bounds each invocation; the execution as a whole, waits included, gets executionTimeout.
      timeout: Duration.seconds(30),
      loggingFormat: LoggingFormat.JSON,
      // Lambda records its own segments in the same trace, and the role may call
      // xray:PutTraceSegments, which the CloudWatch OTLP endpoint also checks.
      tracing: Tracing.ACTIVE,
      durableConfig,
      environment: {
        POWERTOOLS_SERVICE_NAME: "payments",
        POWERTOOLS_METRICS_NAMESPACE: METRICS_NAMESPACE,
      },
      bundling: {
        buildArgs: { UV_VERSION: "0.13.14" },
        assetExcludes: [".venv", ".ruff_cache"],
      },
    });
    const paymentAlias = new Alias(this, "PaymentLiveAlias", {
      aliasName: ALIAS_NAME,
      version: paymentFn.currentVersion,
    });

    // Node.js order workflow
    const orderFn = new NodejsFunction(this, "OrderWorkflow", {
      functionName: ORDER_FUNCTION_NAME,
      entry: path.join(import.meta.dirname, "..", "functions", "order-workflow", "index.ts"),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.seconds(30),
      loggingFormat: LoggingFormat.JSON,
      tracing: Tracing.ACTIVE,
      durableConfig,
      environment: {
        POWERTOOLS_SERVICE_NAME: "orders",
        POWERTOOLS_METRICS_NAMESPACE: METRICS_NAMESPACE,
        // Chained invokes need a qualified ARN; the alias pins each payment to a version.
        PAYMENT_FUNCTION: paymentAlias.functionArn,
      },
      bundling: {
        format: OutputFormat.ESM,
        mainFields: ["module", "main"],
        minify: true,
        // OpenTelemetry's context manager is CommonJS and calls require("async_hooks"), which
        // an ESM bundle can only resolve through a require made with createRequire.
        banner:
          "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
        // Spans and logs carry each error's class name, which minifying would mangle.
        keepNames: true,
        // Pin the AWS SDK clients that the durable SDK and the exporter import, rather than use
        // the runtime's copy.
        bundleAwsSDK: true,
      },
    });
    // The durable backend invokes the payment workflow on the order workflow's behalf.
    paymentAlias.grantInvoke(orderFn);

    new Alias(this, "OrderLiveAlias", {
      aliasName: ALIAS_NAME,
      version: orderFn.currentVersion,
    });
  }
}
