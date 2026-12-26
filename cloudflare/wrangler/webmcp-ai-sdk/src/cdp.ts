import type { JSONSchema7 } from "ai";

export type WebMcpBrowser = "chrome-lab" | "kitesurf";

export type WebMcpTool = {
  toolId?: string;
  name: string;
  description: string;
  frameId: string;
  inputSchema?: JSONSchema7;
  outputSchema?: JSONSchema7;
};

type CdpMessage = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message: string };
};

type ToolRespondedEvent = {
  invocationId: string;
  status: "Completed" | "Canceled" | "Error";
  output?: unknown;
  errorText?: string;
};

export type WebMcpSession = {
  browser: WebMcpBrowser;
  sessionId: string;
  getTools(): WebMcpTool[];
  invokeTool(name: string, input: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};

export type WebMcpSessionOptions = {
  /** Browser backend to connect to. Defaults to `"chrome-lab"`. */
  browser?: WebMcpBrowser;
  /** Idle timeout in ms for the acquired Chrome Lab session. */
  keepAliveMs?: number;
  /** Maximum time in ms to wait for initial page load + tool registration. */
  loadTimeoutMs?: number;
  /** Quiet window in ms after tools arrive or a tool call finishes. */
  settleMs?: number;
  /** Timeout in ms for individual CDP commands and WebMCP invocations. */
  commandTimeoutMs?: number;
};

const DEFAULT_KEEP_ALIVE_MS = 60_000;
const DEFAULT_LOAD_TIMEOUT_MS = 10_000;
const DEFAULT_SETTLE_MS = 400;
const DEFAULT_COMMAND_TIMEOUT_MS = 25_000;

function normalizeTool(raw: WebMcpTool): WebMcpTool {
  const inputSchema =
    typeof raw.inputSchema === "string"
      ? (JSON.parse(raw.inputSchema) as JSONSchema7)
      : raw.inputSchema;
  const outputSchema =
    typeof raw.outputSchema === "string"
      ? (JSON.parse(raw.outputSchema) as JSONSchema7)
      : raw.outputSchema;
  return { ...raw, inputSchema, outputSchema };
}

/**
 * Opens a Browser Run CDP WebSocket on either Chrome Lab (page-scoped session)
 * or Kitesurf (browser-scoped WebSocket with `Target.attachToTarget`), enables
 * the WebMCP domain, navigates to `url`, and tracks live `document.modelContext`
 * tool registrations and invocations.
 */
export async function openWebMcpSession(
  browser: BrowserRun,
  url: string,
  options: WebMcpSessionOptions = {},
): Promise<WebMcpSession> {
  const engine: WebMcpBrowser = options.browser ?? "chrome-lab";
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
  const loadTimeoutMs = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  let sessionId = "kitesurf";
  let socket: WebSocket | undefined;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      socket?.close();
    } catch {
      // Socket may already be closed.
    }
    if (engine === "chrome-lab" && sessionId !== "kitesurf") {
      try {
        await browser.closeSession(sessionId);
      } catch {
        // Session may already have expired or closed.
      }
    }
  };

  try {
    if (engine === "kitesurf") {
      // Kitesurf connects directly to Browser Run's browser-level CDP endpoint
      // through the native binding — no API token and no separate session acquire.
      const upgrade = await browser.fetch("http://fake.host/v1/devtools/browser?browser=kitesurf", {
        headers: { Upgrade: "websocket" },
      });
      if (!upgrade.webSocket) {
        const detail = await upgrade.text().catch(() => "");
        throw new Error(
          `Failed to open Kitesurf CDP WebSocket (HTTP ${upgrade.status}): ${detail || "no WebSocket returned"}`,
        );
      }
      socket = upgrade.webSocket;
    } else {
      // Acquire a Chrome Lab session with the typed `script()` method so WebMCP
      // is enabled without bundling Playwright or Puppeteer.
      const initResponse = await browser.script("async () => null", {
        lab: true,
        keepAlive: keepAliveMs,
      });

      const acquiredSessionId = initResponse.headers.get("cf-browser-session-id");
      const targetId = initResponse.headers.get("cf-browser-target-id");
      if (!initResponse.ok || !acquiredSessionId || !targetId) {
        const detail = await initResponse.text().catch(() => "");
        throw new Error(
          `Failed to acquire Chrome Lab session (HTTP ${initResponse.status}): ${detail || "missing session headers"}`,
        );
      }
      sessionId = acquiredSessionId;

      const connection = await browser.connectSession(sessionId, { targetId });
      const upgrade = await connection.webSocket.fetch("http://host", {
        headers: { Upgrade: "websocket" },
      });
      if (!upgrade.webSocket) {
        throw new Error("Browser Run did not return a CDP WebSocket");
      }
      socket = upgrade.webSocket;
    }

    socket.accept();

    const tools = new Map<string, WebMcpTool>();
    const pendingCommands = new Map<
      number,
      {
        resolve: (value: Record<string, unknown>) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    const eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
    const pendingInvocations = new Map<
      string,
      {
        resolve: (event: ToolRespondedEvent) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    const earlyResponses = new Map<string, ToolRespondedEvent>();

    let nextId = 0;

    const onEvent = (method: string, handler: (params: Record<string, unknown>) => void) => {
      let set = eventListeners.get(method);
      if (!set) {
        set = new Set();
        eventListeners.set(method, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    };

    const failAllPending = (reason: Error) => {
      for (const entry of pendingCommands.values()) {
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
      pendingCommands.clear();
      for (const entry of pendingInvocations.values()) {
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
      pendingInvocations.clear();
    };

    socket.addEventListener("close", () => {
      failAllPending(new Error("CDP WebSocket closed unexpectedly"));
    });

    socket.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as CdpMessage;

      if (typeof msg.id === "number") {
        const pending = pendingCommands.get(msg.id);
        if (!pending) return;
        pendingCommands.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(msg.error.message));
        } else {
          pending.resolve(msg.result ?? {});
        }
        return;
      }

      if (!msg.method) return;
      const params = msg.params ?? {};

      if (msg.method === "WebMCP.toolsAdded") {
        const added = (params.tools as WebMcpTool[] | undefined) ?? [];
        for (const tool of added) {
          tools.set(tool.name, normalizeTool(tool));
        }
      } else if (msg.method === "WebMCP.toolsRemoved") {
        const removed =
          (params.tools as Array<{ name: string; toolId?: string }> | undefined) ?? [];
        for (const item of removed) {
          const current = tools.get(item.name);
          if (!current) continue;
          if (!item.toolId || !current.toolId || current.toolId === item.toolId) {
            tools.delete(item.name);
          }
        }
      } else if (msg.method === "WebMCP.toolResponded") {
        const response = params as unknown as ToolRespondedEvent;
        const waiter = pendingInvocations.get(response.invocationId);
        if (waiter) {
          pendingInvocations.delete(response.invocationId);
          clearTimeout(waiter.timer);
          waiter.resolve(response);
        } else {
          earlyResponses.set(response.invocationId, response);
        }
      }

      const listeners = eventListeners.get(msg.method);
      if (listeners) {
        for (const listener of listeners) {
          listener(params);
        }
      }
    });

    const sendRaw = (
      method: string,
      params: Record<string, unknown> = {},
      cdpSessionId?: string,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        if (!socket) {
          reject(new Error("CDP socket is not connected"));
          return;
        }
        const id = ++nextId;
        const timer = setTimeout(() => {
          pendingCommands.delete(id);
          reject(new Error(`CDP command "${method}" timed out after ${commandTimeoutMs}ms`));
        }, commandTimeoutMs);

        pendingCommands.set(id, { resolve, reject, timer });
        try {
          const payload: Record<string, unknown> = { id, method, params };
          if (cdpSessionId) payload.sessionId = cdpSessionId;
          socket.send(JSON.stringify(payload));
        } catch (error) {
          clearTimeout(timer);
          pendingCommands.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });

    // Browser-level Kitesurf sockets need an attached page target session.
    let cdpSessionId: string | undefined;
    if (engine === "kitesurf") {
      const { targetInfos } = (await sendRaw("Target.getTargets")) as {
        targetInfos?: Array<{ targetId: string; type: string }>;
      };
      let targetId = targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!targetId) {
        const created = (await sendRaw("Target.createTarget", { url: "about:blank" })) as {
          targetId?: string;
        };
        targetId = created.targetId;
      }
      if (!targetId) {
        throw new Error("Kitesurf returned no page target");
      }
      const attached = (await sendRaw("Target.attachToTarget", {
        targetId,
        flatten: true,
      })) as { sessionId?: string };
      if (!attached.sessionId) {
        throw new Error("Target.attachToTarget did not return a sessionId");
      }
      cdpSessionId = attached.sessionId;
      sessionId = cdpSessionId;
    }

    const send = (method: string, params: Record<string, unknown> = {}) =>
      sendRaw(method, params, cdpSessionId);

    await send("Page.enable");
    await send("WebMCP.enable");

    const loaded = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve();
      }, loadTimeoutMs);
      const unsubscribe = onEvent("Page.loadEventFired", () => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      });
    });

    await send("Page.navigate", { url });
    await loaded;

    // Wait for the page's initial WebMCP tool registrations to settle.
    await new Promise<void>((resolve) => {
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const maxTimer = setTimeout(() => {
        if (quietTimer) clearTimeout(quietTimer);
        unsubscribe();
        resolve();
      }, loadTimeoutMs);

      const bump = () => {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          clearTimeout(maxTimer);
          unsubscribe();
          resolve();
        }, settleMs);
      };

      const unsubscribe = onEvent("WebMCP.toolsAdded", bump);
      if (tools.size > 0 || settleMs === 0) {
        bump();
      }
    });

    const invokeTool = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
      const registered = tools.get(name);
      if (!registered) {
        throw new Error(`WebMCP tool "${name}" is not currently registered on the page`);
      }

      const invokeParams: Record<string, unknown> = {
        frameId: registered.frameId,
        input,
        ...(registered.toolId ? { toolId: registered.toolId } : { toolName: registered.name }),
      };

      const { invocationId } = (await send("WebMCP.invokeTool", invokeParams)) as {
        invocationId?: string;
      };
      if (!invocationId) {
        throw new Error(`WebMCP.invokeTool("${name}") did not return an invocationId`);
      }

      const early = earlyResponses.get(invocationId);
      let responded: ToolRespondedEvent;
      if (early) {
        earlyResponses.delete(invocationId);
        responded = early;
      } else {
        responded = await new Promise<ToolRespondedEvent>((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingInvocations.delete(invocationId);
            reject(new Error(`WebMCP tool "${name}" timed out after ${commandTimeoutMs}ms`));
          }, commandTimeoutMs);
          pendingInvocations.set(invocationId, { resolve, reject, timer });
        });
      }

      if (responded.status !== "Completed") {
        throw new Error(
          `WebMCP tool "${name}" failed (${responded.status}): ${responded.errorText ?? "unknown error"}`,
        );
      }

      // Let any SPA navigation or dynamic tool registration triggered by this
      // call land before the next agent step reads `getTools()`.
      if (settleMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      }

      return responded.output;
    };

    return {
      browser: engine,
      sessionId,
      getTools: () => [...tools.values()],
      invokeTool,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
