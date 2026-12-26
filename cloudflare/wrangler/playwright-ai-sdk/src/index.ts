import { type Browser, type Page, launch } from "@cloudflare/playwright";
import { createAI } from "agents/models/ai-sdk";
import { experimental_decide as decide, generateText, tool } from "ai";
import { z } from "zod";
import { type ControlEntry, readControls, readPageText } from "./browserTools";

// Debbie O'Brien's Playwright movies demo.
const MOVIES_APP_URL = "https://debs-obrien.github.io/playwright-movies-app/";

// The browser may open pages only on these hosts.
const ALLOWED_HOSTS = ["debs-obrien.github.io"];

const DECISION_MODEL = "@cf/cloudflare/clef-flash";
const TEXT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const MAX_STEPS = 12;
const MAX_CLEF_CHOICES = 40;
const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

const MovieInfo = z.object({
  title: z.string(),
  year: z.number(),
  rating: z.number(),
  genres: z.array(z.string()),
  duration: z.number().describe("Duration in minutes"),
});

const GOAL =
  'Search for the movie "Furiosa", open the matching movie page, and extract its details.';

function isAllowed(url: string): boolean {
  const parsed = URL.parse(url);
  const host = parsed?.hostname ?? "";
  const listed = ALLOWED_HOSTS.some((name) => host === name || host.endsWith(`.${name}`));
  return (parsed?.protocol === "http:" || parsed?.protocol === "https:") && listed;
}

function selectChoices(controls: ControlEntry[]): ControlEntry[] {
  if (controls.length <= MAX_CLEF_CHOICES) return controls;
  const priority = controls.filter(
    (c) => INPUT_ROLES.has(c.role) || c.role === "search" || c.role === "button",
  );
  const others = controls.filter(
    (c) => !INPUT_ROLES.has(c.role) && c.role !== "search" && c.role !== "button",
  );
  return [...priority, ...others].slice(0, MAX_CLEF_CHOICES);
}

async function waitQuiet(page: Page) {
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
}

export default {
  async fetch(request, env): Promise<Response> {
    if (new URL(request.url).pathname !== "/") return new Response("Not found", { status: 404 });

    const ai = createAI({ binding: env.AI });
    const decisionModel = ai.decision(DECISION_MODEL);
    // Clef handles step planning; Gemma only supplies search text and extracts
    // the final JSON, so disable thinking tokens to keep those two calls fast.
    const textModel = ai(TEXT_MODEL, {
      reasoningEffort: null,
      chatTemplateKwargs: { enable_thinking: false },
    });

    let browser: Browser | undefined;
    const trace: string[] = [];
    try {
      browser = await launch(env.BROWSER);
      const page = await browser.newPage();

      await page.route("**/*", (route) => {
        const req = route.request();
        const offHost =
          req.isNavigationRequest() && !req.frame().parentFrame() && !isAllowed(req.url());
        return offHost ? route.abort("blockedbyclient") : route.continue();
      });

      await page.goto(MOVIES_APP_URL, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await waitQuiet(page);

      let reachedMoviePage = false;

      for (let step = 1; step <= MAX_STEPS; step++) {
        const { controls } = await readControls(page);
        const candidates = selectChoices(controls);
        if (candidates.length === 0) {
          throw new Error(`No interactive controls found on ${page.url()}`);
        }

        const elementCriteria = Object.fromEntries(
          candidates.map((c) => [String(c.id), `${c.role}${c.label ? ` "${c.label}"` : ""}`]),
        );

        const state = [
          `Goal: ${GOAL}`,
          `Current URL: ${page.url()}`,
          trace.length > 0
            ? `Steps taken so far:\n${trace.map((t) => `- ${t}`).join("\n")}`
            : "Steps taken so far: none",
          `Interactive elements:\n${candidates.map((c) => `[${c.id}] ${c.role}${c.label ? ` "${c.label}"` : ""}`).join("\n")}`,
        ].join("\n\n");

        const { answers } = await decide({
          model: decisionModel,
          state,
          questions: {
            action: {
              type: "choice",
              instructions:
                "Choose the next browser action. Pick 'done' ONLY when the Current URL is the Furiosa movie detail page (e.g. /movie?id=...). Pick 'type' to type a search query into the search bar. Pick 'click' to click a button or movie link.",
              criteria: {
                click: "Click a link or button (such as a Furiosa movie card)",
                type: "Type the search query into the search bar and submit with Enter",
                done: "Current URL is already the Furiosa movie detail page; ready to extract movie details",
              },
            },
            element: {
              type: "choice",
              instructions:
                "Which numbered interactive element best advances the goal right now? (Ignored when action is 'done'.)",
              criteria: elementCriteria,
            },
          },
        });

        const action = answers.action.choice;
        const chosenId = Number(answers.element.choice);
        const chosen = candidates.find((c) => c.id === chosenId);

        if (action === "done") {
          trace.push(`step ${step}: done (${page.url()})`);
          reachedMoviePage = true;
          break;
        }

        if (!chosen) {
          throw new Error(`Decision model picked unknown element "${answers.element.choice}"`);
        }

        if (action === "type") {
          let target = page.getByRef(chosen.ref);
          if (!INPUT_ROLES.has(chosen.role)) {
            await target.click({ timeout: 5_000 });
            target = page.locator("input:visible, textarea:visible").first();
          }

          const typed = await generateText({
            model: textModel,
            prompt: `Goal: ${GOAL}\nCall type_text with ONLY the search value from the Goal (never the input placeholder or label).`,
            tools: {
              type_text: tool({
                description: "Provide the search query or value to type into the input.",
                inputSchema: z.object({ text: z.string().min(1) }),
              }),
            },
            toolChoice: "required",
          });
          const typeCall = typed.toolCalls.find((call) => call.toolName === "type_text");
          const queryText = z
            .object({ text: z.string().min(1) })
            .parse(typeCall?.input)
            .text.trim();
          await target.fill(queryText, { timeout: 5_000 });
          await target.press("Enter", { timeout: 5_000 });
          await waitQuiet(page);
          trace.push(`step ${step}: type "${queryText}" into [${chosen.id}] ${chosen.role}`);
        } else {
          await page.getByRef(chosen.ref).click({ timeout: 5_000 });
          await waitQuiet(page);
          trace.push(`step ${step}: click [${chosen.id}] ${chosen.role} "${chosen.label}"`);
        }
      }

      if (!reachedMoviePage) {
        throw new Error(`Did not reach movie page after ${MAX_STEPS} steps: ${trace.join(" | ")}`);
      }

      // Wait for the SPA movie detail view to finish rendering before reading text.
      await page
        .locator("main h1")
        .first()
        .waitFor({ timeout: 5_000 })
        .catch(() => {});
      const pageText = await readPageText(page);
      const extraction = await generateText({
        model: textModel,
        prompt: `Extract the movie details from this page text and call report_movie.\n\n${pageText}`,
        tools: {
          report_movie: tool({
            description: "Report the movie's details.",
            inputSchema: MovieInfo,
          }),
        },
        toolChoice: "required",
      });

      const report = extraction.toolCalls.find((call) => call.toolName === "report_movie");
      if (!report) throw new Error("Extraction model did not call report_movie");

      return Response.json(report.input, {
        headers: {
          "X-Decision-Model": DECISION_MODEL,
          "X-Steps": String(trace.length),
          "X-Trace": trace.join(" ; ").slice(0, 1000),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return Response.json(
        { error: message, trace },
        { status: 502, headers: { "X-Decision-Model": DECISION_MODEL } },
      );
    } finally {
      await browser?.close();
    }
  },
} satisfies ExportedHandler<Env>;
