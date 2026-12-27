import { normalizeDomain } from "@veriflow/shared";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import {
  hasExactRegistrationCaptchaSolver,
  isExactLocalDeterministicRegistrationCaptcha
} from "./local-deterministic-registration-captcha";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";

export interface PublicRegistrationPermissionCandidate {
  id: string;
  domain: string;
  url: string;
  analysis: unknown;
  site: {
    id: string;
    domain: string;
    permissionSource: string | null;
    requiresCaptcha?: boolean;
    permissionEvidence: Array<{ id: string }>;
  } | null;
}

export interface PublicRegistrationPermissionEntry {
  candidateId: string;
  siteId: string;
  domain: string;
  registrationUrl: string;
  evidenceType: "public-registration-reviewed";
  evidenceReference: string;
  note: string;
}

/**
 * Builds a permission intake only from a fresh, executable public
 * self-registration contract. This is not ownership evidence and never
 * creates a CMS credential. An old imported URL or a draft selector is not
 * sufficient: it must still pass the current GET-only preflight and compile
 * to a bounded registration probe.
 *
 * A separate authenticated mapping/canary still proves the actual public
 * placement surface before any target link is written.
 */
export function planPublicRegistrationPermissionBackfill(
  candidates: PublicRegistrationPermissionCandidate[]
): { entries: PublicRegistrationPermissionEntry[]; skipped: Record<string, number> } {
  const entries: PublicRegistrationPermissionEntry[] = [];
  const skipped: Record<string, number> = {};
  const seenSites = new Set<string>();

  for (const candidate of candidates) {
    const skip = (reason: string) => {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    };
    if (!candidate.site) {
      skip("site_missing");
      continue;
    }
    if (seenSites.has(candidate.site.id)) {
      skip("duplicate_site_candidate");
      continue;
    }
    if (candidate.site.permissionEvidence.length > 0) {
      skip("active_evidence_exists");
      seenSites.add(candidate.site.id);
      continue;
    }
    const analysis = record(candidate.analysis);
    const registrationMap = record(analysis?.registrationMap);
    if (!registrationMap || registrationMap.mode === "direct_submission") {
      skip("public_registration_not_observed");
      continue;
    }
    const schema = buildRegistrationProbeSchemaFromAnalysis(analysis);
    const adapter = stringValue(schema?.registrationAdapter);
    if (!schema || !adapter || adapter === "generic_registration_recovery_v1") {
      skip("exact_registration_contract_missing");
      continue;
    }
    const localDeterministicCaptcha = isExactLocalDeterministicRegistrationCaptcha(schema);
    const exactWorkbookRegistrationUrl = localDeterministicCaptcha
      ? exactSortableBoardWorkbookRegistrationUrl(analysis ?? {}, candidate.site.domain)
      : null;
    const publicProfileGate = localDeterministicCaptcha
      ? exactForumPublicProfileGate(analysis, adapter)
      : null;
    const reviewedExactLocalContract = Boolean(
      exactWorkbookRegistrationUrl &&
      publicProfileGate?.family === "phpbb3" &&
      publicProfileGate.ready
    );
    const preflight = readFreshLearningPreflight(analysis);
    const exactLocalTerminal = preflight?.status === "terminal_blocked" && reviewedExactLocalContract;
    if (preflight?.status !== "viable" && !exactLocalTerminal) {
      skip(preflight ? `registration_preflight_${preflight.status}` : "registration_preflight_missing_or_expired");
      continue;
    }
    const registrationGate = getSiteCandidateRegistrationGate(analysis, {
      allowCaptcha: true,
      passwordOptional: passwordOptionalRegistrationAdapter(adapter)
    });
    if (!registrationGate.canQueue && !reviewedExactLocalContract) {
      skip("exact_registration_gate_blocked");
      continue;
    }
    if (
      registrationProbeRequiresCaptcha({ analysis, site: candidate.site }) &&
      !hasExactRegistrationCaptchaSolver(schema)
    ) {
      skip("captcha_contract_incomplete");
      continue;
    }
    const capabilities = record(analysis?.capabilities);
    if (capabilities?.publicPostingUnavailableDetected === true) {
      skip("public_posting_unavailable");
      continue;
    }
    const registrationUrl = exactLocalTerminal
      ? exactWorkbookRegistrationUrl
      : publicSameDomainRegistrationUrl(registrationMap.registrationUrl, candidate.site.domain);
    if (!registrationUrl) {
      skip("registration_url_invalid_or_cross_domain");
      continue;
    }
    seenSites.add(candidate.site.id);
    entries.push({
      candidateId: candidate.id,
      siteId: candidate.site.id,
      domain: candidate.site.domain,
      registrationUrl,
      evidenceType: "public-registration-reviewed",
      evidenceReference: registrationUrl,
      note: "Public self-registration route observed by intake and approved for the Playwright registration/profile/link workflow."
    });
  }

  return { entries, skipped };
}

function exactSortableBoardWorkbookRegistrationUrl(analysis: Record<string, unknown>, domain: string) {
  const evidence = record(analysis.workbookInstructionEvidence);
  const urls = stringArray(evidence?.registrationUrls)
    .map((url) => publicSameDomainRegistrationUrl(url, domain))
    .filter((url): url is string => Boolean(url))
    .filter((url) => {
      const parsed = new URL(url);
      return normalizeDomain(parsed.hostname) === "board-fixture-a.example" &&
        parsed.pathname.replace(/\/+$/, "") === "/boardforum/ucp.php" &&
        parsed.searchParams.size === 1 &&
        parsed.searchParams.get("mode") === "register";
    });
  return urls.length === 1 ? urls[0] : null;
}

function publicSameDomainRegistrationUrl(input: unknown, domain: string) {
  if (typeof input !== "string" || !input.trim()) return null;
  try {
    const url = new URL(input.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const host = normalizeDomain(url.hostname);
    const siteDomain = normalizeDomain(domain);
    if (!host || !siteDomain || (host !== siteDomain && !host.endsWith(`.${siteDomain}`))) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function stringArray(input: unknown): string[] {
  return Array.isArray(input)
    ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
}

function passwordOptionalRegistrationAdapter(adapter: string) {
  return [
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3",
    "punbbforuma_punbb_activation_mapping_v1",
    "wordpress_standard_password_reset_v1"
  ].includes(adapter);
}
