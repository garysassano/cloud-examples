import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedPolicy } from "aws-cdk-lib/aws-iam";
import {
  WebFunction,
  WebFunctionAuthType,
  WebFunctionCode,
  WebFunctionRuntime,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";
import { buildSync } from "esbuild";

const FUNCTION_NAME = "lambda-web-mcp-server";

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    // Bundle the server at synth, as NodejsFunction does. The asset hash tracks the bundle's
    // contents, so an unchanged server uploads nothing and keeps its revision.
    const outdir = mkdtempSync(join(tmpdir(), "web-function-"));
    buildSync({
      entryPoints: [join(import.meta.dirname, "../functions/mcp-server/index.ts")],
      outfile: join(outdir, "index.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      mainFields: ["module", "main"],
      minify: true,
      sourcemap: true,
      banner: { js: "process.setSourceMapsEnabled(true);" },
      logLevel: "error",
    });

    const logGroup = new LogGroup(this, "McpServerLogs", {
      logGroupName: `/aws/lambda/web/${FUNCTION_NAME}`,
      retention: RetentionDays.ONE_WEEK,
    });

    // MCP server over stateless Streamable HTTP. Its endpoint uses IAM_AUTH, so Lambda only
    // forwards requests signed with SigV4 by a principal allowed to invoke it.
    const mcpServer = new WebFunction(this, "McpServer", {
      webFunctionName: FUNCTION_NAME,
      code: WebFunctionCode.fromAssetToManagedBucket(outdir),
      runtime: WebFunctionRuntime.NODEJS_26_X,
      entryPoint: "index.mjs",
      logGroup,
      // Long enough for the largest count_primes call while other requests share the CPU.
      timeout: Duration.minutes(5),
      defaultEndpointAuth: WebFunctionAuthType.IAM_AUTH,
      defaultEndpoint: { endpointName: "live" },
    });

    // Principals in this account with broad Lambda permissions, such as administrators, can
    // already call the server. Attach this policy to any other role or user that should.
    const invokePolicy = new ManagedPolicy(this, "InvokeMcpServer", {
      description: "Allows calling the lambda-web-mcp-server endpoint",
    });
    mcpServer.endpoint.grants.invoke(invokePolicy);

    new CfnOutput(this, "McpServerUrl", {
      value: `https://${mcpServer.endpoint.domainName}/mcp`,
      description: "MCP endpoint URL, for mcp-proxy-for-aws",
    });
    new CfnOutput(this, "InvokePolicyArn", {
      value: invokePolicy.managedPolicyArn,
      description: "Managed policy that allows calling the MCP server",
    });
  }
}
