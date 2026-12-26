import { join } from "node:path";
import { CfnOTelEnrichment } from "aws-cdk-lib/aws-cloudwatch";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Architecture, LoggingFormat, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { CfnTelemetryPipelines } from "aws-cdk-lib/aws-observabilityadmin";
import { CfnOutput, Duration, Stack, type StackProps, Validations } from "aws-cdk-lib/core";
import type { Construct } from "constructs";

const SERVICE_NAME = "checkout-metrics-producer";

// Inline CloudWatch Metrics (OTel) pipeline definition. Destructive processors
// (delete_attributes, rename_attributes, substitute_attribute_values) apply only
// to delta-temporality custom metrics — cumulative and AWS vended metrics pass
// through unchanged.
const METRICS_PIPELINE_YAML = `pipeline:
  source:
    cloudwatch_metrics:
      format: otlp
      selection_criteria:
        - match_all:
            - 'resource.attributes["service.name"] == "${SERVICE_NAME}"'
  processor:
    - add_attributes:
        attributes:
          - key: resource.attributes["team"]
            value: "checkout"
          - key: resource.attributes["cost_center"]
            value: "cc-4200"
    - delete_attributes:
        with_keys:
          - datapoint.attributes["debug.request_id"]
    - rename_attributes:
        attributes:
          - from_key: datapoint.attributes["payment_method"]
            to_key: datapoint.attributes["payment.method"]
    - substitute_attribute_values:
        attributes:
          - key: resource.attributes["deployment.environment"]
            from: "dev"
            to: "development"
  sink:
    - cloudwatch_metrics: {}
`;

function parseBooleanContext(raw: unknown, defaultValue: boolean, name: string): boolean {
  if (raw === undefined) return defaultValue;
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Context "${name}" must be "true" or "false", got "${String(raw)}"`);
}

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    const enableEnrichment = parseBooleanContext(
      this.node.tryGetContext("enrichment"),
      true,
      "enrichment",
    );
    const enablePipeline = parseBooleanContext(
      this.node.tryGetContext("pipeline"),
      true,
      "pipeline",
    );

    //==============================================================================
    // METRICS PRODUCER (LAMBDA)
    //==============================================================================

    // Emits delta-temporality OTLP metrics directly to CloudWatch's OTLP metrics
    // endpoint (https://monitoring.<region>.amazonaws.com/v1/metrics) using SigV4.
    const producer = new NodejsFunction(this, "MetricsProducer", {
      functionName: SERVICE_NAME,
      entry: join(import.meta.dirname, "../functions/producer", "index.ts"),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(15),
      loggingFormat: LoggingFormat.JSON,
      environment: {
        OTEL_SERVICE_NAME: SERVICE_NAME,
      },
      bundling: {
        format: OutputFormat.ESM,
        mainFields: ["module", "main"],
        minify: true,
        banner:
          "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
        // Bundle @smithy/* and @aws-sdk/credential-provider-env, which the runtime does not expose.
        bundleAwsSDK: true,
      },
    });
    producer.addToRolePolicy(
      new PolicyStatement({
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
      }),
    );

    //==============================================================================
    // CLOUDWATCH TELEMETRY PIPELINE (OTEL METRICS)
    //==============================================================================

    if (enablePipeline) {
      const pipeline = new CfnTelemetryPipelines(this, "OtelMetricsPipeline", {
        name: "checkout-otel-metrics",
        configuration: {
          body: METRICS_PIPELINE_YAML,
        },
      });

      new CfnOutput(this, "MetricsPipelineArn", {
        value: pipeline.attrPipelineIdentifier,
      });
    }

    //==============================================================================
    // BASIC OTEL ENRICHMENT FOR AWS VENDED METRICS (NO ADDITIONAL COST)
    //==============================================================================

    if (enableEnrichment) {
      // Account-region singleton. Setting EnableTagEnrichment=false opts into free
      // basic enrichment (ARN, provider, region, account ID, scope) rather than the
      // default paid resource tag enrichment tier.
      const enrichment = new CfnOTelEnrichment(this, "BasicOtelEnrichment", {
        includeFilters: [{ namespace: "AWS/Lambda" }],
      });
      enrichment.addPropertyOverride("EnableTagEnrichment", false);
      Validations.of(enrichment).acknowledge({
        id: "CloudFormation-Validate::F3002",
        reason:
          "EnableTagEnrichment is a valid AWS::CloudWatch::OTelEnrichment property (added 2026-11-27 for free basic enrichment) not yet present in the bundled CloudFormation schema.",
      });
    }

    //==============================================================================
    // OUTPUTS
    //==============================================================================

    new CfnOutput(this, "ProducerFunctionName", {
      value: producer.functionName,
    });
    new CfnOutput(this, "OtlpMetricsEndpoint", {
      value: `https://monitoring.${this.region}.amazonaws.com/v1/metrics`,
    });
    new CfnOutput(this, "PromqlQueryEndpoint", {
      value: `https://monitoring.${this.region}.amazonaws.com/api/v1/query`,
    });
  }
}
