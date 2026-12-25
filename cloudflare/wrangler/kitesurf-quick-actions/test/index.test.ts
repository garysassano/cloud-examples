import { describe, expect, it, vi } from "vitest";
import worker, { DEFAULT_URL } from "../src/index.js";

function mockEnv(
  response = new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json", "x-browser-ms-used": "420" },
  }),
) {
  const quickAction = vi.fn().mockResolvedValue(response);
  return { env: { BROWSER: { quickAction } } as unknown as Env, quickAction };
}

describe("kitesurf-quick-actions", () => {
  it("lists available endpoints on GET /", async () => {
    const { env, quickAction } = mockEnv();
    const res = await worker.fetch(new Request("https://worker.test/"), env);
    expect(res.status).toBe(200);
    expect(quickAction).not.toHaveBeenCalled();
    expect(await res.json()).toMatchObject({
      endpoints: ["/json", "/tree", "/markdown", "/screenshot"],
    });
  });

  it("extracts structured JSON on Kitesurf by default and preserves timing headers", async () => {
    const { env, quickAction } = mockEnv();
    const res = await worker.fetch(new Request("https://worker.test/json"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-browser-engine")).toBe("kitesurf");
    expect(res.headers.get("x-browser-ms-used")).toBe("420");
    expect(quickAction).toHaveBeenCalledWith(
      "json",
      expect.objectContaining({
        url: DEFAULT_URL,
        browser: "kitesurf",
        gotoOptions: { waitUntil: "networkidle0" },
        prompt: "Extract the movie details",
      }),
    );
  });

  it("omits browser option when ?browser=chromium is requested", async () => {
    const { env, quickAction } = mockEnv();
    const res = await worker.fetch(
      new Request("https://worker.test/tree?browser=chromium&url=https://example.com/"),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-browser-engine")).toBe("chromium");
    const [action, options] = quickAction.mock.calls[0] ?? [];
    expect(action).toBe("accessibilityTree");
    expect(options).toEqual({
      url: "https://example.com/",
      gotoOptions: { waitUntil: "networkidle0" },
    });
  });

  it("routes /markdown and /screenshot to their quick actions", async () => {
    const { env, quickAction } = mockEnv();
    await worker.fetch(new Request("https://worker.test/markdown"), env);
    await worker.fetch(new Request("https://worker.test/screenshot"), env);
    expect(quickAction.mock.calls.map((call) => call[0])).toEqual(["markdown", "screenshot"]);
  });

  it("rejects disallowed hosts, unknown engines, non-GET methods, and unknown paths", async () => {
    const { env, quickAction } = mockEnv();
    const disallowed = await worker.fetch(
      new Request("https://worker.test/markdown?url=https://evil.test/"),
      env,
    );
    expect(disallowed.status).toBe(400);

    const badEngine = await worker.fetch(
      new Request("https://worker.test/markdown?browser=firefox"),
      env,
    );
    expect(badEngine.status).toBe(400);

    const post = await worker.fetch(
      new Request("https://worker.test/json", { method: "POST" }),
      env,
    );
    expect(post.status).toBe(405);

    const missing = await worker.fetch(new Request("https://worker.test/nope"), env);
    expect(missing.status).toBe(404);

    expect(quickAction).not.toHaveBeenCalled();
  });
});
