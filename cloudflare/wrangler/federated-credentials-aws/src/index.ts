// Safe S3 object key characters: letters, digits, common path punctuation, and
// forward slashes, without leading slashes or parent-directory traversal.
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function parseKey(raw: string | null, defaultKey: string): string | null {
  const key = raw ?? defaultKey;
  if (!key || key.length > 512 || !SAFE_KEY.test(key)) return null;
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return key;
}

function encodeS3Key(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? error.cause.message : error.cause;
  return cause ? `${error.message}: ${String(cause)}` : error.message;
}

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    const reqUrl = new URL(request.url);
    if (reqUrl.pathname !== "/") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    const key = parseKey(reqUrl.searchParams.get("key"), env.S3_KEY);
    if (!key) {
      return Response.json({ error: "Invalid S3 object key" }, { status: 400 });
    }

    const s3Url = `https://${env.S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com/${encodeS3Key(key)}`;
    try {
      // The federated credential binding exchanges a Worker-scoped OIDC token
      // for a short-lived AWS STS session outside Worker memory and signs this
      // request with SigV4 before sending it to S3.
      const upstream = await env.AWS.fetch(s3Url);
      if (!upstream.ok) {
        const status = upstream.status === 404 || upstream.status === 403 ? upstream.status : 502;
        return Response.json(
          {
            error: `S3 GetObject failed (HTTP ${upstream.status})`,
            bucket: env.S3_BUCKET,
            key,
          },
          { status },
        );
      }

      const headers = new Headers();
      headers.set(
        "Content-Type",
        upstream.headers.get("Content-Type") ?? "application/octet-stream",
      );
      const etag = upstream.headers.get("ETag");
      if (etag) headers.set("ETag", etag);
      headers.set("X-S3-Bucket", env.S3_BUCKET);
      headers.set("X-S3-Key", key);
      return new Response(upstream.body, { status: 200, headers });
    } catch (error) {
      return Response.json(
        { error: `Federated AWS request failed: ${formatError(error)}` },
        { status: 502 },
      );
    }
  },
} satisfies ExportedHandler<Env>;
