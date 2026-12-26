import type { Page } from "@cloudflare/playwright";

const MAX_CONTROLS = 80;
const MAX_PAGE_TEXT_CHARS = 8_000;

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
 * AI accessibility snapshot (`page.ariaSnapshot({ mode: "ai" })`). For links
 * or buttons whose accessible name is inside a child node (such as an image
 * alt or heading), peeks at immediate children.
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

export async function readControls(page: Page): Promise<ControlEntry[]> {
  const full = await page.ariaSnapshot({ mode: "ai" });
  return extractControls(full);
}

export async function readPageText(page: Page): Promise<string> {
  const bodyText = await page.locator("body").innerText();
  const clean = bodyText.replace(/\n{3,}/g, "\n\n").trim();
  const text = `URL: ${page.url()}\n${clean}`;
  return text.length > MAX_PAGE_TEXT_CHARS
    ? `${text.slice(0, MAX_PAGE_TEXT_CHARS)}\n[truncated]`
    : text;
}
