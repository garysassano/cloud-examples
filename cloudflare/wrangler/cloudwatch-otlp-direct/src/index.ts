function parseTraceColo(body: string): string | null {
  for (const line of body.split("\n")) {
    if (line.startsWith("colo=")) {
      return line.slice("colo=".length).trim() || null;
    }
  }
  return null;
}

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    const reqUrl = new URL(request.url);
    const requestId = crypto.randomUUID();

    if (reqUrl.pathname === "/error") {
      console.error(
        JSON.stringify({
          event: "simulated_error",
          requestId,
          env: env.SERVICE_ENV,
          path: reqUrl.pathname,
        }),
      );
      return Response.json(
        { error: "Simulated Worker failure", requestId, env: env.SERVICE_ENV },
        { status: 500 },
      );
    }

    if (reqUrl.pathname !== "/") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    console.info(
      JSON.stringify({
        event: "request_started",
        requestId,
        env: env.SERVICE_ENV,
        path: reqUrl.pathname,
      }),
    );

    try {
      // Outbound subrequest creates a child HTTP span inside Cloudflare Workers'
      // automatic trace exported over OTLP to CloudWatch /v1/traces.
      const upstream = await fetch(env.TRACE_UPSTREAM_URL);
      if (!upstream.ok) {
        console.error(
          JSON.stringify({
            event: "upstream_failed",
            requestId,
            status: upstream.status,
          }),
        );
        return Response.json(
          { error: `Upstream failed (HTTP ${upstream.status})`, requestId },
          { status: 502 },
        );
      }

      const colo = parseTraceColo(await upstream.text());
      console.info(
        JSON.stringify({
          event: "request_completed",
          requestId,
          colo,
          env: env.SERVICE_ENV,
        }),
      );

      return Response.json({
        ok: true,
        requestId,
        colo,
        env: env.SERVICE_ENV,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: "upstream_exception", requestId, message }));
      return Response.json({ error: `Upstream request failed: ${message}` }, { status: 502 });
    }
  },
} satisfies ExportedHandler<Env>;
