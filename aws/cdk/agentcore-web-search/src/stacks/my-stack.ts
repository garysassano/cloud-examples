import { join } from "node:path";
import {
  EndpointType,
  LambdaIntegration,
  ResponseTransferMode,
  RestApi,
} from "aws-cdk-lib/aws-apigateway";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Architecture, LoggingFormat, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";

// Amazon Ergo-1.0 through the global cross-Region inference profile (in-Region calls are not
// supported).
const FOUNDATION_MODEL_ID = "amazon.ergo-1.0";
const INFERENCE_PROFILE_ID = `global.${FOUNDATION_MODEL_ID}`;

// AWS-managed web search tool identifier for the InvokeWebSearch data-plane API.
const WEB_SEARCH_ID = "web-search.v1";

// Multi-turn reasoning and web search loops can run past API Gateway's 29s buffered timeout;
// ResponseTransferMode.STREAM lifts the integration timeout above 29s without a quota increase.
const REQUEST_TIMEOUT = Duration.minutes(5);

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    //==============================================================================
    // LAMBDA
    //==============================================================================

    const agentFunction = new NodejsFunction(this, "AgentCoreWebSearchFunction", {
      functionName: "agentcore-web-search-function",
      entry: join(import.meta.dirname, "../functions/agentcore-web-search", "index.ts"),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 512,
      timeout: REQUEST_TIMEOUT,
      loggingFormat: LoggingFormat.JSON,
      environment: {
        MODEL_ID: INFERENCE_PROFILE_ID,
        WEB_SEARCH_ID,
      },
      bundling: {
        // Bundle the SDK so InvokeWebSearchCommand does not depend on the Lambda runtime's copy.
        bundleAwsSDK: true,
      },
    });

    // Global cross-Region inference requires three statements: the Regional inference profile,
    // the foundation model in the requesting Region, and the Region-less global foundation model
    // resource (with aws:RequestedRegion = "unspecified") for cross-Region routing.
    const inferenceProfileArn = this.formatArn({
      service: "bedrock",
      resource: "inference-profile",
      resourceName: INFERENCE_PROFILE_ID,
    });
    agentFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [inferenceProfileArn],
        conditions: {
          StringEquals: { "aws:RequestedRegion": this.region },
        },
      }),
    );
    agentFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [
          this.formatArn({
            service: "bedrock",
            account: "",
            resource: "foundation-model",
            resourceName: FOUNDATION_MODEL_ID,
          }),
        ],
        conditions: {
          StringEquals: {
            "aws:RequestedRegion": this.region,
            "bedrock:InferenceProfileArn": inferenceProfileArn,
          },
        },
      }),
    );
    agentFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [
          this.formatArn({
            service: "bedrock",
            region: "",
            account: "",
            resource: "foundation-model",
            resourceName: FOUNDATION_MODEL_ID,
          }),
        ],
        conditions: {
          StringEquals: {
            "aws:RequestedRegion": "unspecified",
            "bedrock:InferenceProfileArn": inferenceProfileArn,
          },
        },
      }),
    );

    // The AgentCore Web Search tool ARN uses the literal account ID "aws" because AWS owns it.
    agentFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock-agentcore:InvokeWebSearch"],
        resources: [
          this.formatArn({
            service: "bedrock-agentcore",
            account: "aws",
            resource: "tool",
            resourceName: WEB_SEARCH_ID,
          }),
        ],
      }),
    );

    //==============================================================================
    // APIGW
    //==============================================================================

    const api = new RestApi(this, "AgentCoreWebSearchApi", {
      restApiName: "agentcore-web-search-api",
      description: "REST API that grounds Amazon Bedrock answers with AgentCore Web Search",
      // A Regional endpoint allows up to 5 minutes idle before the first streamed byte (vs 30s on edge).
      endpointTypes: [EndpointType.REGIONAL],
      deployOptions: {
        // The API is public and every request spends Bedrock tokens and web search queries.
        throttlingRateLimit: 5,
        throttlingBurstLimit: 10,
      },
    });

    // {api}/ask
    const askResource = api.root.addResource("ask");
    askResource.addMethod(
      "POST",
      new LambdaIntegration(agentFunction, {
        responseTransferMode: ResponseTransferMode.STREAM,
        timeout: REQUEST_TIMEOUT,
      }),
    );

    //==============================================================================
    // OUTPUTS
    //==============================================================================

    new CfnOutput(this, "WebSearchApiUrl", {
      value: api.urlForPath(askResource.path),
      description: "API Gateway endpoint URL for web-grounded Q&A",
    });
  }
}
