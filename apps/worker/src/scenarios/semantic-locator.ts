import type { FrameLocator, Locator, Page } from "playwright";

export const PLAYWRIGHT_ARIA_ROLES = [
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button", "caption", "cell", "checkbox",
  "code", "columnheader", "combobox", "complementary", "contentinfo", "definition", "deletion", "dialog", "directory",
  "document", "emphasis", "feed", "figure", "form", "generic", "grid", "gridcell", "group", "heading", "img",
  "insertion", "link", "list", "listbox", "listitem", "log", "main", "marquee", "math", "meter", "menu",
  "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "none", "note", "option", "paragraph",
  "presentation", "progressbar", "radio", "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar",
  "search", "searchbox", "separator", "slider", "spinbutton", "status", "strong", "subscript", "superscript", "switch",
  "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer", "toolbar", "tooltip", "tree",
  "treegrid", "treeitem"
] as const;

export type PlaywrightAriaRole = (typeof PLAYWRIGHT_ARIA_ROLES)[number];

export type PlaywrightSemanticLocator =
  | { kind: "css"; value: string }
  | { kind: "role"; role: PlaywrightAriaRole; name?: string; exact?: boolean }
  | { kind: "label"; value: string; exact?: boolean }
  | { kind: "placeholder"; value: string; exact?: boolean }
  | { kind: "text"; value: string; exact?: boolean }
  | { kind: "testId"; value: string }
  | { kind: "frame"; frame: PlaywrightLocatorInput; target: PlaywrightLocatorInput };

export type PlaywrightLocatorInput = string | PlaywrightSemanticLocator;

const ROLE_SET = new Set<string>(PLAYWRIGHT_ARIA_ROLES);
const MAX_FRAME_DEPTH = 4;

export function resolvePlaywrightLocator(page: Page, input: PlaywrightLocatorInput): Locator {
  return resolveWithin(page, input, 0);
}

export function describePlaywrightLocator(input: PlaywrightLocatorInput): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input).slice(0, 1_000);
  } catch {
    return "[semantic locator]";
  }
}

function resolveWithin(root: Page | FrameLocator, input: PlaywrightLocatorInput, depth: number): Locator {
  if (depth > MAX_FRAME_DEPTH) throw new Error(`Semantic frame locator exceeds maximum depth ${MAX_FRAME_DEPTH}`);
  if (typeof input === "string") {
    if (!input.trim()) throw new Error("CSS selector must not be empty");
    return root.locator(input);
  }
  if (!input || typeof input !== "object") throw new Error("Invalid semantic locator");

  switch (input.kind) {
    case "css":
      if (!input.value.trim()) throw new Error("CSS selector must not be empty");
      return root.locator(input.value);
    case "role":
      if (!ROLE_SET.has(input.role)) throw new Error(`Unsupported ARIA role: ${String(input.role)}`);
      return root.getByRole(input.role, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.exact === undefined ? {} : { exact: input.exact })
      });
    case "label":
      return root.getByLabel(input.value, input.exact === undefined ? undefined : { exact: input.exact });
    case "placeholder":
      return root.getByPlaceholder(input.value, input.exact === undefined ? undefined : { exact: input.exact });
    case "text":
      return root.getByText(input.value, input.exact === undefined ? undefined : { exact: input.exact });
    case "testId":
      return root.getByTestId(input.value);
    case "frame": {
      const frameOwner = resolveWithin(root, input.frame, depth + 1);
      return resolveWithin(frameOwner.contentFrame(), input.target, depth + 1);
    }
    default:
      throw new Error(`Unsupported semantic locator kind: ${String((input as { kind?: unknown }).kind)}`);
  }
}
