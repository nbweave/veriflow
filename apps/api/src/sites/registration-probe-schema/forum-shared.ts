import { record, array, stringValue, type Step } from "./primitives";

export interface ExactForumRegistrationContract {
  registrationUrl: string;
  formSelector: string;
  submitSelector: string;
}

export function isDetectedField(input: unknown) {
  return record(input)?.source === "detected";
}

export function canonicalForumPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? "/" : `${path.replace(/\/+$/, "")}/`;
}

export function exactForumRegistrationSchema(
  registrationAdapter: string,
  registrationMapVersion: unknown,
  steps: Step[],
  pointOfNoReturnIndex: number
) {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter,
    registrationMapVersion,
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableStages: nonRetryableStagesFrom(steps, pointOfNoReturnIndex),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

export function nonRetryableStagesFrom(steps: Step[], pointOfNoReturnIndex: number) {
  // Worker stages are one-based (`playwright_steps:${index + 1}:...`). Keep
  // every submit-and-later stage non-retryable without accidentally blocking
  // the final pre-submit fill or omitting the last evidence step.
  return steps
    .slice(pointOfNoReturnIndex)
    .map((_, offset) => `playwright_steps:${pointOfNoReturnIndex + offset + 1}:*`);
}

export function exactForumRegistrationUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash ? url : null;
  } catch {
    return null;
  }
}

export function exactFormEvidence(input: unknown) {
  const values = array(input).map(stringValue).filter((value): value is string => Boolean(value));
  return {
    formIds: values.flatMap((value) => value.match(/^form\s+id=([A-Za-z][A-Za-z0-9_-]{0,80})$/i)?.[1] ?? []),
    formNames: values.flatMap((value) => value.match(/^form\s+name=([A-Za-z][A-Za-z0-9_-]{0,80})$/i)?.[1] ?? []),
    actions: values.flatMap((value) => value.match(/^form\s+action=(\S+)$/i)?.[1] ?? [])
  };
}

export function exactSameOriginFormAction(input: string, registration: URL) {
  try {
    const action = new URL(input.replaceAll("&amp;", "&"), registration);
    return action.origin === registration.origin && !action.username && !action.password && !action.hash ? action : null;
  } catch {
    return null;
  }
}

export function hasUnsafeExactForumControls(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  options: { allowCaptcha?: boolean } = {}
) {
  const capabilities = record(analysis?.capabilities);
  const blockers = array(registrationMap?.blockers).map(record).map((entry) => stringValue(entry?.type));
  return capabilities?.unsupportedRequiredFieldDetected === true ||
    capabilities?.botChallengeDetected === true ||
    (options.allowCaptcha !== true && (capabilities?.captchaDetected === true || blockers.includes("captcha"))) ||
    array(registrationMap?.requiredCheckboxes).length > 0;
}

export function forumQueryParameter(url: URL, name: string) {
  const expected = name.toLowerCase();
  return forumQueryEntries(url).find(([key]) => key.toLowerCase() === expected)?.[1] ?? null;
}

export function canonicalForumQuery(url: URL, excludedNames: string[]) {
  const excluded = new Set(excludedNames.map((name) => name.toLowerCase()));
  return forumQueryEntries(url)
    .filter(([key]) => !excluded.has(key.toLowerCase()))
    .map(([key, value]) => `${key.toLowerCase()}=${value}`)
    .sort()
    .join("&");
}

export function forumQueryEntries(url: URL): Array<[string, string]> {
  return [...new URLSearchParams(url.search.slice(1).replaceAll(";", "&")).entries()];
}

export function removeQueryParameters(url: URL, names: string[]) {
  const excluded = new Set(names.map((name) => name.toLowerCase()));
  const retained = forumQueryEntries(url).filter(([key]) => !excluded.has(key.toLowerCase()));
  const next = new URLSearchParams();
  for (const [key, value] of retained) next.append(key, value);
  url.search = next.toString();
}
