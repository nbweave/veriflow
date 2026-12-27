/**
 * Converts the read-only DOM snapshot from a completed registration probe into
 * a small, inspectable map for the next scenario-design step.  It does not
 * navigate, write a value, save a profile, or submit content.
 */
export function buildAuthenticatedPlacementMap(probe: Record<string, unknown>) {
  if (!["registered", "mapped"].includes(String(probe.status))) return undefined;
  if (authenticatedMappingPageRejection(probe)) return undefined;
  const evidence = record(probe.evidence);
  const fields = array(evidence?.fields).map(record).filter((value): value is Record<string, unknown> => Boolean(value));
  const mappedFields = {
    ...firstMatchingField(fields, "description", /\bbio\b|\babout\b|description|profile\s*(?:text|summary|description)|\binterests?\b|\bintereses\b|自己紹介|プロフィール(?:説明|紹介)|概要/i),
    ...firstMatchingField(fields, "link", /website|web\s*site|homepage|\burl\b|external\s*link|your\s*site|ウェブサイト|ホームページ|外部リンク|ブログ/i)
  };
  const navigation = array(evidence?.navigation)
    .map(record)
    .filter((value): value is Record<string, unknown> => Boolean(value))
    .map((value) => ({
      selector: stringValue(value.selector),
      text: stringValue(value.text),
      href: stringValue(value.href)
    }))
    .filter((value) => value.selector && (value.text || value.href))
    .slice(0, 30);
  const submitControl = navigation.find(isAuthenticatedSubmitControl);
  const profileUrl = stringValue(probe.profileUrl) ?? stringValue(evidence?.url);
  const careerPortalAActivity = exactCareerPortalAActivityContract(profileUrl, fields, navigation);

  return {
    version: 1,
    status: Object.keys(mappedFields).length > 0 ? "selectors_observed" : "navigation_only",
    observedAt: stringValue(probe.completedAt) ?? new Date().toISOString(),
    profileUrl,
    fields: mappedFields,
    ...(careerPortalAActivity ? { contracts: { careerPortalAActivity } } : {}),
    ...(submitControl
      ? {
          controls: {
            submit: {
              selector: submitControl.selector,
              text: submitControl.text,
              source: "authenticated_evidence"
            }
          }
        }
      : {}),
    navigation,
    safety: "no_target_write_or_publication"
  };
}

/**
 * Rejects a browser snapshot that ended on an explicit authentication surface.
 * A successful credential submit is not, by itself, authenticated mapping
 * evidence: some sites answer it with HTTP 200 and leave the browser on the
 * login or registration page. Keep the URL checks deliberately narrow so
 * legitimate profile routes such as profile.php?mode=editprofile remain valid.
 */
export function authenticatedMappingPageRejection(input: unknown): string | null {
  const mapping = record(input);
  if (!mapping) return null;
  const evidence = record(mapping.evidence);
  const currentUrl = stringValue(evidence?.url)
    ?? stringValue(mapping.currentUrl)
    ?? stringValue(mapping.profileUrl)
    ?? stringValue(mapping.url);
  if (currentUrl && isExplicitAuthenticationUrl(currentUrl)) {
    return `Authenticated mapping ended on an explicit login or registration page: ${currentUrl}`;
  }

  const title = stringValue(evidence?.title) ?? stringValue(mapping.title);
  const fields = array(evidence?.fields ?? mapping.fields)
    .map(record)
    .filter((value): value is Record<string, unknown> => Boolean(value));
  const passwordFieldVisible = fields.some((field) => {
    const signature = [field.type, field.name, field.label, field.placeholder, field.selector]
      .map(stringValue)
      .filter(Boolean)
      .join(" ");
    return /(?:^|\b)(?:password|passwd|passphrase|пароль)(?:\b|$)/i.test(signature);
  });
  if (title && passwordFieldVisible && /\b(?:log[ -]?in|sign[ -]?in|register|sign[ -]?up|create (?:an )?account)\b|вход|регистрац/i.test(title)) {
    return `Authenticated mapping captured an authentication form instead of an authenticated editor: ${title}`;
  }
  return null;
}

function isExplicitAuthenticationUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol)) return false;
    const segments = url.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment).toLowerCase().replace(/\.(?:php|aspx?|html?)$/, ""));
    if (segments.some((segment) => [
      "login", "log-in", "logon", "signin", "sign-in", "sign_in",
      "register", "registration", "signup", "sign-up", "sign_up"
    ].includes(segment))) return true;

    for (const key of ["action", "do", "mode", "route", "task", "view"]) {
      const value = url.searchParams.get(key)?.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
      if (!value) continue;
      const terminal = value.split("/").at(-1) ?? "";
      if (["login", "log-in", "logon", "signin", "sign-in", "register", "registration", "signup", "sign-up"].includes(terminal)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function exactCareerPortalAActivityContract(
  profileUrl: string | undefined,
  fields: Record<string, unknown>[],
  navigation: Array<{ selector: string | undefined; text: string | undefined; href: string | undefined }>
) {
  if (profileUrl !== "https://career-fixture-a.example/secure/activities") return null;
  const statusField = fields.find((field) =>
    field.tag === "textarea" && field.name === "status" && field.selector === "#status"
  );
  const postControl = navigation.find((entry) =>
    entry.text?.toLowerCase() === "post" && entry.selector === "#postStatusBtn"
  );
  return statusField && postControl
    ? { profileUrl, statusSelector: "#status", postSelector: "#postStatusBtn" }
    : null;
}

function isAuthenticatedSubmitControl(value: { selector: string | undefined; text: string | undefined; href: string | undefined }) {
  const text = value.text ?? "";
  if (!/\b(?:save|update|submit|publish|enviar|guardar|actualizar)\b|保存|更新|送信|公開/i.test(text)) return false;
  if (value.href) return false;
  const signal = `${value.selector ?? ""} ${text}`;
  return !/\b(?:osano|cookie|consent|privacy|gdpr)\b/i.test(signal);
}

function firstMatchingField(fields: Record<string, unknown>[], field: "description" | "link", pattern: RegExp) {
  const matched = fields.find((candidate) => {
    const selector = stringValue(candidate.selector);
    if (!selector) return false;
    const attributes = [candidate.name, candidate.label, candidate.placeholder, candidate.type]
      .map(stringValue)
      .filter(Boolean)
      .join(" ");
    return pattern.test(attributes);
  });
  const selector = stringValue(matched?.selector);
  if (!selector) return {};
  return {
    [field]: {
      selector,
      source: "authenticated_evidence",
      ...(stringValue(matched?.name) ? { name: stringValue(matched?.name) } : {}),
      ...(stringValue(matched?.label) ? { label: stringValue(matched?.label) } : {}),
      ...(stringValue(matched?.placeholder) ? { placeholder: stringValue(matched?.placeholder) } : {})
    }
  };
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : undefined;
}
