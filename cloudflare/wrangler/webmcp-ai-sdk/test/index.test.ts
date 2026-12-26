import type { LanguageModelV4 } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { openWebMcpSession } from "../src/cdp";
import worker, { HOTEL_DEMO_URL, runWebMcpAgent } from "../src/index";

type Listener = (event: { data?: string }) => void;

class MockCdpSocket {
  private listeners = new Map<string, Set<Listener>>();
  public closed = false;
  public sent: Array<{
    id: number;
    method: string;
    sessionId?: string;
    params?: Record<string, unknown>;
  }> = [];

  constructor(
    private readonly onCommand: (
      cmd: { id: number; method: string; sessionId?: string; params?: Record<string, unknown> },
      emit: (payload: Record<string, unknown>) => void,
    ) => void,
  ) {}

  accept() {}

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(raw: string) {
    const cmd = JSON.parse(raw) as {
      id: number;
      method: string;
      sessionId?: string;
      params?: Record<string, unknown>;
    };
    this.sent.push(cmd);
    queueMicrotask(() => {
      this.onCommand(cmd, (payload) => this.emit("message", { data: JSON.stringify(payload) }));
    });
  }

  close() {
    this.closed = true;
    this.emit("close", {});
  }

  private emit(type: string, event: { data?: string }) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function createMockBrowser() {
  const closeSession = vi.fn(async () => ({ status: "closed" as const }));
  const socket = new MockCdpSocket((cmd, emit) => {
    if (cmd.method === "Page.enable" || cmd.method === "WebMCP.enable") {
      emit({ id: cmd.id, result: {} });
      return;
    }

    if (cmd.method === "Page.navigate") {
      emit({ id: cmd.id, result: { frameId: "frame-1" } });
      emit({ method: "Page.loadEventFired", params: {} });
      emit({
        method: "WebMCP.toolsAdded",
        params: {
          tools: [
            {
              toolId: "tool-search",
              name: "search_location",
              description: "Find hotels in a location",
              frameId: "frame-1",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
              },
            },
          ],
        },
      });
      return;
    }

    if (cmd.method === "WebMCP.invokeTool") {
      const toolId = cmd.params?.toolId as string;
      const invocationId = `inv-${cmd.id}`;
      emit({ id: cmd.id, result: { invocationId } });

      if (toolId === "tool-search") {
        // Searching navigates to results and dynamically registers filter + results tools.
        emit({
          method: "WebMCP.toolsAdded",
          params: {
            tools: [
              {
                toolId: "tool-results",
                name: "get_hotel_search_results",
                description: "Return matching hotels",
                frameId: "frame-1",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
        emit({
          method: "WebMCP.toolResponded",
          params: {
            invocationId,
            status: "Completed",
            output: { success: true, message: "Navigated to Paris results" },
          },
        });
        return;
      }

      if (toolId === "tool-results") {
        emit({
          method: "WebMCP.toolResponded",
          params: {
            invocationId,
            status: "Completed",
            output: {
              hotels: [{ id: "hotel-paris-1", name: "L'Atelier Marais", rating: 4.8 }],
            },
          },
        });
      }
    }
  });

  const browser = {
    script: vi.fn(
      async () =>
        new Response(JSON.stringify({ success: true, result: null }), {
          status: 200,
          headers: {
            "cf-browser-session-id": "session-1",
            "cf-browser-target-id": "target-1",
          },
        }),
    ),
    connectSession: vi.fn(async () => ({
      sessionId: "session-1",
      webSocket: {
        fetch: vi.fn(async () => ({ webSocket: socket }) as unknown as Response),
      },
    })),
    closeSession,
  } as unknown as BrowserRun;

  return { browser, socket, closeSession };
}

describe("webmcp-ai-sdk", () => {
  it("discovers initial WebMCP tools and updates live tools after invocation", async () => {
    const { browser, socket, closeSession } = createMockBrowser();
    const session = await openWebMcpSession(browser, HOTEL_DEMO_URL, { settleMs: 0 });

    try {
      expect(session.getTools().map((t) => t.name)).toEqual(["search_location"]);

      const searchResult = await session.invokeTool("search_location", { query: "Paris" });
      expect(searchResult).toEqual({ success: true, message: "Navigated to Paris results" });
      expect(session.getTools().map((t) => t.name)).toEqual([
        "search_location",
        "get_hotel_search_results",
      ]);

      const hotels = await session.invokeTool("get_hotel_search_results", {});
      expect(hotels).toEqual({
        hotels: [{ id: "hotel-paris-1", name: "L'Atelier Marais", rating: 4.8 }],
      });
    } finally {
      await session.close();
    }

    expect(socket.closed).toBe(true);
    expect(closeSession).toHaveBeenCalledWith("session-1");
  });

  it("exposes newly registered WebMCP tools on subsequent agent steps", async () => {
    const { browser } = createMockBrowser();
    const session = await openWebMcpSession(browser, HOTEL_DEMO_URL, { settleMs: 0 });

    const seenToolNames: string[][] = [];
    let callIndex = 0;

    const mockUsage = (input: number, output: number) => ({
      inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: output, text: output, reasoning: 0 },
    });

    const mockModel: LanguageModelV4 = {
      specificationVersion: "v4",
      provider: "mock",
      modelId: "mock-model",
      supportedUrls: {},
      doGenerate: async (options) => {
        seenToolNames.push((options.tools ?? []).map((t) => t.name));
        callIndex++;

        if (callIndex === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-1",
                toolName: "search_location",
                input: JSON.stringify({ query: "Paris" }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: mockUsage(10, 5),
            warnings: [],
          };
        }

        if (callIndex === 2) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "call-2",
                toolName: "get_hotel_search_results",
                input: "{}",
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: mockUsage(15, 5),
            warnings: [],
          };
        }

        return {
          content: [
            {
              type: "tool-call",
              toolCallId: "call-3",
              toolName: "report_hotels",
              input: JSON.stringify({
                location: "Paris",
                amenity: "breakfast",
                hotels: [{ id: "hotel-paris-1", name: "L'Atelier Marais", rating: 4.8 }],
              }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: mockUsage(20, 10),
          warnings: [],
        };
      },
      doStream: async () => {
        throw new Error("streaming not used");
      },
    };

    try {
      const result = await runWebMcpAgent(session, mockModel, "Paris", "breakfast");
      expect(result.steps).toBe(3);
      expect(result.toolsCalled).toEqual(["search_location", "get_hotel_search_results"]);
      expect(result.report.hotels).toEqual([
        { id: "hotel-paris-1", name: "L'Atelier Marais", rating: 4.8 },
      ]);
      // Step 1 sees only search_location + report_hotels; step 2 also sees get_hotel_search_results.
      expect(seenToolNames[0]).toEqual(["search_location", "report_hotels"]);
      expect(seenToolNames[1]).toEqual([
        "search_location",
        "get_hotel_search_results",
        "report_hotels",
      ]);
    } finally {
      await session.close();
    }
  });

  it("returns discovered tools on GET /tools and rejects invalid requests", async () => {
    const { browser, closeSession } = createMockBrowser();
    const env = { BROWSER: browser, AI: {} as Ai } as Env;

    const toolsRes = await worker.fetch(new Request("https://example.workers.dev/tools"), env);
    expect(toolsRes.status).toBe(200);
    const body = (await toolsRes.json()) as { url: string; tools: Array<{ name: string }> };
    expect(body.url).toBe(HOTEL_DEMO_URL);
    expect(body.tools.map((t) => t.name)).toEqual(["search_location"]);
    expect(closeSession).toHaveBeenCalledWith("session-1");

    const badParam = await worker.fetch(
      new Request("https://example.workers.dev/?location=<script>"),
      env,
    );
    expect(badParam.status).toBe(400);

    const badBrowser = await worker.fetch(
      new Request("https://example.workers.dev/tools?browser=firefox"),
      env,
    );
    expect(badBrowser.status).toBe(400);

    const postRes = await worker.fetch(
      new Request("https://example.workers.dev/", { method: "POST" }),
      env,
    );
    expect(postRes.status).toBe(405);

    const missingRes = await worker.fetch(new Request("https://example.workers.dev/other"), env);
    expect(missingRes.status).toBe(404);
  });

  it("connects to Kitesurf via native browser.fetch and attaches to a page target", async () => {
    const socket = new MockCdpSocket((cmd, emit) => {
      if (cmd.method === "Target.getTargets") {
        emit({ id: cmd.id, result: { targetInfos: [{ targetId: "page-1", type: "page" }] } });
        return;
      }
      if (cmd.method === "Target.attachToTarget") {
        emit({ id: cmd.id, result: { sessionId: "cdp-sess-1" } });
        return;
      }
      if (cmd.method === "Page.enable" || cmd.method === "WebMCP.enable") {
        emit({ id: cmd.id, result: {} });
        return;
      }
      if (cmd.method === "Page.navigate") {
        emit({ id: cmd.id, result: { frameId: "frame-k" } });
        emit({ method: "Page.loadEventFired", params: {} });
        emit({
          method: "WebMCP.toolsAdded",
          params: {
            tools: [
              {
                name: "search_location",
                description: "Search hotels",
                frameId: "frame-k",
                inputSchema: { type: "object", properties: { query: { type: "string" } } },
              },
            ],
          },
        });
      }
    });

    const fetchMock = vi.fn(
      async () => ({ ok: true, status: 101, webSocket: socket }) as unknown as Response,
    );
    const closeSession = vi.fn();
    const browser = { fetch: fetchMock, closeSession } as unknown as BrowserRun;

    const session = await openWebMcpSession(browser, HOTEL_DEMO_URL, {
      browser: "kitesurf",
      settleMs: 0,
    });
    try {
      expect(session.browser).toBe("kitesurf");
      expect(session.getTools().map((t) => t.name)).toEqual(["search_location"]);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://fake.host/v1/devtools/browser?browser=kitesurf",
        { headers: { Upgrade: "websocket" } },
      );
      expect(socket.sent.find((c) => c.method === "WebMCP.enable")?.sessionId).toBe("cdp-sess-1");
    } finally {
      await session.close();
    }
    expect(socket.closed).toBe(true);
    expect(closeSession).not.toHaveBeenCalled();
  });
});
