import { randomUUID } from "node:crypto";
import { type IncomingMessage, createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import { localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import {
  type AuthInfo,
  McpServer,
  bearerAuthChallengeResponse,
  createMcpHandler,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { getOAuthRuntime, writeWebResponse } from "./auth.js";

// Lambda sets the address to listen on, and OAuth deployments also set CONFIG_PARAM_NAME. Without
// AWS_LAMBDA_HTTP_ENDPOINT, the server runs locally on loopback only, behind the SDK's guard
// against DNS rebinding.
const lambdaEndpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
const configParamName = process.env.CONFIG_PARAM_NAME;
const [hostname, port] = (lambdaEndpoint ?? "127.0.0.1:3000").split(":");
const validateHost = lambdaEndpoint ? () => true : localhostHostValidation();

// One execution environment serves many requests at once, so these describe the environment,
// not a request.
const environment = {
  id: randomUUID().slice(0, 8),
  startedAt: new Date(),
  requests: 0,
  inFlight: 0,
};

const MAX_LIMIT = 100_000_000;
// Counting yields to the event loop after each slice, so one long call doesn't stall the other
// requests that share the environment, and progress and cancellation get through.
const SLICE_MS = 50;

function isPrime(n: number): boolean {
  if (n < 4) return n > 1;
  if (n % 2 === 0 || n % 3 === 0) return false;
  for (let i = 5; i * i <= n; i += 6) {
    if (n % i === 0 || n % (i + 2) === 0) return false;
  }
  return true;
}

function jsonResult<T extends Record<string, unknown>>(result: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function classifyClientId(clientId: string): "dcr" | "cimd" | "regular" {
  if (clientId.startsWith("dcr_")) return "dcr";
  if (clientId.startsWith("https://")) return "cimd";
  return "regular";
}

// The handler builds a new server for each request, which keeps concurrent requests apart.
function buildServer(): McpServer {
  const server = new McpServer({ name: "lambda-web-mcp-server", version: "1.0.0" });

  server.registerTool(
    "get_environment",
    {
      title: "Get environment",
      description:
        "Describe the Lambda execution environment that served this call: its ID, Region, age, " +
        "how many MCP requests it has served, and how many are in flight right now.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      jsonResult({
        environmentId: environment.id,
        region: process.env.AWS_REGION ?? "local",
        uptimeSeconds: Math.round((Date.now() - environment.startedAt.getTime()) / 1000),
        requestsServed: environment.requests,
        requestsInFlight: environment.inFlight,
      }),
  );

  server.registerTool(
    "count_primes",
    {
      title: "Count primes",
      description:
        "Count the prime numbers up to a limit by trial division. This is deliberately CPU-bound, " +
        "reports progress as it goes, and stops when the call is cancelled.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(2)
          .max(MAX_LIMIT)
          .default(20_000_000)
          .describe(`Count primes from 2 up to and including this number (at most ${MAX_LIMIT}).`),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }, ctx) => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      const start = performance.now();
      let primes = 0;
      let n = 2;
      let lastPercent = 0;

      while (n <= limit) {
        const sliceEnd = performance.now() + SLICE_MS;
        while (n <= limit && performance.now() < sliceEnd) {
          // Check the clock every 10,000 numbers rather than on each one.
          const batchEnd = Math.min(limit, n + 9_999);
          for (; n <= batchEnd; n++) if (isPrime(n)) primes++;
        }
        await setImmediate();
        if (ctx.mcpReq.signal.aborted) {
          return { isError: true, content: [{ type: "text" as const, text: "Cancelled" }] };
        }

        // Report each new 10% only, so a big limit doesn't flood the client.
        const percent = Math.floor(((n - 1) / limit) * 10) * 10;
        if (progressToken !== undefined && percent > lastPercent && n <= limit) {
          lastPercent = percent;
          await ctx.mcpReq.notify({
            method: "notifications/progress",
            params: {
              progressToken,
              progress: n - 1,
              total: limit,
              message: `${percent}%: ${primes.toLocaleString("en-US")} primes so far`,
            },
          });
        }
      }

      return jsonResult({
        limit,
        primes,
        elapsedMs: Math.round(performance.now() - start),
        environmentId: environment.id,
      });
    },
  );

  if (configParamName) {
    server.registerTool(
      "whoami",
      {
        title: "Who am I",
        description:
          "Report the authenticated Cognito user, OAuth client ID (showing whether it came from " +
          "DCR or CIMD), RFC 8707 audience, and granted scopes from the verified access token.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (_args, ctx) => {
        const auth = ctx.http?.authInfo;
        return jsonResult({
          username: auth?.extra?.username ?? null,
          sub: auth?.extra?.sub ?? null,
          clientId: auth?.clientId ?? null,
          clientRegistration: auth ? classifyClientId(auth.clientId) : null,
          audience: auth?.resource?.href ?? null,
          scopes: auth?.scopes ?? [],
          expiresAt: auth?.expiresAt ? new Date(auth.expiresAt * 1000).toISOString() : null,
        });
      },
    );
  }

  return server;
}

const handleMcp = toNodeHandler(createMcpHandler(buildServer));

function toMetadataRequest(req: IncomingMessage, origin: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return new Request(new URL(req.url ?? "/", origin), {
    method: req.method ?? "GET",
    headers,
  });
}

const server = createServer((req, res) => {
  void (async () => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (!validateHost(req, res)) return;

    if (configParamName) {
      const auth = await getOAuthRuntime(configParamName);

      if (pathname.startsWith("/.well-known/")) {
        const webReq = toMetadataRequest(req, auth.resourceServerUrl.origin);
        const metadataRes = auth.handleWellKnown(webReq);
        if (metadataRes) {
          await writeWebResponse(res, metadataRes);
          return;
        }
      }

      if (pathname === "/cimd/demo-client.json") {
        const webReq = toMetadataRequest(req, auth.resourceServerUrl.origin);
        await writeWebResponse(res, auth.handleDemoCimd(webReq));
        return;
      }

      if (pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      let authInfo: AuthInfo;
      try {
        authInfo = await auth.verifyAuthorizationHeader(req.headers.authorization);
      } catch (error) {
        const challenge = bearerAuthChallengeResponse(error, {
          requiredScopes: [auth.requiredScope],
          resourceMetadataUrl: auth.resourceMetadataUrl,
        });
        await writeWebResponse(res, challenge);
        return;
      }

      (req as IncomingMessage & { auth?: AuthInfo }).auth = authInfo;
    } else if (pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    environment.requests++;
    environment.inFlight++;
    res.on("close", () => environment.inFlight--);
    await handleMcp(req, res);
  })().catch((error: unknown) => {
    console.error("MCP request failed", error);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    } else {
      res.end();
    }
  });
});

server.listen(Number(port), hostname, () => {
  console.log(`MCP server listening on http://${hostname}:${port}/mcp`);
});
