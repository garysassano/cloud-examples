import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";

function mockEnv(): Env {
  return {
    SERVICE_ENV: "demo",
    TRACE_UPSTREAM_URL: "https://cloudflare.com/cdn-cgi/trace",
  } as Env;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cloudwatch-otlp-direct", () => {
  it("handles GET /, performs the traced upstream fetch, and extracts colo", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("fl=123\nh=cloudflare.com\ncolo=FRA\n", { status: 200 }));

    const res = await worker.fetch(new Request("https://worker.test/"), mockEnv());
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      ok: boolean;
      requestId: string;
      colo: string | null;
      env: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.colo).toBe("FRA");
    expect(payload.env).toBe("demo");
    expect(payload.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fetchSpy).toHaveBeenCalledWith("https://cloudflare.com/cdn-cgi/trace");
  });

  it("returns 500 on /error to produce an error trace and log event", async () => {
    const res = await worker.fetch(new Request("https://worker.test/error"), mockEnv());
    expect(res.status).toBe(500);
    const payload = (await res.json()) as { error: string; env: string };
    expect(payload.error).toBe("Simulated Worker failure");
    expect(payload.env).toBe("demo");
  });

  it("maps upstream HTTP errors and exceptions to 502", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("down", { status: 503 }));
    const badStatus = await worker.fetch(new Request("https://worker.test/"), mockEnv());
    expect(badStatus.status).toBe(502);

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("network reset"));
    const failed = await worker.fetch(new Request("https://worker.test/"), mockEnv());
    expect(failed.status).toBe(502);
  });

  it("rejects non-GET methods and unknown paths", async () => {
    const post = await worker.fetch(
      new Request("https://worker.test/", { method: "POST" }),
      mockEnv(),
    );
    expect(post.status).toBe(405);

    const missing = await worker.fetch(new Request("https://worker.test/unknown"), mockEnv());
    expect(missing.status).toBe(404);
  });
});
