# cdk-lambda-web-mcp-server

CDK app that runs a remote [MCP](https://modelcontextprotocol.io/) server as an [AWS Lambda Web Function](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html) over stateless Streamable HTTP, with two authentication modes selected by `-c auth=iam` (default) or `-c auth=oauth`.

In IAM mode (`-c auth=iam`), the endpoint uses `IamAuth`, so Lambda rejects any request that isn't signed with SigV4 by a principal allowed `lambda:InvokeWebFunctionEndpoint` before the request reaches the code. Clients such as Claude Code can't sign requests themselves, so [MCP Proxy for AWS](https://github.com/aws/mcp-proxy-for-aws) runs locally as a stdio MCP server and signs each request with your AWS credentials.

In OAuth mode (`-c auth=oauth`), the same server uses Amazon Cognito as its OAuth 2.1 authorization server with [dynamic client registration (DCR)](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-dynamic-client-registration.html), [client ID metadata documents (CIMD)](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-client-id-metadata.html), and [RFC 8707 resource binding](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-define-resource-servers.html). OAuth-capable MCP clients such as Claude Code connect directly to the server URL with no local proxy, discover Cognito from the server's RFC 9728 Protected Resource Metadata document, register at runtime via DCR (or identify themselves with a CIMD URL), sign in through managed login with PKCE, and send audience-bound Bearer access tokens.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
  - The target Region must offer Web Functions. They launched in `us-east-1`, `us-east-2`, `us-west-2`, `eu-west-1`, and `ap-northeast-1`, and this example was also deployed to `eu-central-1` in November 2026.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain.
- **_IAM mode (`-c auth=iam`):_**
  - [Install uv](https://docs.astral.sh/uv/getting-started/installation/), whose `uvx` runs MCP Proxy for AWS 2.0.0 or later for your MCP client.
- **_OAuth mode (`-c auth=oauth`):_**
  - The [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), `curl`, and [jq](https://jqlang.org/download/) for creating a demo user and inspecting discovery documents, plus an OAuth-capable MCP client such as Claude Code.

## Configuration

- `-c auth=iam` (default) or `-c auth=oauth` selects the authentication mode.
- `-c cimdUrlPatterns="https://client.example.com/oauth/client-metadata.json"` (OAuth mode only, optional) adds up to 4 comma-separated HTTPS URL patterns to the Cognito CIMD policy alongside the server's built-in demo client pattern (`https://<endpoint>/cimd/*`). Each pattern may contain at most one `*` wildcard.

## Installation

```sh
mise install
pnpm install
```

## Development

```sh
pnpm dev
```

This runs the server on `http://127.0.0.1:3000/mcp` without authentication, listening on loopback only and rejecting other `Host` headers. Any MCP client that speaks Streamable HTTP can connect to it, for example:

```sh
claude mcp add --transport http lambda-web-mcp-local http://127.0.0.1:3000/mcp
```

## Deployment

### IAM mode (default)

```sh
pnpm run deploy
```

The stack outputs `McpServerUrl`, the server's MCP endpoint, and `InvokePolicyArn`, a managed policy that allows calling it.

### OAuth mode

```sh
pnpm run deploy -c auth=oauth
```

The stack outputs `McpServerUrl`, `ProtectedResourceMetadataUrl`, `UserPoolId`, `IssuerUrl`, `OidcDiscoveryUrl`, `DemoCimdClientId`, and `Region`.

## Usage

### IAM mode

Add the server to Claude Code through the proxy, replacing `<McpServerUrl>`:

```sh
claude mcp add lambda-web-mcp -- uvx mcp-proxy-for-aws-cli@latest <McpServerUrl> \
  --header x-amz-content-sha256=UNSIGNED-PAYLOAD
```

- `--header x-amz-content-sha256=UNSIGNED-PAYLOAD` adds a header that Lambda requires on every signed request and takes as the payload hash. The proxy doesn't send it by default, and every request fails with `403 Forbidden` without it.
- The proxy infers the `lambda` service and Region from the Web Function domain (`*.lambda-web.<region>.on.aws`) and signs with the default credential chain. Add `--profile <name>` to the proxy arguments, or `-e AWS_PROFILE=<name>` before `--`, to use a named profile.

The credentials must allow `lambda:InvokeWebFunctionEndpoint` on the endpoint. Administrators of the account already have it; attach the `InvokePolicyArn` policy to any other role or user. Other MCP clients use the same command and arguments in their own configuration.

Then ask Claude Code to count the primes up to 50 million. The call takes several seconds, and the server sends a progress notification every 10% to clients that ask for them. Ask which execution environment served a call to try `get_environment`.

Requests that aren't signed never reach the server:

```sh
curl -i -X POST <McpServerUrl>
```

```text
HTTP/1.1 403 Forbidden
```

### OAuth mode

Read the stack outputs into your shell (replace `<region>` with the Region you deployed to):

```sh
REGION='<region>'
output() {
  aws cloudformation describe-stacks --region "$REGION" \
    --stack-name cdk-lambda-web-mcp-server-dev \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
MCP_URL=$(output McpServerUrl)
PRM_URL=$(output ProtectedResourceMetadataUrl)
USER_POOL_ID=$(output UserPoolId)
OIDC_URL=$(output OidcDiscoveryUrl)
CIMD_CLIENT_ID=$(output DemoCimdClientId)
```

Create a user with a permanent password (at least 8 characters with an uppercase letter, a lowercase letter, a number, and a symbol):

```sh
PASSWORD='<password>'
aws cognito-idp admin-create-user --region "$REGION" --user-pool-id "$USER_POOL_ID" \
  --username demo-user --message-action SUPPRESS
aws cognito-idp admin-set-user-password --region "$REGION" --user-pool-id "$USER_POOL_ID" \
  --username demo-user --password "$PASSWORD" --permanent
```

Unauthenticated requests to `/mcp` receive a `401` challenge pointing to the RFC 9728 Protected Resource Metadata document:

```sh
curl -i -X POST "$MCP_URL"
```

```text
HTTP/1.1 401 Unauthorized
www-authenticate: Bearer error="invalid_token", error_description="Missing Authorization header", scope="https://<endpoint>/mcp/read", resource_metadata="https://<endpoint>/.well-known/oauth-protected-resource/mcp"
```

Inspect the Protected Resource Metadata document and Cognito's OIDC discovery document, which advertises both `registration_endpoint` (DCR) and `client_id_metadata_document_supported: true` (CIMD):

```sh
curl -s "$PRM_URL" | jq
curl -s "$OIDC_URL" | jq '{issuer, authorization_endpoint, token_endpoint, registration_endpoint, client_id_metadata_document_supported}'
```

Add the server directly to Claude Code with no local proxy:

```sh
claude mcp add --transport http lambda-web-mcp "$MCP_URL"
```

Authenticate when prompted, sign in as `demo-user` on Cognito's managed login page, and call `whoami` to see your Cognito username, dynamically registered `dcr_...` client ID, RFC 8707 audience, and granted `<McpServerUrl>/read` scope — or call `count_primes` and `get_environment` just as in IAM mode.

To list dynamically registered clients created in the pool:

```sh
aws cognito-idp list-user-pool-clients --region "$REGION" \
  --user-pool-id "$USER_POOL_ID" --client-type DCR
```

To exercise CIMD with the built-in metadata document at `$CIMD_CLIENT_ID`, send a PKCE (`S256`) authorization request to Cognito's authorization endpoint with `client_id=$CIMD_CLIENT_ID`, `redirect_uri=http://127.0.0.1:<port>/callback`, `resource=$MCP_URL`, and `scope=$MCP_URL/read`. Cognito fetches and validates the metadata JSON against the pool's CIMD policy and issues an access token whose `client_id` is that HTTPS URL.

## Cleanup

```sh
pnpm destroy
```

Pass `-c auth=oauth` if you deployed in OAuth mode. This removes every stack resource, including the code bucket with every version of the package, the server's log group, and (in OAuth mode) the user pool with its users, domain, CIMD policy, and dynamically registered clients, plus the SSM parameter. Lambda creates the bucket auto-delete function's log group outside the stack, so it remains until you delete it.

## Architecture Diagram

### IAM (`-c auth=iam`)

![Architecture Diagram - IAM](./src/assets/arch-iam.svg)

### OAuth (`-c auth=oauth`)

![Architecture Diagram - OAuth](./src/assets/arch-oauth.svg)

### Design Notes

- **IAM vs. OAuth.** `IamAuth` moves authentication to Lambda and authorization to IAM, with no user pool or token verification code, which suits users and agents that already hold AWS credentials at the cost of running a local SigV4 proxy. OAuth mode switches the endpoint to `ApplicationManaged` and adds Amazon Cognito with open DCR, CIMD, and RFC 8707 resource binding so spec-compliant MCP clients connect directly without a proxy.
- **Open DCR plus CIMD.** Open DCR lets clients such as Claude Code register public authorization-code clients at runtime without pre-creating app clients; `client_credentials` is left off for open DCR so unknown callers cannot mint M2M tokens. The CIMD policy lets clients that identify themselves with an HTTPS metadata URL authenticate without creating per-client registrations in the pool.
- **Breaking the CloudFormation cycle in OAuth mode.** Cognito's resource server and DCR allowed scopes need the Web Function's endpoint URL, while the Web Function needs the user pool's issuer URL. Writing the issuer and resource URL to a fixed-name SSM parameter that the Web Function reads once at cold start keeps the stack acyclic without a custom domain.
- **Stateless serving.** The handler builds a new MCP server for each request, so one execution environment can serve many requests at once, and any environment can serve any request. Anything that must outlive a request, such as a session, belongs in an external store.
- **CPU-bound tools.** Web Functions bill active CPU time, and an environment's requests share its CPU. `count_primes` works in 50 ms slices and yields between them, so other requests in the environment keep moving, and progress notifications and cancellation get through.

## Application Details

- `lambda-web-mcp-server`
  - A Node.js 26 Web Function with a 5-minute request timeout. Its `live` endpoint is a `HomeRegion` endpoint that sends all traffic to the latest revision, using `IamAuth` in IAM mode or `ApplicationManaged` in OAuth mode.
  - The [server](./src/functions/mcp-server/index.ts) answers `POST /mcp` over stateless Streamable HTTP, streaming server-sent events so progress notifications reach the client before the result. `GET` and `DELETE` return `405`, and other paths return `404`.
  - In OAuth mode (`CONFIG_PARAM_NAME` set), [auth.ts](./src/functions/mcp-server/auth.ts) reads `/<stack-name>/cognito-config` from SSM Parameter Store on first request, fetches Cognito's OIDC discovery document, and initializes a remote JWKS verifier with `jose`. The server additionally serves `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource` as a fallback), `/.well-known/oauth-authorization-server`, and `/cimd/demo-client.json`, and verifies every `/mcp` Bearer token (`iss`, `aud`, `exp`, `token_use === "access"`, and `<McpServerUrl>/read` scope) via `@modelcontextprotocol/server`'s `verifyBearerToken` and `bearerAuthChallengeResponse`.
  - Tools:
    - `get_environment` - Reports the ID, Region, age, requests served, and requests in flight of the execution environment that served the call.
    - `count_primes` - Counts the primes up to `limit` (20,000,000 by default, 100,000,000 at most) by trial division. It sends a progress notification every 10% when the client passes a `progressToken`, and stops when the client cancels the call or disconnects.
    - `whoami` (OAuth mode only) - Reports the verified Cognito `username`, `sub`, `clientId`, client registration type (`dcr`, `cimd`, or `regular`), RFC 8707 `audience`, granted `scopes`, and expiry.
  - Logs go to `/aws/lambda/web/lambda-web-mcp-server`, declared in the stack with one week's retention; `DenyLogGroupCreation` stops the execution role from recreating it after destroy.
- `WebFunction` L2 construct (`aws-cdk-lib/aws-lambda`)
  - esbuild bundles the server at synth into a temporary directory, and `WebFunctionCode.fromAssetToManagedBucket` stages the archive into a CDK-managed versioned S3 bucket with the service-principal read policy and copies each revision's code object into place via a custom resource.
  - A revision is immutable, so a changed bundle or setting replaces it. CloudFormation creates the new revision and points the endpoint at it before deleting the old one and its code object.
- Amazon Cognito user pool (OAuth mode only)
  - On the Essentials feature plan, with self sign-up disabled and a managed login (version 2) prefix domain `mcp-oauth-<suffix>`.
  - Enables `DcrConfiguration` through `CfnUserPoolPropsMixin` (`openDcrEnabled: true`, `openDcrGrantTypes: ["code"]`, `authenticatedGrantTypes: []`, `allowedScopes: ["<McpServerUrl>/read"]`).
  - Declares a `UserPoolResourceServer` whose identifier is `McpServerUrl` with the `read` scope, a public `UserPoolClient` with a default `CfnManagedLoginBranding` style (required for managed login pages on regular app clients; dynamically registered clients get the default style automatically), and an `AWS::Cognito::CIMDPolicy` covering `https://<endpoint>/cimd/*` plus any patterns passed via `-c cimdUrlPatterns`.
  - Acknowledges `CloudFormation-Validate::F3002` (`DcrConfiguration`) and `CloudFormation-Validate::F3006` (`AWS::Cognito::CIMDPolicy`) because the schemas bundled with `aws-cdk-lib` predate them, and `Annotation::@aws-cdk/aws-lambda:webFunctionPublicEndpoint` because the server enforces OAuth Bearer verification itself.
