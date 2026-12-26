import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CfnUserPoolPropsMixin } from "@aws-cdk/cfn-property-mixins/aws-cognito";
import {
  CfnCIMDPolicy,
  CfnManagedLoginBranding,
  FeaturePlan,
  ManagedLoginVersion,
  OAuthScope,
  ResourceServerScope,
  UserPool,
  UserPoolClientIdentityProvider,
} from "aws-cdk-lib/aws-cognito";
import { ManagedPolicy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import {
  WebFunction,
  WebFunctionAuthType,
  WebFunctionCode,
  WebFunctionRuntime,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import {
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
  Validations,
} from "aws-cdk-lib/core";
import type { Construct } from "constructs";
import { buildSync } from "esbuild";
import { getAuthMode, getCimdPatterns } from "../utils/config.js";

const FUNCTION_NAME = "lambda-web-mcp-server";
const READ_SCOPE_NAME = "read";

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    const authMode = getAuthMode(this.node.tryGetContext("auth"));
    const isOAuth = authMode === "oauth";
    const extraCimdPatterns = isOAuth
      ? getCimdPatterns(this.node.tryGetContext("cimdUrlPatterns"))
      : [];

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

    // In OAuth mode, the Web Function reads its Cognito issuer and MCP resource URL from this
    // fixed-name SSM parameter at cold start. That breaks what would otherwise be a CloudFormation
    // cycle: Cognito's DCR allowed scopes and resource server need the endpoint URL, while the
    // server needs the user pool's issuer URL.
    const configParamName = `/${this.stackName}/cognito-config`;

    // MCP server over stateless Streamable HTTP. IAM mode lets Lambda enforce SigV4 before the
    // request reaches code; OAuth mode uses APPLICATION_MANAGED so clients can fetch discovery
    // documents and receive a 401 WWW-Authenticate challenge from the server itself.
    const mcpServer = new WebFunction(this, "McpServer", {
      webFunctionName: FUNCTION_NAME,
      code: WebFunctionCode.fromAssetToManagedBucket(outdir),
      runtime: WebFunctionRuntime.NODEJS_26_X,
      entryPoint: "index.mjs",
      logGroup,
      // Long enough for the largest count_primes call while other requests share the CPU.
      timeout: Duration.minutes(5),
      defaultEndpointAuth: isOAuth
        ? WebFunctionAuthType.APPLICATION_MANAGED
        : WebFunctionAuthType.IAM_AUTH,
      defaultEndpoint: { endpointName: "live" },
      environment: isOAuth ? { CONFIG_PARAM_NAME: configParamName } : undefined,
    });

    const mcpServerUrl = `https://${mcpServer.endpoint.domainName}/mcp`;

    if (!isOAuth) {
      // Principals in this account with broad Lambda permissions, such as administrators, can
      // already call the server. Attach this policy to any other role or user that should.
      const invokePolicy = new ManagedPolicy(this, "InvokeMcpServer", {
        description: "Allows calling the lambda-web-mcp-server endpoint",
      });
      mcpServer.endpoint.grants.invoke(invokePolicy);

      new CfnOutput(this, "McpServerUrl", {
        value: mcpServerUrl,
        description: "MCP endpoint URL, for mcp-proxy-for-aws",
      });
      new CfnOutput(this, "InvokePolicyArn", {
        value: invokePolicy.managedPolicyArn,
        description: "Managed policy that allows calling the MCP server",
      });
      return;
    }

    Validations.of(mcpServer.endpoint).acknowledge({
      id: "Annotation::@aws-cdk/aws-lambda:webFunctionPublicEndpoint",
      reason:
        "The endpoint must be reachable unauthenticated for OAuth discovery; the server enforces Cognito Bearer JWT auth on /mcp",
    });

    // Grant read access by static parameter ARN rather than StringParameter.grantRead() so the
    // Web Function's role does not depend on the parameter resource below.
    mcpServer.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          this.formatArn({
            service: "ssm",
            resource: "parameter",
            resourceName: configParamName.slice(1),
          }),
        ],
      }),
    );

    const requiredScope = `${mcpServerUrl}/${READ_SCOPE_NAME}`;
    const demoCimdUrlPattern = `https://${mcpServer.endpoint.domainName}/cimd/*`;
    const demoCimdClientId = `https://${mcpServer.endpoint.domainName}/cimd/demo-client.json`;

    // Dynamic client registration, CIMD, and resource-bound access tokens all require the
    // Essentials or Plus plan and a managed login domain.
    const userPool = new UserPool(this, "UserPool", {
      featurePlan: FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Enable open Dynamic Client Registration for authorization-code MCP clients. Leave
    // client_credentials off for open DCR so unknown callers cannot mint M2M tokens.
    userPool.with(
      new CfnUserPoolPropsMixin({
        dcrConfiguration: {
          enableStatus: "Enabled",
          openDcrEnabled: true,
          openDcrGrantTypes: ["code"],
          authenticatedGrantTypes: [],
          allowedScopes: [requiredScope],
        },
      }),
    );
    Validations.of(userPool).acknowledge({
      id: "CloudFormation-Validate::F3002",
      reason:
        "The bundled CloudFormation Validate schemas predate AWS::Cognito::UserPool DcrConfiguration",
    });

    // Every domain on a DCR-enabled user pool must use managed login (version 2), which is also
    // required for RFC 8707 resource binding. Prefixes are unique per Region, so this one ends
    // with the final segment of the stack's ID.
    const stackIdSuffix = Fn.select(4, Fn.split("-", Fn.select(2, Fn.split("/", this.stackId))));
    const domain = userPool.addDomain("Domain", {
      cognitoDomain: { domainPrefix: `mcp-oauth-${stackIdSuffix}` },
      managedLoginVersion: ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    // Cognito matches the RFC 8707 `resource` parameter from MCP clients against the resource
    // server identifier, so the identifier is the exact MCP endpoint URL.
    const readScope = new ResourceServerScope({
      scopeName: READ_SCOPE_NAME,
      scopeDescription: "Call MCP tools",
    });
    const resourceServer = userPool.addResourceServer("McpResourceServer", {
      identifier: mcpServerUrl,
      userPoolResourceServerName: FUNCTION_NAME,
      scopes: [readScope],
    });

    // Base public app client backing the CIMD policy. Cognito takes redirect URIs from each
    // client's hosted metadata document, and grants only the intersection of grant types and
    // scopes allowed here and requested by the client.
    const cimdClient = userPool.addClient("CimdClient", {
      generateSecret: false,
      supportedIdentityProviders: [UserPoolClientIdentityProvider.COGNITO],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.OPENID, OAuthScope.resourceServer(resourceServer, readScope)],
        callbackUrls: ["http://127.0.0.1/callback"],
      },
    });

    // Dynamically registered clients automatically get Cognito's default managed login style,
    // whereas a regular app client backing a CIMD policy needs an explicit branding style or
    // managed login returns "Login pages unavailable".
    const cimdBranding = new CfnManagedLoginBranding(this, "CimdClientBranding", {
      userPoolId: userPool.userPoolId,
      clientId: cimdClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    cimdBranding.node.addDependency(domain);

    const cimdPolicy = new CfnCIMDPolicy(this, "CimdPolicy", {
      userPoolId: userPool.userPoolId,
      clientId: cimdClient.userPoolClientId,
      policyName: "mcp-clients",
      urlPatterns: [demoCimdUrlPattern, ...extraCimdPatterns],
    });
    Validations.of(cimdPolicy).acknowledge({
      id: "CloudFormation-Validate::F3006",
      reason: "The bundled CloudFormation Validate schemas predate AWS::Cognito::CIMDPolicy",
    });

    const configParameter = new StringParameter(this, "CognitoConfigParameter", {
      parameterName: configParamName,
      stringValue: JSON.stringify({
        issuer: userPool.userPoolProviderUrl,
        resourceUrl: mcpServerUrl,
        requiredScope,
      }),
      description: "Cognito issuer and MCP resource settings read by lambda-web-mcp-server",
    });
    // Ensure the domain, resource server, and CIMD policy exist before the parameter is published.
    configParameter.node.addDependency(domain, resourceServer, cimdPolicy);

    new CfnOutput(this, "Region", { value: this.region });
    new CfnOutput(this, "McpServerUrl", {
      value: mcpServerUrl,
      description: "MCP endpoint URL (add directly to an OAuth-capable MCP client)",
    });
    new CfnOutput(this, "ProtectedResourceMetadataUrl", {
      value: `https://${mcpServer.endpoint.domainName}/.well-known/oauth-protected-resource/mcp`,
      description: "RFC 9728 Protected Resource Metadata document",
    });
    new CfnOutput(this, "UserPoolId", {
      value: userPool.userPoolId,
      description: "Cognito user pool ID (create demo users here)",
    });
    new CfnOutput(this, "IssuerUrl", {
      value: userPool.userPoolProviderUrl,
      description: "Cognito OIDC issuer URL",
    });
    new CfnOutput(this, "OidcDiscoveryUrl", {
      value: `${userPool.userPoolProviderUrl}/.well-known/openid-configuration`,
      description: "Cognito OIDC discovery document (advertises DCR and CIMD)",
    });
    new CfnOutput(this, "DemoCimdClientId", {
      value: demoCimdClientId,
      description: "Sample CIMD client metadata URL hosted by the server",
    });
  }
}
