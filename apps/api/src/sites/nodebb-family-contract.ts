import { canonicalEngineId } from "./engine-adapter-registry";

const NODEBB_KIND = "nodebb_standard_registration_v1";

const NODEBB_FIELDS = {
  formSelector: "form[component='register/local']",
  emailSelector: "#email",
  usernameSelector: "#username",
  passwordSelector: "#password",
  passwordConfirmationSelector: "#password-confirm",
  submitSelector: "#register"
} as const;

export interface ExactNodebbRegistrationFamilyContract {
  engineMarkerSet: "modern_ajaxify" | "legacy_runtime";
  registrationUrl: string;
  registrationActionUrl: string;
  formSelector: typeof NODEBB_FIELDS.formSelector;
  emailSelector: typeof NODEBB_FIELDS.emailSelector;
  usernameSelector: typeof NODEBB_FIELDS.usernameSelector;
  passwordSelector: typeof NODEBB_FIELDS.passwordSelector;
  passwordConfirmationSelector: typeof NODEBB_FIELDS.passwordConfirmationSelector;
  submitSelector: typeof NODEBB_FIELDS.submitSelector;
  observationEvidence: {
    observationId: string;
    observationHash: string;
    analyzerVersion: "historical-added-registration-contract-audit-v1" | "discovery-run-registration-contract-audit-v1";
  };
  publicProfileUrl(username: string): string | null;
}

/**
 * Validates only the stock, browser-observed NodeBB local registration form.
 * A broad `/register` path, input ids or a page title cannot opt a candidate
 * into account creation: all typed selectors and independent NodeBB evidence
 * markers must agree and both the page and form action must be the exact
 * same-origin root `/register` URL.
 */
export function exactNodebbRegistrationFamilyContract(
  registrationMapInput: unknown,
  registrationUrlOverride?: unknown
): ExactNodebbRegistrationFamilyContract | null {
  const registrationMap = record(registrationMapInput);
  const fields = record(registrationMap?.fields);
  const submit = record(registrationMap?.submit);
  const contract = record(registrationMap?.extendedRegistration);
  const revalidation = record(registrationMap?.nodebbContractRevalidation);
  const registrationUrlRaw = stringValue(registrationUrlOverride) ?? stringValue(registrationMap?.registrationUrl);
  const actionUrlRaw = stringValue(contract?.registrationActionUrl);
  const observationEvidence = record(contract?.observationEvidence);
  if (
    !registrationMap || !contract || !registrationUrlRaw || !actionUrlRaw ||
    revalidation?.status === "required"
  ) return null;
  if (
    registrationMap.mode !== "registration" ||
    contract.kind !== NODEBB_KIND ||
    !["modern_ajaxify", "legacy_runtime"].includes(String(contract.engineMarkerSet ?? "")) ||
    Object.entries(NODEBB_FIELDS).some(([key, value]) => contract[key] !== value) ||
    contract.registrationUrl !== registrationUrlRaw ||
    exactDetectedSelector(fields?.email) !== NODEBB_FIELDS.emailSelector ||
    exactDetectedSelector(fields?.username) !== NODEBB_FIELDS.usernameSelector ||
    exactDetectedSelector(fields?.password) !== NODEBB_FIELDS.passwordSelector ||
    exactDetectedSelector(fields?.passwordConfirmation) !== NODEBB_FIELDS.passwordConfirmationSelector ||
    submit?.selector !== NODEBB_FIELDS.submitSelector
  ) return null;
  const observationId = stringValue(observationEvidence?.observationId);
  const observationHash = stringValue(observationEvidence?.observationHash);
  const analyzerVersion = stringValue(observationEvidence?.analyzerVersion);
  if (
    !observationId || !/^[A-Za-z0-9_-]{1,191}$/.test(observationId) ||
    !observationHash || !/^sha256:[a-f0-9]{64}$/.test(observationHash) ||
    !["historical-added-registration-contract-audit-v1", "discovery-run-registration-contract-audit-v1"].includes(analyzerVersion ?? "")
  ) return null;

  const evidence = array(submit?.evidence)
    .map(stringValue)
    .filter((value): value is string => Boolean(value));
  const commonEvidence = [
    "form component=register/local",
    "form method=post",
    "nodebb marker=asset-nodebb-min",
    "nodebb standard registration form observed"
  ];
  const markerEvidence = contract.engineMarkerSet === "modern_ajaxify"
    ? ["nodebb marker=ajaxify-register-template"]
    : ["nodebb marker=asset-register-client", "nodebb marker=legacy-runtime-config"];
  if (![...commonEvidence, ...markerEvidence].every((marker) => evidence.includes(marker))) return null;

  const registrationUrl = exactHttpUrl(registrationUrlRaw);
  const actionUrl = exactHttpUrl(actionUrlRaw);
  if (
    !registrationUrl || !actionUrl ||
    registrationUrl.origin !== actionUrl.origin ||
    !isRootNodebbRegisterRoute(registrationUrl) ||
    !isRootNodebbRegisterRoute(actionUrl) ||
    !sameCanonicalUrl(registrationUrl, actionUrl)
  ) return null;
  if (!evidence.includes(`form action=${registrationUrl.toString()}`)) return null;

  return {
    registrationUrl: registrationUrl.toString(),
    registrationActionUrl: actionUrl.toString(),
    engineMarkerSet: contract.engineMarkerSet as ExactNodebbRegistrationFamilyContract["engineMarkerSet"],
    ...NODEBB_FIELDS,
    observationEvidence: {
      observationId,
      observationHash,
      analyzerVersion: analyzerVersion as ExactNodebbRegistrationFamilyContract["observationEvidence"]["analyzerVersion"]
    },
    publicProfileUrl(usernameInput: string) {
      const username = usernameInput.trim();
      if (!/^[a-z0-9][a-z0-9._-]{0,59}$/i.test(username)) return null;
      return new URL(`/user/${encodeURIComponent(username.toLowerCase())}`, registrationUrl.origin).toString();
    }
  };
}

