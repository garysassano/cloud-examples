import type { ServerResponse } from "node:http";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  type AuthInfo,
  type AuthMetadataOptions,
  OAuthError,
  OAuthErrorCode,
  type OAuthMetadata,
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  oauthMetadataResponse,
  verifyBearerToken,
} from "@modelcontextprotocol/server";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface CognitoConfig {
  issuer: string;
  resourceUrl: string;
  requiredScope: string;
}

export interface OAuthRuntime {
  readonly resourceServerUrl: URL;
  readonly resourceMetadataUrl: string;
  readonly requiredScope: string;
  readonly metadataOptions: AuthMetadataOptions;
  readonly demoCimdClientId: string;
  verifyAuthorizationHeader(authorizationHeader: string | undefined): Promise<AuthInfo>;
  handleWellKnown(request: Request): Response | undefined;
  handleDemoCimd(request: Request): Response;
}

const ssm = new SSMClient({});
let runtimePromise: Promise<OAuthRuntime> | undefined;

async function loadOAuthRuntime(paramName: string): Promise<OAuthRuntime> {
  const param = await ssm.send(new GetParameterCommand({ Name: paramName }));
  const rawValue = param.Parameter?.Value;
  if (!rawValue) {
    throw new Error(`SSM parameter ${paramName} is empty or missing`);
  }
  const config = JSON.parse(rawValue) as CognitoConfig;
  const resourceServerUrl = new URL(config.resourceUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);

  const discoveryUrl = `${config.issuer}/.well-known/openid-configuration`;
  const discoveryRes = await fetch(discoveryUrl);
  if (!discoveryRes.ok) {
    throw new Error(`Failed to fetch Cognito discovery metadata (${discoveryRes.status})`);
  }
  const oauthMetadata = (await discoveryRes.json()) as OAuthMetadata & { jwks_uri?: string };
  if (!oauthMetadata.jwks_uri) {
    throw new Error("Cognito discovery metadata is missing jwks_uri");
  }

  const jwks = createRemoteJWKSet(new URL(oauthMetadata.jwks_uri));

  const metadataOptions: AuthMetadataOptions = {
    oauthMetadata,
    resourceServerUrl,
    scopesSupported: [config.requiredScope],
    resourceName: "lambda-web-mcp-server",
  };
  // Validate the issuer URL once at startup so misconfiguration fails fast.
  const protectedResourceMetadata = buildOAuthProtectedResourceMetadata(metadataOptions);

  const demoCimdClientId = new URL("/cimd/demo-client.json", resourceServerUrl).href;
  const demoCimdDocument = {
    client_id: demoCimdClientId,
    client_name: "Demo CIMD MCP Client",
    redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer: config.issuer,
          audience: resourceServerUrl.href,
        });

        // Reject Cognito ID tokens even if one matches the issuer; only access tokens carry
        // OAuth scopes and resource binding.
        if (payload.token_use !== "access") {
          throw new OAuthError(OAuthErrorCode.InvalidToken, "Token is not an access token");
        }
        if (typeof payload.client_id !== "string" || !payload.client_id) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, "Access token is missing client_id");
        }
        if (typeof payload.exp !== "number") {
          throw new OAuthError(OAuthErrorCode.InvalidToken, "Access token is missing exp");
        }

        const scopes =
          typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [];

        const audience =
          typeof payload.aud === "string"
            ? payload.aud
            : Array.isArray(payload.aud)
              ? payload.aud.find((entry) => entry === resourceServerUrl.href)
              : undefined;

        return {
          token,
          clientId: payload.client_id,
          scopes,
          expiresAt: payload.exp,
          resource: audience ? new URL(audience) : undefined,
          extra: {
            sub: typeof payload.sub === "string" ? payload.sub : undefined,
            username: typeof payload.username === "string" ? payload.username : undefined,
          },
        };
      } catch (error) {
        if (error instanceof OAuthError) throw error;
        const message = error instanceof Error ? error.message : "Token verification failed";
        throw new OAuthError(OAuthErrorCode.InvalidToken, message);
      }
    },
  };

  return {
    resourceServerUrl,
    resourceMetadataUrl,
    requiredScope: config.requiredScope,
    metadataOptions,
    demoCimdClientId,

    verifyAuthorizationHeader(authorizationHeader) {
      return verifyBearerToken(authorizationHeader, {
        verifier,
        expectedResource: resourceServerUrl,
        requiredScopes: [config.requiredScope],
        resourceMetadataUrl,
      });
    },

    handleWellKnown(request) {
      const matched = oauthMetadataResponse(request, metadataOptions);
      if (matched) return matched;

      // Some MCP clients also probe the root Protected Resource Metadata path as a fallback.
      const pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
      if (pathname === "/.well-known/oauth-protected-resource") {
        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            },
          });
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          return Response.json(
            { error: "method_not_allowed", error_description: "Use GET or HEAD" },
            {
              status: 405,
              headers: { Allow: "GET, HEAD, OPTIONS", "Access-Control-Allow-Origin": "*" },
            },
          );
        }
        const response = Response.json(protectedResourceMetadata, {
          headers: { "Access-Control-Allow-Origin": "*" },
        });
        return request.method === "HEAD"
          ? new Response(null, { status: response.status, headers: response.headers })
          : response;
      }

      return undefined;
    },

    handleDemoCimd(request) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return Response.json(
          { error: "method_not_allowed", error_description: "Use GET or HEAD" },
          { status: 405, headers: { Allow: "GET, HEAD" } },
        );
      }
      const response = Response.json(demoCimdDocument, {
        headers: {
          "Cache-Control": "public, max-age=86400",
        },
      });
      return request.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    },
  };
}

export function getOAuthRuntime(paramName: string): Promise<OAuthRuntime> {
  if (!runtimePromise) {
    runtimePromise = loadOAuthRuntime(paramName).catch((error: unknown) => {
      // Clear the cached promise on failure so the next request retries.
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
}

export async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  const body = Buffer.from(await response.arrayBuffer());
  res.end(body);
}
