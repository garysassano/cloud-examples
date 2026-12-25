import { join } from "node:path";
import { PolicyStatement, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Key } from "aws-cdk-lib/aws-kms";
import { Architecture, FunctionUrlAuthType, LoggingFormat, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { CfnAccountPolicy } from "aws-cdk-lib/aws-logs";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";
import { getDestination, getSignals } from "../utils/config.js";
import { validateEnv } from "../utils/validate-env.js";

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    const destination = getDestination(this.node.tryGetContext("destination"));
    const signals = getSignals(this.node.tryGetContext("signals"));

    //==============================================================================
    // SAMPLE TELEMETRY PRODUCER (LAMBDA)
    //==============================================================================

    // Writes structured JSON logs to /aws/lambda/telemetry-producer and exports OTLP
    // trace spans to CloudWatch's X-Ray OTLP endpoint (which stores them in aws/spans
    // when Transaction Search is enabled).
    const producer = new NodejsFunction(this, "TelemetryProducer", {
      functionName: "telemetry-producer",
      entry: join(import.meta.dirname, "../functions/producer", "index.ts"),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.seconds(15),
      loggingFormat: LoggingFormat.JSON,
      environment: {
        OTEL_SERVICE_NAME: "telemetry-producer",
      },
      bundling: {
        format: OutputFormat.ESM,
        mainFields: ["module", "main"],
        minify: true,
        // OpenTelemetry's context manager is CommonJS and calls require("async_hooks").
        banner:
          "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
        // Bundle @smithy/* and @aws-sdk/credential-provider-env, which the runtime does not expose.
        bundleAwsSDK: true,
      },
    });
    producer.addToRolePolicy(
      new PolicyStatement({
        actions: ["xray:PutTraceSegments"],
        resources: ["*"],
      }),
    );

    //==============================================================================
    // OTLP DESTINATION
    //==============================================================================

    let baseEndpoint: string;
    let authentication: Record<string, unknown>;
    let selectionCriteria: string | undefined;
    const policyDependencies: Construct[] = [];

    if (destination === "receiver") {
      // CloudWatch Logs reads the OTLP credential directly from Secrets Manager via a
      // resource policy (there is no RoleArn on an OTLP subscription filter). That
      // requires a customer-managed KMS key so its key policy can grant logs.amazonaws.com
      // kms:Decrypt; the default aws/secretsmanager key policy cannot be edited.
      const otlpSecretKey = new Key(this, "OtlpSecretKey", {
        description: "CMK encrypting the CloudWatch Logs OTLP delivery credential",
        pendingWindow: Duration.days(7),
        removalPolicy: RemovalPolicy.DESTROY,
      });
      otlpSecretKey.addToResourcePolicy(
        new PolicyStatement({
          sid: "AllowCloudWatchLogsToDecryptOtlpSecret",
          principals: [new ServicePrincipal("logs.amazonaws.com")],
          actions: ["kms:Decrypt"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "kms:ViaService": `secretsmanager.${this.region}.amazonaws.com`,
              "aws:SourceAccount": this.account,
            },
          },
        }),
      );

      // Omit secretName so CloudFormation generates a unique name and a redeploy after
      // `pnpm destroy` does not collide with the deleted secret's recovery window.
      const otlpSecret = new Secret(this, "OtlpApiKeySecret", {
        encryptionKey: otlpSecretKey,
        generateSecretString: {
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const secretPolicy = otlpSecret.addToResourcePolicy(
        new PolicyStatement({
          principals: [new ServicePrincipal("logs.amazonaws.com")],
          actions: ["secretsmanager:GetSecretValue"],
          resources: ["*"],
          conditions: {
            StringEquals: {
              "aws:SourceAccount": this.account,
            },
            ArnLike: {
              "aws:SourceArn": `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:*`,
            },
          },
        }),
      );

      // Self-contained HTTPS OTLP/HTTP receiver that verifies x-api-key, gunzips the
      // protobuf payload, and logs the decoded logs and traces for inspection.
      const otlpReceiver = new NodejsFunction(this, "OtlpReceiver", {
        functionName: "otlp-receiver",
        entry: join(import.meta.dirname, "../functions/otlp-receiver", "index.ts"),
        runtime: Runtime.NODEJS_26_X,
        architecture: Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.seconds(10),
        loggingFormat: LoggingFormat.JSON,
        environment: {
          OTLP_SECRET_ARN: otlpSecret.secretArn,
        },
        bundling: {
          format: OutputFormat.ESM,
          mainFields: ["module", "main"],
          minify: true,
        },
      });
      otlpSecret.grantRead(otlpReceiver);

      const receiverUrl = otlpReceiver.addFunctionUrl({
        authType: FunctionUrlAuthType.NONE,
      });

      // Function URLs end with a trailing slash; CloudWatch Logs appends /v1/logs and
      // /v1/traces to Endpoint, so strip it.
      const receiverHost = Fn.select(
        0,
        Fn.split("/", Fn.select(1, Fn.split("https://", receiverUrl.url))),
      );
      baseEndpoint = `https://${receiverHost}`;
      authentication = {
        ApiKey: {
          HeaderName: "x-api-key",
          SecretArn: otlpSecret.secretArn,
        },
      };
      // Exclude the receiver's own log group to prevent an infinite log recursion loop.
      selectionCriteria = `LogGroupName NOT IN ["/aws/lambda/${otlpReceiver.functionName}"]`;

      if (secretPolicy.policyDependable) {
        policyDependencies.push(secretPolicy.policyDependable as Construct);
      }
      policyDependencies.push(otlpReceiver);

      new CfnOutput(this, "ReceiverFunctionName", {
        value: otlpReceiver.functionName,
      });
      new CfnOutput(this, "ReceiverUrl", {
        value: receiverUrl.url,
      });
    } else {
      const env = validateEnv(["OTLP_ENDPOINT", "OTLP_SECRET_ARN"]);
      baseEndpoint = env.OTLP_ENDPOINT.replace(/\/+$/, "");

      const authType = process.env.OTLP_AUTH_TYPE ?? "apiKey";
      if (authType === "bearerToken") {
        authentication = {
          BearerToken: {
            SecretArn: env.OTLP_SECRET_ARN,
          },
        };
      } else if (authType === "apiKey") {
        authentication = {
          ApiKey: {
            HeaderName: process.env.OTLP_API_KEY_HEADER ?? "x-api-key",
            SecretArn: env.OTLP_SECRET_ARN,
          },
        };
      } else {
        throw new Error(`OTLP_AUTH_TYPE must be "apiKey" or "bearerToken", got "${authType}"`);
      }
    }

    //==============================================================================
    // ACCOUNT-LEVEL OTLP SUBSCRIPTION FILTER POLICY
    //==============================================================================

    // CloudWatch Logs validates the secret and sends a live OTLP health-check probe to
    // each configured endpoint when creating this policy.
    const policyDocument =
      signals === "traces"
        ? {
            OtlpDestination: {
              TracesEndpoint: `${baseEndpoint}/v1/traces`,
              Authentication: authentication,
            },
            FieldSelectionCriteria: '@data_format = "AWS-OTEL-TRACE-V1"',
            FilterPattern: "",
          }
        : {
            OtlpDestination: {
              Endpoint: baseEndpoint,
              Authentication: authentication,
            },
            FilterPattern: "",
          };

    const otlpAccountPolicy = new CfnAccountPolicy(this, "OtlpDeliveryAccountPolicy", {
      policyName: "CwlOtlpDeliveryAccountPolicy",
      policyType: "SUBSCRIPTION_FILTER_POLICY",
      scope: "ALL",
      policyDocument: JSON.stringify(policyDocument),
      ...(selectionCriteria ? { selectionCriteria } : {}),
    });

    for (const dep of policyDependencies) {
      otlpAccountPolicy.node.addDependency(dep);
    }

    //==============================================================================
    // OUTPUTS
    //==============================================================================

    new CfnOutput(this, "ProducerFunctionName", {
      value: producer.functionName,
    });
  }
}
