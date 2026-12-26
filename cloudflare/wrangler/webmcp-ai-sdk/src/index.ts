import { createAI } from "agents/models/ai-sdk";
import {
  type JSONSchema7,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
  generateText,
  jsonSchema,
  tool,
} from "ai";
import { z } from "zod";
import { type WebMcpBrowser, type WebMcpSession, type WebMcpTool, openWebMcpSession } from "./cdp";

// Google Chrome Labs' official WebMCP demo (L'Atelier Hotel Chain).
export const HOTEL_DEMO_URL = "https://googlechromelabs.github.io/webmcp-tools/demos/hotel-chain/";

// Gemma 4 26B A4B runs on the Workers Free plan with a 256k context window and
// strong structured tool calling.
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const MAX_STEPS = 10;

const HotelResult = z.object({
  location: z.string(),
  amenity: z.string(),
  hotels: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      rating: z.number().optional(),
      pricePerNight: z.number().optional(),
      summary: z.string().optional(),
    }),
  ),
});

export type HotelReport = z.infer<typeof HotelResult>;

const SAFE_QUERY = /^[A-Za-z0-9 ,.-]{1,60}$/;

function normalizeInputSchema(schema?: JSONSchema7): JSONSchema7 {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  return {
    type: "object",
    properties: {},
    ...schema,
  };
}

/**
 * Converts the page's currently registered WebMCP tools into Vercel AI SDK
 * tools backed by CDP `WebMCP.invokeTool`, plus the terminal `report_hotels`
 * tool that ends the loop.
 */
export function buildTurnTools(
  webMcpTools: WebMcpTool[],
  invoke: (name: string, input: Record<string, unknown>) => Promise<unknown>,
  onToolCalled?: (name: string) => void,
): ToolSet {
  const tools: ToolSet = {};

  for (const pageTool of webMcpTools) {
    tools[pageTool.name] = tool({
      description: pageTool.description,
      inputSchema: jsonSchema<Record<string, unknown>>(normalizeInputSchema(pageTool.inputSchema)),
      execute: async (input) => {
        onToolCalled?.(pageTool.name);
        return invoke(pageTool.name, input);
      },
    });
  }

  // No execute function: the agent loop ends once the model calls it.
  tools.report_hotels = tool({
    description: "Report the matching hotels once you have retrieved the filtered results.",
    inputSchema: HotelResult,
  });

  return tools;
}

export type AgentRunResult = {
  report: HotelReport;
  steps: number;
  toolsCalled: string[];
};

export async function runWebMcpAgent(
  session: WebMcpSession,
  model: LanguageModel,
  location: string,
  amenity: string,
): Promise<AgentRunResult> {
  const toolsCalled: string[] = [];
  const messages: ModelMessage[] = [
    {
      role: "user",
      content:
        `You are on the L'Atelier Hotel Chain site. Find hotels in ${location} that offer ${amenity}. ` +
        "Use the page's WebMCP tools step by step (new tools appear after you search), then call report_hotels with the matching hotels.",
    },
  ];

  for (let step = 1; step <= MAX_STEPS; step++) {
    const availableTools = session.getTools();
    const tools = buildTurnTools(
      availableTools,
      (name, input) => session.invokeTool(name, input),
      (name) => toolsCalled.push(name),
    );

    const result = await generateText({
      model,
      system:
        "You drive a WebMCP-enabled website exclusively through its registered WebMCP tools. " +
        "After a search or navigation, new page tools become available (for example, to filter or list results) — prefer those over repeating a search. " +
        `Currently registered page tools: ${availableTools.map((t) => t.name).join(", ")}. ` +
        "Do not invent hotel details; once you have the filtered list, call report_hotels.",
      messages,
      tools,
      toolChoice: "required",
    });

    const reportCall = result.toolCalls.find((call) => call.toolName === "report_hotels");
    if (reportCall) {
      const report = HotelResult.parse(reportCall.input);
      return { report, steps: step, toolsCalled };
    }

    messages.push(...result.response.messages);
  }

  throw new Error(
    `No hotel report after ${MAX_STEPS} steps (called: ${toolsCalled.join(", ") || "none"})`,
  );
}

function parseQueryParam(url: URL, name: string, fallback: string): string | Response {
  const value = url.searchParams.get(name)?.trim();
  if (!value) return fallback;
  if (!SAFE_QUERY.test(value)) {
    return Response.json(
      {
        error: `Invalid "${name}" parameter (letters, numbers, spaces, punctuation, max 60 chars)`,
      },
      { status: 400 },
    );
  }
  return value;
}

function parseBrowserParam(url: URL): WebMcpBrowser | Response {
  const raw = url.searchParams.get("browser");
  if (!raw || raw === "chrome-lab") return "chrome-lab";
  if (raw === "kitesurf") return "kitesurf";
  return Response.json(
    { error: 'Invalid "browser" parameter; expected "chrome-lab" or "kitesurf"' },
    { status: 400 },
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/tools") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    const browserEngine = parseBrowserParam(url);
    if (browserEngine instanceof Response) return browserEngine;

    let location = "Paris";
    let amenity = "breakfast";
    if (url.pathname === "/") {
      const parsedLocation = parseQueryParam(url, "location", location);
      if (parsedLocation instanceof Response) return parsedLocation;
      const parsedAmenity = parseQueryParam(url, "amenity", amenity);
      if (parsedAmenity instanceof Response) return parsedAmenity;
      location = parsedLocation;
      amenity = parsedAmenity;
    }

    let session: WebMcpSession | undefined;
    try {
      session = await openWebMcpSession(env.BROWSER, HOTEL_DEMO_URL, { browser: browserEngine });

      if (url.pathname === "/tools") {
        const discovered = session
          .getTools()
          .map(({ name, description, inputSchema, outputSchema }) => ({
            name,
            description,
            inputSchema,
            outputSchema,
          }));
        return Response.json(
          { url: HOTEL_DEMO_URL, browser: browserEngine, tools: discovered },
          { headers: { "X-Browser-Engine": browserEngine } },
        );
      }

      const model = createAI({ binding: env.AI })(MODEL);
      const { report, steps, toolsCalled } = await runWebMcpAgent(
        session,
        model,
        location,
        amenity,
      );

      return Response.json(report, {
        headers: {
          "X-Browser-Engine": browserEngine,
          "X-WebMCP-Steps": String(steps),
          "X-WebMCP-Tools-Called": toolsCalled.join(","),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return Response.json({ error: message }, { status: 502 });
    } finally {
      await session?.close();
    }
  },
} satisfies ExportedHandler<Env>;
