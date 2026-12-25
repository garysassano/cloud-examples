import { timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { decodeOtlpLogs, decodeOtlpTraces } from "./otlp-decode.js";

const secrets = new SecretsManagerClient({});
const secretArn = process.env.OTLP_SECRET_ARN;
if (!secretArn) {
  throw new Error("OTLP_SECRET_ARN is required");
}

let cachedApiKey: Promise<string> | undefined;

function getExpectedApiKey(): Promise<string> {
  if (!cachedApiKey) {
    cachedApiKey = secrets.send(new GetSecretValueCommand({ SecretId: secretArn })).then((res) => {
      if (!res.SecretString) {
        throw new Error("OTLP secret has no SecretString");
      }
      return res.SecretString;
    });
  }
  return cachedApiKey;
}

function keysMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => {
  const receivedAt = Date.now();
  const headers = event.headers ?? {};
  const expectedKey = await getExpectedApiKey();

  if (!keysMatch(headers["x-api-key"], expectedKey)) {
    return {
      statusCode: 401,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "unauthorized" }),
    };
  }

  const rawBuf = event.body
    ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8")
    : Buffer.alloc(0);

  const isGzip =
    headers["content-encoding"]?.toLowerCase() === "gzip" ||
    (rawBuf[0] === 0x1f && rawBuf[1] === 0x8b);
  const bodyBuf = isGzip ? gunzipSync(rawBuf) : rawBuf;

  const path = event.rawPath;
  let signal: "logs" | "traces" | "unknown" = "unknown";
  let payload: unknown = null;

  if (path.endsWith("/v1/logs")) {
    signal = "logs";
    payload = decodeOtlpLogs(bodyBuf);
  } else if (path.endsWith("/v1/traces")) {
    signal = "traces";
    payload = decodeOtlpTraces(bodyBuf);
  }

  console.log(
    JSON.stringify({
      receivedAt,
      signal,
      path,
      contentType: headers["content-type"],
      contentEncoding: headers["content-encoding"],
      compressedBytes: rawBuf.length,
      uncompressedBytes: bodyBuf.length,
      payload,
    }),
  );

  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: "{}",
  };
};
