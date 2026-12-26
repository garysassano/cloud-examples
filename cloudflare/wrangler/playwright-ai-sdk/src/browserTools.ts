import type { Page } from "@cloudflare/playwright";
import { tool } from "ai";
import { z } from "zod";

const MAX_CONTROLS = 80;
const MAX_PAGE_TEXT_CHARS = 8_000;

// Public Playwright AI aria snapshot returns lines tagged with `[ref=e12]`
// that `page.getByRef("e12")` resolves directly.

const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "menuitem",
  "option",
  "radio",
  "search",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
]);

export type ControlEntry = {
  id: number;
  ref: string;
  role: string;
  label: string;
};

// YAML quotes lines whose accessible name contains a colon, such as:
//   - 'link "Furiosa: A Mad Max Saga" [ref=e38] [cursor=pointer]':
const CONTROL_LINE = /^(\s*)-\s+'?([a-z]+)(?:\s+"([^"]*)")?.*\[ref=(e\d+)\]/;
const CHILD_LABEL = /(?:"([^"]+)"|:\s+([^\s[].+))$/;

/**
 * Extracts a compact numbered list of interactive controls from Playwright's
 * accessibility snapshot. For links or buttons whose accessible name is inside
 * a child node (such as an image alt or heading), peeks at immediate children.
 */
export function extractControls(snapshot: string): ControlEntry[] {
  const lines = snapshot.split("\n");
  const controls: ControlEntry[] = [];

  for (let i = 0; i < lines.length && controls.length < MAX_CONTROLS; i++) {
    const line = lines[i] ?? "";
    const match = CONTROL_LINE.exec(line);
    if (!match) continue;

    const indent = match[1]?.length ?? 0;
    const role = match[2] ?? "";
    let label = (match[3] ?? "").trim();
    const ref = match[4] ?? "";
    if (!INTERACTIVE_ROLES.has(role) || !ref) continue;

    if (!label) {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length && parts.length < 2; j++) {
        const next = lines[j] ?? "";
        const nextIndent = next.length - next.trimStart().length;
        if (nextIndent <= indent) break;
        const child = CHILD_LABEL.exec(next.trim());
        const text = (child?.[1] ?? child?.[2] ?? "").replace(/\[ref=e\d+\]/g, "").trim();
        if (text) parts.push(text);
      }
      label = parts.join(" — ");
    }

    controls.push({
      id: controls.length + 1,
      ref,
      role,
      label: label.slice(0, 120),
    });
  }

  return controls;
}

export function formatControls(url: string, controls: ControlEntry[]): string {
  const rows = controls.map((c) => `[${c.id}] ${c.role}${c.label ? ` "${c.label}"` : ""}`);
  return `URL: ${url}\nInteractive elements (${controls.length}; call read_page for page text):\n${rows.join("\n")}`;
}

export async function readControls(
  page: Page,
): Promise<{ controls: ControlEntry[]; text: string }> {
  const full = await page.ariaSnapshot({ mode: "ai" });
  const controls = extractControls(full);
  return { controls, text: formatControls(page.url(), controls) };
}

export async function readPageText(page: Page): Promise<string> {
  const bodyText = await page.locator("body").innerText();
  const clean = bodyText.replace(/\n{3,}/g, "\n\n").trim();
  const text = `URL: ${page.url()}\n${clean}`;
  return text.length > MAX_PAGE_TEXT_CHARS
    ? `${text.slice(0, MAX_PAGE_TEXT_CHARS)}\n[truncated]`
    : text;
}

const id = z
  .number()
  .int()
  .positive()
  .describe("Element number from the latest interactive elements list");

/**
 * Compact browser tools: every action returns only the numbered list of
 * interactive controls, with `read_page` available when the model needs
 * non-interactive page text (such as movie details).
 */
export function browserTools(page: Page) {
  let latestControls: ControlEntry[] = [];

  const snapshot = async (): Promise<string> => {
    const { controls, text } = await readControls(page);
    latestControls = controls;
    return text;
  };

  const element = (targetId: number) => {
    const entry = latestControls.find((c) => c.id === targetId);
    if (!entry) {
      throw new Error(`No interactive element [${targetId}] in the latest snapshot`);
    }
    return page.getByRef(entry.ref);
  };

  return {
    navigate: tool({
      description: "Open a URL in the browser.",
      inputSchema: z.object({ url: z.string() }),
      execute: async ({ url }) => {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        return snapshot();
      },
    }),
    snapshot: tool({
      description: "List the numbered interactive elements on the current page.",
      inputSchema: z.object({}),
      execute: snapshot,
    }),
    read_page: tool({
      description: "Read the visible text content of the current page (use on detail pages).",
      inputSchema: z.object({}),
      execute: () => readPageText(page),
    }),
    click: tool({
      description: "Click a numbered interactive element.",
      inputSchema: z.object({ id }),
      execute: async ({ id: targetId }) => {
        await element(targetId).click({ timeout: 5_000 });
        await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        return snapshot();
      },
    }),
    type: tool({
      description: "Replace the text in a numbered input, optionally pressing Enter afterwards.",
      inputSchema: z.object({ id, text: z.string(), submit: z.boolean().optional() }),
      execute: async ({ id: targetId, text, submit }) => {
        const entry = latestControls.find((c) => c.id === targetId);
        if (!entry) {
          throw new Error(`No interactive element [${targetId}] in the latest snapshot`);
        }
        let target = page.getByRef(entry.ref);
        if (entry.role === "search" || entry.role === "button") {
          await target.click({ timeout: 5_000 });
          target = page.locator("input:visible, textarea:visible").first();
        }
        await target.fill(text, { timeout: 5_000 });
        if (submit) {
          await target.press("Enter", { timeout: 5_000 });
          await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        }
        return snapshot();
      },
    }),
    press_key: tool({
      description: 'Press a key on the focused element, such as "Enter", "Escape" or "ArrowDown".',
      inputSchema: z.object({ key: z.string() }),
      execute: async ({ key }) => {
        await page.keyboard.press(key);
        await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        return snapshot();
      },
    }),
    select_option: tool({
      description: "Choose an option in a numbered select element, by value or label.",
      inputSchema: z.object({ id, value: z.string() }),
      execute: async ({ id: targetId, value }) => {
        await element(targetId).selectOption(value, { timeout: 5_000 });
        return snapshot();
      },
    }),
  };
}