/** A malformed typed contract must not fall through to the generic submitter. */
export function isTypedNodebbRegistrationContract(registrationMapInput: unknown) {
  return record(record(registrationMapInput)?.extendedRegistration)?.kind === NODEBB_KIND;
}

/** Shared observer/runtime allow-list for explicit root registration actions. */
export function exactNodebbAllowedRawActionAttributes(registrationUrlInput: unknown) {
  const rawRegistrationUrl = stringValue(registrationUrlInput);
  if (!rawRegistrationUrl) return [];
  const registrationUrl = exactHttpUrl(rawRegistrationUrl);
  if (!registrationUrl || !isRootNodebbRegisterRoute(registrationUrl)) return [];
  const absolute = registrationUrl.toString();
  return [
    "/register",
    "/register/",
    "register",
    "register/",
    "./register",
    "./register/",
    absolute,
    `${absolute}/`
  ];
}

/** A declared NodeBB identity is a fail-closed routing claim, never generic permission. */
export function hasDeclaredNodebbEngineMarker(analysisInput: unknown) {
  const analysis = record(analysisInput);
  const admission = record(analysis?.admission);
  const registrationMap = record(analysis?.registrationMap);
  return [
    analysis?.discoveryEngine,
    analysis?.engine,
    analysis?.platform,
    admission?.engine,
    admission?.family,
    registrationMap?.engine,
    registrationMap?.family
  ].some((value) => canonicalEngineId(stringValue(value)) === "nodebb");
}

function exactDetectedSelector(input: unknown) {
  const field = record(input);
  return field?.source === "detected" ? stringValue(field.selector) : null;
}

function isRootNodebbRegisterRoute(url: URL) {
  return canonicalPath(url.pathname) === "/register" && !url.search && !url.hash;
}

function exactHttpUrl(input: string) {
  try {
    const url = new URL(input);
    if (!(["http:", "https:"].includes(url.protocol)) || !url.hostname || url.username || url.password || url.hash) return null;
    url.pathname = canonicalPath(url.pathname);
    return url;
  } catch {
    return null;
  }
}

function sameCanonicalUrl(left: URL, right: URL) {
  return left.protocol === right.protocol && left.host === right.host &&
    canonicalPath(left.pathname) === canonicalPath(right.pathname) && left.search === right.search;
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? path : path.replace(/\/+$/, "");
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}
