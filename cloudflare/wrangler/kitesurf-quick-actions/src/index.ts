// Furiosa movie page on Debbie O'Brien's Playwright movies demo — the same site
// used by wrangler/playwright-ai-sdk and wrangler/playwright-anthropic-sdk.
export const DEFAULT_URL =
  "https://debs-obrien.github.io/playwright-movies-app/movie?id=786892&page=1";

// Restrict `?url=` to known demo hosts so the Worker isn't an open proxy.
const ALLOWED_HOSTS = ["debs-obrien.github.io", "example.com"];

const MOVIE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    year: { type: "number" },
    rating: { type: "number" },
    genres: { type: "array", items: { type: "string" } },
    duration: { type: "number", description: "Duration in minutes" },
  },
  required: ["title", "year", "rating", "genres", "duration"],
} as const;

type Engine = "kitesurf" | "chromium";

function parseTargetUrl(raw: string | null): string | null {
  const candidate = raw ?? DEFAULT_URL;
  const parsed = URL.parse(candidate);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  const host = parsed.hostname;
  const allowed = ALLOWED_HOSTS.some((name) => host === name || host.endsWith(`.${name}`));
  return allowed ? parsed.href : null;
}

function parseEngine(raw: string | null): Engine | null {
  if (raw === null || raw === "kitesurf") return "kitesurf";
  if (raw === "chromium") return "chromium";
  return null;
}

function withEngineHeader(upstream: Response, engine: Engine): Response {
  const headers = new Headers(upstream.headers);
  headers.set("X-Browser-Engine", engine);
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    const reqUrl = new URL(request.url);
    if (reqUrl.pathname === "/") {
      return Response.json({
        endpoints: ["/json", "/tree", "/markdown", "/screenshot"],
        query: {
          url: `Optional, default ${DEFAULT_URL} (allowed hosts: ${ALLOWED_HOSTS.join(", ")})`,
          browser: "kitesurf (default) or chromium",
        },
      });
    }

    const url = parseTargetUrl(reqUrl.searchParams.get("url"));
    if (!url) {
      return Response.json(
        { error: `Invalid or disallowed url; allowed hosts: ${ALLOWED_HOSTS.join(", ")}` },
        { status: 400 },
      );
    }

    const engine = parseEngine(reqUrl.searchParams.get("browser"));
    if (!engine) {
      return Response.json(
        { error: 'Invalid browser parameter; expected "kitesurf" or "chromium"' },
        { status: 400 },
      );
    }

    // Leave `browser` unset for Chromium (the Browser Run default); pass
    // `browser: "kitesurf"` to run on Cloudflare's stateless Workers-native engine.
    const common = {
      url,
      gotoOptions: { waitUntil: "networkidle0" as const },
      ...(engine === "kitesurf" && { browser: "kitesurf" as const }),
    };

    switch (reqUrl.pathname) {
      case "/json":
        return withEngineHeader(
          await env.BROWSER.quickAction("json", {
            ...common,
            prompt: "Extract the movie details",
            response_format: { type: "json_schema", json_schema: MOVIE_SCHEMA },
          }),
          engine,
        );
      case "/tree":
        return withEngineHeader(await env.BROWSER.quickAction("accessibilityTree", common), engine);
      case "/markdown":
        return withEngineHeader(await env.BROWSER.quickAction("markdown", common), engine);
      case "/screenshot":
        return withEngineHeader(await env.BROWSER.quickAction("screenshot", common), engine);
      default:
        return Response.json({ error: "Not found" }, { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;
