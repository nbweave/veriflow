import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Sprint500CmsFamily = "xenforo" | "phpbb" | "wordpress";

export interface Sprint500CmsTemplateCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  testStatus?: string | null;
  analysis: unknown;
  updatedAt?: Date;
  site?: {
    automationAllowed?: boolean | null;
    status?: string | null;
  } | null;
}

export interface Sprint500CmsTemplateApplicationOptions {
  now?: Date;
  family?: Sprint500CmsFamily | "all";
  placementSurfaceId?: string;
  forcePlacementMap?: boolean;
}

export interface Sprint500CmsTemplateApplicationResult {
  candidateId: string;
  domain: string;
  matched: boolean;
  family: Sprint500CmsFamily | null;
  templateId: string | null;
  reason: Sprint500CmsTemplateSkipReason | null;
  registrationMapApplied: boolean;
  registrationAdmissionReady: boolean;
  loginMapApplied: boolean;
  placementMapApplied: boolean;
  placementSurfaceId: string | null;
  detectionEvidence: string[];
  analysis: Record<string, unknown> | null;
}

export type Sprint500CmsTemplateSkipReason =
  | "family_filter"
  | "no_family_match"
  | "site_not_automation_allowed"
  | "candidate_already_promoted"
  | "placement_already_succeeded"
  | "template_missing"
  | "registration_not_direct"
  | "invalid_url";

interface Sprint500CmsTemplate {
  schema: "veriflow.sprint500.cms-family-template.v1";
  id: string;
  family: Sprint500CmsFamily;
  label?: string;
  directRegistrationExecutable?: boolean;
  registrationMap?: Record<string, unknown>;
  loginMap: Record<string, unknown>;
  placementMaps: Array<Record<string, unknown>>;
  directRegistrationVariants?: Array<Record<string, unknown>>;
}

const DEFAULT_TEMPLATE_DIR = join(__dirname, "../../config/sprint500-cms-templates");
const TEMPLATE_FILES: Record<Sprint500CmsFamily, string> = {
  xenforo: "xenforo.json",
  phpbb: "phpbb.json",
  wordpress: "wordpress.json"
};

export function loadSprint500CmsTemplates(templateDir = DEFAULT_TEMPLATE_DIR) {
  return Object.fromEntries((Object.keys(TEMPLATE_FILES) as Sprint500CmsFamily[]).map((family) => {
    const parsed = JSON.parse(readFileSync(join(templateDir, TEMPLATE_FILES[family]), "utf8")) as Sprint500CmsTemplate;
    validateTemplate(parsed, family);
    return [family, parsed];
  })) as Record<Sprint500CmsFamily, Sprint500CmsTemplate>;
}

export function applySprint500CmsFamilyTemplate(
  candidate: Sprint500CmsTemplateCandidate,
  templates = loadSprint500CmsTemplates(),
  options: Sprint500CmsTemplateApplicationOptions = {}
): Sprint500CmsTemplateApplicationResult {
  const family = detectSprint500CmsFamily(candidate);
  if (!family) return skipped(candidate, "no_family_match", null, null);
  if (options.family && options.family !== "all" && options.family !== family) return skipped(candidate, "family_filter", family, null);
  const template = templates[family];
  if (!template) return skipped(candidate, "template_missing", family, null);
  if (candidate.site && candidate.site.automationAllowed === false) return skipped(candidate, "site_not_automation_allowed", family, template.id);
  if (candidate.status === "promoted") return skipped(candidate, "candidate_already_promoted", family, template.id);

  const existing = record(candidate.analysis) ?? {};
  const previousPlacement = record(existing.sprint500Placement) ?? {};
  if (stringValue(previousPlacement.status) === "placement_succeeded") {
    return skipped(candidate, "placement_already_succeeded", family, template.id);
  }

  const origin = candidateOrigin(candidate, family);
  if (!origin) return skipped(candidate, "invalid_url", family, template.id);

  const evidence = detectionEvidence(candidate, family);
  const now = options.now ?? new Date();
  const loginMap = materializeLoginMap(template.loginMap, origin, family, evidence);
  const placementTemplate = selectPlacementTemplate(template, options.placementSurfaceId);
  const placementMap = placementTemplate
    ? materializePlacementMap(placementTemplate, origin, family, loginMap, evidence)
    : null;
  const registrationTemplate = selectRegistrationTemplate(candidate, template);
  const registrationMap = registrationTemplate
    ? materializeRegistrationMap(registrationTemplate, origin, family, evidence)
    : null;

  const registrationAdmissionReady = Boolean(
    registrationMap && registrationTemplate && isDirectRegistrationExecutable(candidate, template, registrationTemplate)
  );
  const nextAdmission = registrationAdmissionReady
    ? mergeRegistrationAdmission(existing.admission, family, template.id, now)
    : existing.admission;
  const nextPlacement = placementMap
    ? {
        ...previousPlacement,
        version: 1,
        status: "placement_map_ready",
        placementMap,
        familyTemplate: {
          family,
          templateId: template.id,
          placementSurfaceId: stringValue(placementTemplate?.id),
          appliedAt: now.toISOString(),
          source: "sprint500_cms_family_template",
          evidence
        }
      }
    : previousPlacement;

  const nextAnalysis = {
    ...existing,
    sprint500CmsFamilyTemplate: {
      version: 1,
      family,
      templateId: template.id,
      appliedAt: now.toISOString(),
      source: "sprint500_cms_family_template_analyzer",
      directRegistrationExecutable: registrationAdmissionReady,
      placementSurfaceId: stringValue(placementTemplate?.id) ?? null,
      evidence,
      caution: "Family templates are executable only after family fingerprinting; per-site fields may still be disabled by theme/version/moderation."
    },
    loginMap,
    ...(registrationMap ? { registrationMap } : {}),
    ...(registrationAdmissionReady ? { admissionStatus: "ready_no_captcha", admission: nextAdmission } : {}),
    ...(placementMap ? { sprint500Placement: nextPlacement } : {})
  };

  return {
    candidateId: candidate.id,
    domain: candidate.domain,
    matched: true,
    family,
    templateId: template.id,
    reason: registrationMap || family !== "wordpress" ? null : "registration_not_direct",
    registrationMapApplied: Boolean(registrationMap),
    registrationAdmissionReady,
    loginMapApplied: true,
    placementMapApplied: Boolean(placementMap),
    placementSurfaceId: stringValue(placementTemplate?.id),
    detectionEvidence: evidence,
    analysis: nextAnalysis
  };
}

