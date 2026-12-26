import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";

function mockEnv(awsFetch = vi.fn()) {
  const env = {
    AWS: { fetch: awsFetch },
    AWS_REGION: "eu-central-1",
    S3_BUCKET: "private-demo-bucket",
    S3_KEY: "hello.json",
  } as unknown as Env;
  return { env, awsFetch };
}

describe("federated-credentials-aws", () => {
  it("reads the default private S3 object through the federated AWS binding", async () => {
    const awsFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "hello from private S3" }), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"abc123"' },
      }),
    );
    const { env } = mockEnv(awsFetch);

    const res = await worker.fetch(new Request("https://worker.test/"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("etag")).toBe('"abc123"');
    expect(res.headers.get("x-s3-bucket")).toBe("private-demo-bucket");
    expect(res.headers.get("x-s3-key")).toBe("hello.json");
    expect(await res.json()).toEqual({ message: "hello from private S3" });
    expect(awsFetch).toHaveBeenCalledWith(
      "https://private-demo-bucket.s3.eu-central-1.amazonaws.com/hello.json",
    );
  });

  it("supports an explicit nested ?key= and encodes segments", async () => {
    const awsFetch = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const { env } = mockEnv(awsFetch);

    const res = await worker.fetch(
      new Request("https://worker.test/?key=dir/report-2026.txt"),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-s3-key")).toBe("dir/report-2026.txt");
    expect(awsFetch).toHaveBeenCalledWith(
      "https://private-demo-bucket.s3.eu-central-1.amazonaws.com/dir/report-2026.txt",
    );
  });

  it("maps S3 403/404 and federation fetch failures cleanly", async () => {
    const { env: env404 } = mockEnv(vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    const missing = await worker.fetch(
      new Request("https://worker.test/?key=missing.json"),
      env404,
    );
    expect(missing.status).toBe(404);

    const { env: envErr } = mockEnv(
      vi
        .fn()
        .mockRejectedValue(new Error("OIDC exchange failed", { cause: new Error("AccessDenied") })),
    );
    const failed = await worker.fetch(new Request("https://worker.test/"), envErr);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({
      error: "Federated AWS request failed: OIDC exchange failed: AccessDenied",
    });
  });

  it("rejects invalid keys, non-GET methods, and unknown paths", async () => {
    const { env, awsFetch } = mockEnv();

    expect(
      (await worker.fetch(new Request("https://worker.test/?key=../secret"), env)).status,
    ).toBe(400);
    expect((await worker.fetch(new Request("https://worker.test/?key=/leading"), env)).status).toBe(
      400,
    );
    expect(
      (await worker.fetch(new Request("https://worker.test/", { method: "POST" }), env)).status,
    ).toBe(405);
    expect((await worker.fetch(new Request("https://worker.test/nope"), env)).status).toBe(404);
    expect(awsFetch).not.toHaveBeenCalled();
  });
});
