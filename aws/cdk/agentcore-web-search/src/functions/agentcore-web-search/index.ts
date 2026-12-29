import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BedrockAgentCoreClient,
  InvokeWebSearchCommand,
  type WebSearchFilters,
} from "@aws-sdk/client-bedrock-agentcore";
import {
  BedrockRuntimeClient,
  type ContentBlock,
  ConverseCommand,
  type Message,
  type ToolConfiguration,
} from "@aws-sdk/client-bedrock-runtime";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { z } from "zod";

//==============================================================================
// LAMBDA INITIALIZATION (COLD START)
//==============================================================================

const { MODEL_ID, WEB_SEARCH_ID } = z
  .object({
    MODEL_ID: z.string().min(1),
    WEB_SEARCH_ID: z.string().min(1),
  })
  .parse(process.env);

const bedrockClient = new BedrockRuntimeClient();
const agentCoreClient = new BedrockAgentCoreClient();

// Amazon Ergo-1.0 always reasons before answering and draws reasoning tokens from maxTokens;
// AWS recommends keeping maxTokens at least 8,192.
const MAX_OUTPUT_TOKENS = 8192;
const MAX_TOOL_ROUNDS = 4;
const MAX_SEARCHES_PER_REQUEST = 6;
const DEFAULT_MAX_RESULTS = 5;
const MAX_QUERY_LENGTH = 200;

const domainSchema = z.string().trim().min(1).max(253);

// Strict, so unexpected fields are rejected instead of silently ignored.
const requestSchema = z
  .strictObject({
    question: z.string().trim().min(1).max(4000),
    includeDomains: z.array(domainSchema).min(1).max(100).optional(),
    excludeDomains: z.array(domainSchema).min(1).max(100).optional(),
    publishedAfter: z.iso.datetime().optional(),
    publishedBefore: z.iso.datetime().optional(),
    maxResults: z.int().min(1).max(25).optional(),
    country: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, "Must be a 2-letter ISO 3166-1 alpha-2 country code")
      .transform((value) => value.toUpperCase())
      .optional(),
  })
  .refine(
    (data) =>
      !data.publishedAfter ||
      !data.publishedBefore ||
      new Date(data.publishedAfter) <= new Date(data.publishedBefore),
    { message: "publishedAfter must be on or before publishedBefore" },
  );

type AskRequest = z.infer<typeof requestSchema>;

const toolInputSchema = z.object({
  query: z.string().trim().min(1),
  maxResults: z.int().min(1).max(25).optional(),
  publishedAfter: z.iso.datetime().optional(),
  publishedBefore: z.iso.datetime().optional(),
});

const TOOL_CONFIG: ToolConfiguration = {
  tools: [
    {
      toolSpec: {
        name: "web_search",
        description:
          "Search the live web using Amazon Bedrock AgentCore Web Search and return ranked page extracts with titles, URLs, and publication dates. Use this whenever a question asks about recent events, current facts, releases, prices, or anything that should be verified against live sources.",
        inputSchema: {
          json: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "Concise web search query (up to 200 characters).",
              },
              maxResults: {
                type: "integer",
                description: "Maximum number of results to return (1 to 25).",
              },
              publishedAfter: {
                type: "string",
                description:
                  "Optional RFC 3339 UTC lower bound for publication time, e.g. 2026-11-01T00:00:00Z.",
              },
              publishedBefore: {
                type: "string",
                description:
                  "Optional RFC 3339 UTC upper bound for publication time, e.g. 2026-12-31T23:59:59Z.",
              },
            },
            required: ["query"],
          },
        },
      },
    },
  ],
};

interface SourceCitation {
  title?: string;
  url: string;
  publishedAt?: string;
}

interface SearchRecord {
  query: string;
  maxResults: number;
  resultCount: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  publishedAfter?: string;
  publishedBefore?: string;
  country?: string;
}

//==============================================================================
// LAMBDA HANDLER
//==============================================================================

export const handler = awslambda.streamifyResponse<APIGatewayProxyEvent>(
  async (event, responseStream) => {
    const parsed = requestSchema.safeParse(parseJson(event.body));
    if (!parsed.success) {
      return respond(responseStream, 400, { message: z.prettifyError(parsed.error) });
    }

    try {
      const result = await runWebSearchAgent(parsed.data);
      return respond(responseStream, 200, result);
    } catch (error) {
      console.error("Agent execution failed", { error });
      const name = error instanceof Error ? error.name : undefined;
      if (name === "ValidationException") {
        return respond(responseStream, 400, {
          message: error instanceof Error ? error.message : "Invalid search request",
        });
      }
      if (name === "ThrottlingException") {
        return respond(responseStream, 429, { message: "Request throttled by Amazon Bedrock" });
      }
      return respond(responseStream, 502, { message: "The agent request failed" });
    }
  },
);

