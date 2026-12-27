export type Step = Record<string, unknown>;

export function isAction(input: unknown, action: string) {
  return Boolean(input && typeof input === "object" && !Array.isArray(input) && (input as Step).action === action);
}

export function writesPlacementValue(step: Step) {
  if (!["fill", "fillIfVisible", "setContent", "setHtml"].includes(String(step.action))) return false;
  const value = String(step.value ?? "");
  return /\{\{(?:targetUrl|plainUrl|linkHtml|markdownLink|bbcodeLink|description)\}\}/.test(value);
}

export function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

export function array(input: unknown) {
  return Array.isArray(input) ? input : [];
}

export function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

export function exactSelector(input: unknown): string | null {
  const field = record(input);
  return field?.source === "detected" ? stringValue(field.selector) : null;
}

export function exactPasswordConfirmationSelector(input: unknown): string | null {
  const selector = exactSelector(input);
  if (!selector) return null;
  return /(?:^|[^a-z])e-?mail|mail/i.test(selector) ? null : selector;
}

/**
 * Browser intake may follow a nominal /register URL that redirects to a sign-in
 * page. Exact email/password selectors alone are therefore insufficient: a
 * registration-only probe must never type newly allocated mailbox credentials
 * into a form the page itself identifies as login/sign-in.
 */
export function isProbableLoginForm(evidence: unknown, selector: unknown) {
  const values = array(evidence).map(stringValue).filter((value): value is string => Boolean(value));
  const observed = values.join(" ").toLowerCase();
  const submitSelector = stringValue(selector)?.toLowerCase() ?? "";
  if (/\bform\s+id=(?:login|sign[-_]?in|signin|auth)(?:[-_]?form)?\b/.test(observed)) return true;
  if (/\bform\s+action=\S*(?:login|sign[-_]?in|signin)\b/.test(observed)) return true;
  if (/^#(?:login|sign[-_]?in|signin)(?:[-_]?submit)?$/.test(submitSelector)) return true;
  return false;
}

export function exactFormTarget(input: unknown, registrationUrl: string): { selector: string; entryUrl: string } | null {
  for (const value of array(input)) {
    const match = stringValue(value)?.match(/\bform\s+id=([A-Za-z][A-Za-z0-9_-]{0,80})\b/i);
    if (match) return { selector: `form#${match[1]}`, entryUrl: registrationUrl };
  }
  for (const value of array(input)) {
    const match = stringValue(value)?.match(/\bform\s+name=([A-Za-z][A-Za-z0-9_-]{0,80})\b/i);
    if (match) return { selector: `form[name='${match[1]}']`, entryUrl: registrationUrl };
  }
  for (const value of array(input)) {
    const match = stringValue(value)?.match(/\bform\s+action=(\S+)/i);
    if (!match) continue;
    try {
      const expected = new URL(registrationUrl);
      const action = new URL(match[1], expected);
      if (action.origin !== expected.origin || action.hash) continue;
      if (action.pathname === expected.pathname && action.search === expected.search) {
        const escapedPath = action.pathname.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
        return { selector: `form[action$='${escapedPath}']`, entryUrl: registrationUrl };
      }
      const registrationAction = /(?:^|\/)(?:register|registration|signup|sign-up|join|create-account)(?:\/|$)/i.test(action.pathname);
      const authenticationAction = /(?:^|\/)(?:login|log-in|signin|sign-in|oauth|authorize)(?:\/|$)/i.test(action.pathname);
      if (!registrationAction || authenticationAction) continue;
      const escapedAction = match[1].replaceAll("\\", "\\\\").replaceAll("'", "\\'");
      return { selector: `form[action='${escapedAction}']`, entryUrl: registrationUrl };
    } catch {
      // Ignore malformed form-action evidence.
    }
  }
  return null;
}

/**
 * A direct submit control is accepted only when intake observed a stable ID.
 * Broad selectors could click an unrelated action on an unmapped page.
 */
export function exactSubmitControlSelector(input: unknown): string | null {
  const selector = stringValue(input);
  return selector && /^#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(selector) ? selector : null;
}

export function exactTokenSubmitControlSelector(input: unknown): string | null {
  const selector = stringValue(input);
  return selector && (
    /^#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(selector) ||
    selector === "button[type='submit']" ||
    selector === "input[type='submit']"
  ) ? selector : null;
}
