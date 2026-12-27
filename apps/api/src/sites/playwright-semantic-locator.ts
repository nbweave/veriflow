const PLAYWRIGHT_ARIA_ROLES = new Set([
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button", "caption", "cell", "checkbox",
  "code", "columnheader", "combobox", "complementary", "contentinfo", "definition", "deletion", "dialog", "directory",
  "document", "emphasis", "feed", "figure", "form", "generic", "grid", "gridcell", "group", "heading", "img",
  "insertion", "link", "list", "listbox", "listitem", "log", "main", "marquee", "math", "meter", "menu",
  "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "none", "note", "option", "paragraph",
  "presentation", "progressbar", "radio", "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar",
  "search", "searchbox", "separator", "slider", "spinbutton", "status", "strong", "subscript", "superscript", "switch",
  "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer", "toolbar", "tooltip", "tree",
  "treegrid", "treeitem"
]);

const TEXT_LOCATOR_KINDS = new Set(["css", "label", "placeholder", "text", "testId"]);
const MAX_FRAME_DEPTH = 4;

export function validatePlaywrightLocatorInput(input: unknown, prefix: string, depth = 0): string[] {
  if (typeof input === "string") return input.trim() ? [] : [`${prefix} must be a non-empty string`];
  if (!isRecord(input)) return [`${prefix} must be a non-empty string or semantic locator`];
  if (depth > MAX_FRAME_DEPTH) return [`${prefix} exceeds the maximum frame locator depth of ${MAX_FRAME_DEPTH}`];

  const kind = input.kind;
  if (typeof kind !== "string") return [`${prefix}.kind must be css, role, label, placeholder, text, testId or frame`];
  if (TEXT_LOCATOR_KINDS.has(kind)) {
    const allowed = kind === "testId" || kind === "css" ? ["kind", "value"] : ["kind", "value", "exact"];
    const issues = rejectUnknownKeys(input, allowed, prefix);
    if (typeof input.value !== "string" || !input.value.trim()) issues.push(`${prefix}.value must be a non-empty string`);
    if (kind !== "testId" && kind !== "css" && input.exact !== undefined && typeof input.exact !== "boolean") {
      issues.push(`${prefix}.exact must be boolean`);
    }
    return issues;
  }
  if (kind === "role") {
    const issues = rejectUnknownKeys(input, ["kind", "role", "name", "exact"], prefix);
    if (typeof input.role !== "string" || !PLAYWRIGHT_ARIA_ROLES.has(input.role)) {
      issues.push(`${prefix}.role must be a supported ARIA role`);
    }
    if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim())) {
      issues.push(`${prefix}.name must be a non-empty string when provided`);
    }
    if (input.exact !== undefined && typeof input.exact !== "boolean") issues.push(`${prefix}.exact must be boolean`);
    return issues;
  }
  if (kind === "frame") {
    const issues = rejectUnknownKeys(input, ["kind", "frame", "target"], prefix);
    issues.push(...validatePlaywrightLocatorInput(input.frame, `${prefix}.frame`, depth + 1));
    issues.push(...validatePlaywrightLocatorInput(input.target, `${prefix}.target`, depth + 1));
    return issues;
  }
  return [`${prefix}.kind must be css, role, label, placeholder, text, testId or frame`];
}

export function locatorCredentialKind(input: unknown): "email" | "password" | "other" {
  const searchable = locatorSearchableText(input).toLowerCase();
  if (/password|passwd|passcode|passwort|pwd|secret|token|otp|current-password|new-password/.test(searchable)) return "password";
  if (/e-?mail|username|user name|login|identifier|autocomplete.?email|autocomplete.?username/.test(searchable)) return "email";
  return "other";
}

function locatorSearchableText(input: unknown): string {
  if (typeof input === "string") return input;
  if (!isRecord(input)) return "";
  // The frame owner describes browsing context, not the target control. An
  // iframe named "login" must not turn every field inside it into an e-mail
  // credential locator.
  if (input.kind === "frame") return locatorSearchableText(input.target);
  return [input.kind, input.role, input.name, input.value].filter((value): value is string => typeof value === "string").join(" ");
}

function rejectUnknownKeys(input: Record<string, unknown>, allowed: string[], prefix: string) {
  const allowedSet = new Set(allowed);
  return Object.keys(input).filter((key) => !allowedSet.has(key)).map((key) => `${prefix}.${key} is unsupported`);
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return Boolean(input) && typeof input === "object" && !Array.isArray(input);
}