async function runWebSearchAgent(request: AskRequest) {
  const today = new Date().toISOString().slice(0, 10);
  const systemPrompt = [
    `You are a concise research assistant. Today's UTC date is ${today}.`,
    "Use the web_search tool whenever the question involves current facts, recent announcements, releases, or verifiable claims.",
    "Ground your answer strictly in the returned search extracts and cite each source inline with its markdown link ([Title](URL)).",
    "If the search results do not contain enough information, say so clearly instead of guessing.",
  ].join(" ");

  const messages: Message[] = [{ role: "user", content: [{ text: request.question }] }];
  const searches: SearchRecord[] = [];
  const sourcesByUrl = new Map<string, SourceCitation>();
  let reservedSearches = 0;
  const usage = {
    rounds: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
  };

  let finalAnswer = "";

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await bedrockClient.send(
      new ConverseCommand({
        modelId: MODEL_ID,
        system: [{ text: systemPrompt }],
        messages,
        toolConfig: TOOL_CONFIG,
        inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS },
      }),
    );

    usage.rounds += 1;
    usage.inputTokens += response.usage?.inputTokens ?? 0;
    usage.outputTokens += response.usage?.outputTokens ?? 0;
    usage.cacheReadInputTokens += response.usage?.cacheReadInputTokens ?? 0;
    usage.cacheWriteInputTokens += response.usage?.cacheWriteInputTokens ?? 0;

    const assistantMessage = response.output?.message;
    if (!assistantMessage) {
      throw new Error("Converse returned no assistant message");
    }
    messages.push(assistantMessage);

    const toolUses = (assistantMessage.content ?? []).flatMap((block) =>
      block.toolUse ? [block.toolUse] : [],
    );

    if (response.stopReason !== "tool_use" || toolUses.length === 0) {
      finalAnswer = extractText(assistantMessage.content);
      break;
    }

    const toolResultBlocks: ContentBlock[] = await Promise.all(
      toolUses.map(async (toolUse) => {
        const toolUseId = toolUse.toolUseId ?? "";
        if (toolUse.name !== "web_search") {
          return {
            toolResult: {
              toolUseId,
              status: "error",
              content: [{ text: `Unknown tool: ${toolUse.name ?? "(unnamed)"}` }],
            },
          };
        }

        const toolInput = toolInputSchema.safeParse(toolUse.input);
        if (!toolInput.success) {
          return {
            toolResult: {
              toolUseId,
              status: "error",
              content: [{ text: z.prettifyError(toolInput.error) }],
            },
          };
        }

        if (reservedSearches >= MAX_SEARCHES_PER_REQUEST) {
          return {
            toolResult: {
              toolUseId,
              status: "error",
              content: [
                {
                  text: "Search budget reached for this request. Answer using the results already gathered.",
                },
              ],
            },
          };
        }
        reservedSearches += 1;

        const { record, items } = await executeWebSearch(toolInput.data, request);
        searches.push(record);
        for (const item of items) {
          if (item.url && !sourcesByUrl.has(item.url)) {
            sourcesByUrl.set(item.url, {
              ...(item.title ? { title: item.title } : {}),
              url: item.url,
              ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
            });
          }
        }

        return {
          toolResult: {
            toolUseId,
            content: [{ json: { results: items } }],
          },
        };
      }),
    );

    messages.push({ role: "user", content: toolResultBlocks });
  }

  // If the model spent every round searching, ask once more for a final answer while keeping
  // toolConfig attached (Converse requires toolConfig whenever history has toolUse/toolResult).
  if (!finalAnswer) {
    messages.push({
      role: "user",
      content: [
        {
          text: "Do not call web_search again. Provide your final grounded answer now with inline markdown citations using the search results already gathered.",
        },
      ],
    });
    const response = await bedrockClient.send(
      new ConverseCommand({
        modelId: MODEL_ID,
        system: [{ text: systemPrompt }],
        messages,
        toolConfig: TOOL_CONFIG,
        inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS },
      }),
    );
    usage.rounds += 1;
    usage.inputTokens += response.usage?.inputTokens ?? 0;
    usage.outputTokens += response.usage?.outputTokens ?? 0;
    usage.cacheReadInputTokens += response.usage?.cacheReadInputTokens ?? 0;
    usage.cacheWriteInputTokens += response.usage?.cacheWriteInputTokens ?? 0;
    finalAnswer = extractText(response.output?.message?.content);
  }

  return {
    model: MODEL_ID,
    answer: finalAnswer,
    sources: [...sourcesByUrl.values()],
    searches,
    usage,
  };
}