export function detectSprint500CmsFamily(candidate: Sprint500CmsTemplateCandidate): Sprint500CmsFamily | null {
  const analysis = record(candidate.analysis) ?? {};
  const registrationMap = record(analysis.registrationMap) ?? {};
  const observedForum = record(registrationMap.observedForumRegistration);
  const extendedRegistration = record(registrationMap.extendedRegistration);
  const evidence = [
    candidate.domain,
    candidate.url,
    analysis.pageTitle,
    analysis.platform,
    analysis.engine,
    analysis.family,
    analysis.discoveryEngine,
    record(analysis.admission)?.engine,
    record(analysis.admission)?.family,
    registrationMap.engine,
    registrationMap.family,
    registrationMap.registrationUrl,
    registrationMap.entryUrl,
    observedForum?.kind,
    extendedRegistration?.kind
  ].filter((value): value is string => typeof value === "string").join("\n").toLowerCase();

  if (/xenforo|xenforo_standard|\/register\/?$|index\.php\?register/.test(evidence)) return "xenforo";
  if (/phpbb|phpbb[23]|\/ucp\.php\?mode=register|\/profile\.php\?mode=register/.test(evidence)) return "phpbb";
  if (/wordpress|buddypress|wp-login\.php|wp-admin|\/members\/|\/author\//.test(evidence)) return "wordpress";
  return null;
}

function validateTemplate(template: Sprint500CmsTemplate, expectedFamily: Sprint500CmsFamily) {
  if (template.schema !== "veriflow.sprint500.cms-family-template.v1") throw new Error(`Invalid CMS template schema: ${expectedFamily}`);
  if (template.family !== expectedFamily) throw new Error(`Invalid CMS template family: ${expectedFamily}`);
  if (!template.id) throw new Error(`CMS template id is required: ${expectedFamily}`);
  if (!record(template.loginMap)) throw new Error(`CMS template loginMap is required: ${expectedFamily}`);
  if (!Array.isArray(template.placementMaps) || template.placementMaps.length === 0) {
    throw new Error(`CMS template placementMaps are required: ${expectedFamily}`);
  }
}

function skipped(
  candidate: Sprint500CmsTemplateCandidate,
  reason: Sprint500CmsTemplateSkipReason,
  family: Sprint500CmsFamily | null,
  templateId: string | null
): Sprint500CmsTemplateApplicationResult {
  return {
    candidateId: candidate.id,
    domain: candidate.domain,
    matched: false,
    family,
    templateId,
    reason,
    registrationMapApplied: false,
    registrationAdmissionReady: false,
    loginMapApplied: false,
    placementMapApplied: false,
    placementSurfaceId: null,
    detectionEvidence: [],
    analysis: null
  };
}

function selectPlacementTemplate(template: Sprint500CmsTemplate, placementSurfaceId: string | undefined) {
  if (!placementSurfaceId) return template.placementMaps[0] ?? null;
  return template.placementMaps.find((surface) => stringValue(surface.id) === placementSurfaceId) ?? null;
}

function selectRegistrationTemplate(candidate: Sprint500CmsTemplateCandidate, template: Sprint500CmsTemplate) {
  if (template.family === "wordpress") {
    const direct = (template.directRegistrationVariants ?? []).find((variant) => {
      const marker = stringValue(variant.familyMarker);
      return marker && candidateEvidenceText(candidate).includes(marker.toLowerCase());
    });
    return direct ?? (template.directRegistrationExecutable === true ? template.registrationMap ?? null : null);
  }
  return template.directRegistrationExecutable === true ? template.registrationMap ?? null : null;
}

function isDirectRegistrationExecutable(
  candidate: Sprint500CmsTemplateCandidate,
  template: Sprint500CmsTemplate,
  registrationTemplate: Record<string, unknown>
) {
  if (template.family !== "wordpress") return template.directRegistrationExecutable === true;
  if (template.directRegistrationExecutable === true && registrationTemplate === template.registrationMap) return true;
  const variant = (template.directRegistrationVariants ?? []).find((item) => item === registrationTemplate);
  return Boolean(variant && variant.directRegistrationExecutable === true && candidateEvidenceText(candidate).includes(String(variant.familyMarker ?? "").toLowerCase()));
}

function materializeRegistrationMap(
  template: Record<string, unknown>,
  origin: TemplateOrigin,
  family: Sprint500CmsFamily,
  evidence: string[]
) {
  const fields = record(template.fields) ?? {};
  return compactRecord({
    version: 1,
    mode: "registration",
    registrationUrl: resolveTemplateUrl(stringValue(template.registrationUrlPath), origin, family),
    fields: materializeFields(fields, evidence),
    requiredCheckboxes: array(template.requiredCheckboxes).map((item) => materializeControl(item, evidence, true)).filter(Boolean),
    submit: materializeControl(template.submit, evidence),
    blockers: []
  });
}

function materializeLoginMap(
  template: Record<string, unknown>,
  origin: TemplateOrigin,
  family: Sprint500CmsFamily,
  evidence: string[]
) {
  return compactRecord({
    loginUrl: resolveTemplateUrl(stringValue(template.loginUrlPath), origin, family),
    fields: materializeFields(record(template.fields) ?? {}, evidence),
    submit: materializeControl(template.submit, evidence),
    successMarkers: array(template.successMarkers).map(String).slice(0, 10)
  });
}

function materializePlacementMap(
  template: Record<string, unknown>,
  origin: TemplateOrigin,
  family: Sprint500CmsFamily,
  loginMap: Record<string, unknown>,
  evidence: string[]
) {
  const fields = record(template.fields) ?? {};
  const controls = record(template.controls) ?? {};
  const postSubmit = record(template.postSubmit) ?? {};
  return compactRecord({
    version: 1,
    mode: "authenticated_placement",
    platformFamily: family,
    placementType: stringValue(template.placementType) ?? "profile_fields",
    entryUrl: resolveTemplateUrl(stringValue(template.entryUrlPath), origin, family),
    requiresLogin: true,
    loginMap,
    fields: materializeFields(fields, evidence),
    controls: {
      ...(record(controls.openComposer) ? { openComposer: materializeControl(controls.openComposer, evidence) } : {}),
      submit: materializeControl(controls.submit, evidence)
    },
    postSubmit: {
      waitFor: array(postSubmit.waitFor).map(String).slice(0, 5),
      successMarkers: array(postSubmit.successMarkers).map(String).slice(0, 10),
      reloadVerify: postSubmit.reloadVerify !== false,
      verifySelectors: array(postSubmit.verifySelectors).map(String).slice(0, 20)
    },
    successPolicy: "persisted",
    publicProofPolicy: "best_effort",
    blockers: []
  });
}

function materializeFields(fields: Record<string, unknown>, evidence: string[]) {
  return compactRecord(Object.fromEntries(Object.entries(fields).map(([name, value]) => [
    name,
    materializeField(value, evidence)
  ])));
}

function materializeField(input: unknown, familyEvidence: string[]) {
  const field = record(input);
  if (!field) return undefined;
  return compactRecord({
    selector: stringValue(field.selector),
    kind: stringValue(field.kind),
    source: "detected",
    required: typeof field.required === "boolean" ? field.required : undefined,
    optional: field.optional === true ? true : undefined,
    payload: stringValue(field.payload),
    template: stringValue(field.template),
    active: field.active === false ? false : undefined,
    evidence: [...array(field.evidence).map(String), ...familyEvidence].slice(0, 12)
  });
}

function materializeControl(input: unknown, familyEvidence: string[], optionalCheckbox = false) {
  const control = record(input);
  if (!control) return undefined;
  return compactRecord({
    selector: stringValue(control.selector),
    source: "detected",
    optional: control.optional === true || optionalCheckbox ? true : undefined,
    active: control.active === false ? false : undefined,
    evidence: [...array(control.evidence).map(String), ...familyEvidence].slice(0, 12)
  });
}

function mergeRegistrationAdmission(existing: unknown, family: Sprint500CmsFamily, templateId: string, now: Date) {
  const admission = record(existing) ?? {};
  const registration = record(admission.registration) ?? {};
  return {
    ...admission,
    registration: {
      ...registration,
      readyWithoutCaptcha: true,
      readyWithCaptcha: false,
      source: "sprint500_cms_family_template",
      family,
      templateId,
      appliedAt: now.toISOString()
    }
  };
}

interface TemplateOrigin {
  origin: string;
  basePath: string;
}

function candidateOrigin(candidate: Sprint500CmsTemplateCandidate, family: Sprint500CmsFamily): TemplateOrigin | null {
  const analysis = record(candidate.analysis) ?? {};
  const registrationUrl = stringValue(record(analysis.registrationMap)?.registrationUrl);
  const primary = publicUrl(registrationUrl) ?? publicUrl(candidate.url);
  if (!primary) return null;
  return { origin: primary.origin, basePath: familyBasePath(primary, family) };
}

function familyBasePath(url: URL, family: Sprint500CmsFamily) {
  const path = url.pathname;
  if (family === "phpbb") return path.replace(/(?:ucp|profile)\.php$/i, "").replace(/\/?$/, "/");
  if (family === "xenforo") return path.replace(/(?:register\/?|index\.php)$/i, "").replace(/\/?$/, "/");
  return path.replace(/(?:wp-login\.php|wp-admin\/profile\.php|register\/?)$/i, "").replace(/\/?$/, "/");
}

function resolveTemplateUrl(path: string | null, origin: TemplateOrigin, family: Sprint500CmsFamily) {
  if (!path) throw new Error(`CMS ${family} template path is required`);
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedBase = origin.basePath === "/" ? "/" : `/${origin.basePath.replace(/^\/+|\/+$/g, "")}/`;
  const normalizedPath = path.replace(/^\/+/, "");
  return new URL(`${normalizedBase}${normalizedPath}`, origin.origin).toString();
}

function detectionEvidence(candidate: Sprint500CmsTemplateCandidate, family: Sprint500CmsFamily) {
  const analysis = record(candidate.analysis) ?? {};
  const registrationMap = record(analysis.registrationMap) ?? {};
  const observedForum = record(registrationMap.observedForumRegistration);
  const extendedRegistration = record(registrationMap.extendedRegistration);
  return [
    `family=${family}`,
    ...(stringValue(analysis.engine) ? [`analysis.engine=${stringValue(analysis.engine)}`] : []),
    ...(stringValue(analysis.family) ? [`analysis.family=${stringValue(analysis.family)}`] : []),
    ...(stringValue(registrationMap.family) ? [`registrationMap.family=${stringValue(registrationMap.family)}`] : []),
    ...(stringValue(observedForum?.kind) ? [`observedForumRegistration.kind=${stringValue(observedForum?.kind)}`] : []),
    ...(stringValue(extendedRegistration?.kind) ? [`extendedRegistration.kind=${stringValue(extendedRegistration?.kind)}`] : []),
    "source=sprint500_cms_family_template_analyzer"
  ];
}

function candidateEvidenceText(candidate: Sprint500CmsTemplateCandidate) {
  const analysis = record(candidate.analysis) ?? {};
  const map = record(analysis.registrationMap) ?? {};
  return [
    candidate.domain,
    candidate.url,
    analysis.pageTitle,
    analysis.platform,
    analysis.engine,
    analysis.family,
    analysis.discoveryEngine,
    record(analysis.admission)?.engine,
    record(analysis.admission)?.family,
    map.engine,
    map.family,
    map.registrationUrl,
    record(map.observedForumRegistration)?.kind,
    record(map.extendedRegistration)?.kind
  ].filter((value): value is string => typeof value === "string").join("\n").toLowerCase();
}

function publicUrl(input: string | null | undefined) {
  try {
    const url = input ? new URL(input) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function compactRecord(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null));
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