async function executeWebSearch(toolInput: z.infer<typeof toolInputSchema>, caller: AskRequest) {
  const searchQuery = toolInput.query.slice(0, MAX_QUERY_LENGTH);
  const maxResults = Math.min(
    toolInput.maxResults ?? caller.maxResults ?? DEFAULT_MAX_RESULTS,
    caller.maxResults ?? 25,
  );

  // Caller-supplied date bounds act as guardrails that the model can only tighten, never loosen.
  const publishedAfter = maxDate(caller.publishedAfter, toolInput.publishedAfter);
  const publishedBefore = minDate(caller.publishedBefore, toolInput.publishedBefore);

  const filters: WebSearchFilters = {};
  if (caller.includeDomains || caller.excludeDomains) {
    filters.domainFilter = {
      ...(caller.includeDomains ? { include: caller.includeDomains } : {}),
      ...(caller.excludeDomains ? { exclude: caller.excludeDomains } : {}),
    };
  }
  if (publishedAfter || publishedBefore) {
    // Only apply date bounds if the intersection is valid; otherwise keep the caller's window.
    const validIntersection =
      !publishedAfter || !publishedBefore || publishedAfter <= publishedBefore;
    const effectiveAfter = validIntersection
      ? publishedAfter
      : caller.publishedAfter
        ? new Date(caller.publishedAfter)
        : undefined;
    const effectiveBefore = validIntersection
      ? publishedBefore
      : caller.publishedBefore
        ? new Date(caller.publishedBefore)
        : undefined;
    if (effectiveAfter || effectiveBefore) {
      filters.publishedDateFilter = {
        ...(effectiveAfter ? { publishedAfter: effectiveAfter } : {}),
        ...(effectiveBefore ? { publishedBefore: effectiveBefore } : {}),
      };
    }
  }

  const response = await agentCoreClient.send(
    new InvokeWebSearchCommand({
      webSearchId: WEB_SEARCH_ID,
      searchQuery,
      maxResults,
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
      ...(caller.country ? { userLocation: { country: caller.country } } : {}),
    }),
  );

  const items = (response.results ?? []).map((item) => ({
    ...(item.title ? { title: item.title } : {}),
    ...(item.url ? { url: item.url } : {}),
    text: item.text ?? "",
    ...(item.publishedAt ? { publishedAt: item.publishedAt.toISOString() } : {}),
  }));

  const record: SearchRecord = {
    query: searchQuery,
    maxResults,
    resultCount: items.length,
    ...(caller.includeDomains ? { includeDomains: caller.includeDomains } : {}),
    ...(caller.excludeDomains ? { excludeDomains: caller.excludeDomains } : {}),
    ...(filters.publishedDateFilter?.publishedAfter
      ? { publishedAfter: filters.publishedDateFilter.publishedAfter.toISOString() }
      : {}),
    ...(filters.publishedDateFilter?.publishedBefore
      ? { publishedBefore: filters.publishedDateFilter.publishedBefore.toISOString() }
      : {}),
    ...(caller.country ? { country: caller.country } : {}),
  };

  return { record, items };
}

function extractText(content: ContentBlock[] | undefined): string {
  return (content ?? [])
    .flatMap((block) => (block.text ? [block.text] : []))
    .join("")
    .trim();
}

function maxDate(a: string | undefined, b: string | undefined): Date | undefined {
  if (!a && !b) return undefined;
  if (!a) return new Date(b as string);
  if (!b) return new Date(a);
  const da = new Date(a);
  const db = new Date(b);
  return da >= db ? da : db;
}

function minDate(a: string | undefined, b: string | undefined): Date | undefined {
  if (!a && !b) return undefined;
  if (!a) return new Date(b as string);
  if (!b) return new Date(a);
  const da = new Date(a);
  const db = new Date(b);
  return da <= db ? da : db;
}

function parseJson(body: string | null): unknown {
  try {
    return JSON.parse(body ?? "");
  } catch {
    return undefined;
  }
}

async function respond(
  responseStream: awslambda.HttpResponseStream,
  statusCode: number,
  body: Record<string, unknown>,
) {
  const stream = awslambda.HttpResponseStream.from(responseStream, {
    statusCode,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
  await pipeline(Readable.from([JSON.stringify(body)]), stream);
}
