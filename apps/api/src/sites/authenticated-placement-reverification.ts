import { normalizeDomain } from "@veriflow/shared";

/**
 * Historical authenticated placements that already have an exact active
 * Site/Scenario/Job/Placement chain but still carry placeholder evidence.
 * This allowlist is intentionally explicit: the one-shot command performs
 * GET-only clean-context verification and applies the fresh classification
 * with compare-and-swap guards.
 */
export const AUTHENTICATED_PLACEMENT_REVERIFICATION_DOMAINS = [
  "biiut.com",
  "social-video.example",
  "chatterchat.com",
  "enkling.com",
  "social-fixture-b.example",
  "startup-fixture-a.example",
  "mehfeel.net",
  "social-fixture-a.example",
  "pad-fixture-a.example",
  "photo-fixture-a.example",
  "directory-fixture-b.example",
  "media-fixture-b.example",
  "theprome.com",
  "social-fixture-c.example"
] as const;

export interface AuthenticatedPlacementReverificationOptions {
  apply: boolean;
  domains: string[];
}

export function parseAuthenticatedPlacementReverificationArgs(
  argv: string[],
  confirmValue = process.env.AUTHENTICATED_PLACEMENT_REVERIFY_CONFIRM
): AuthenticatedPlacementReverificationOptions {
  let apply = false;
  let requestedDomains: string[] | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--apply") {
      apply = true;
      continue;
    }
    if (argument === "--domains") {
      const value = argv[index + 1];
      if (!value) throw new Error("--domains requires a comma-separated value");
      requestedDomains = splitDomains(value);
      index += 1;
      continue;
    }
    if (argument.startsWith("--domains=")) {
      requestedDomains = splitDomains(argument.slice("--domains=".length));
      continue;
    }
    if (argument === "--") continue;
    throw new Error(`Unknown argument: ${argument}`);
  }

  if (apply && !readBoolean(confirmValue)) {
    throw new Error("AUTHENTICATED_PLACEMENT_REVERIFY_CONFIRM=true is required with --apply");
  }
  const domains = canonicalDomains(requestedDomains ?? [...AUTHENTICATED_PLACEMENT_REVERIFICATION_DOMAINS]);
  if (domains.length === 0) throw new Error("At least one authenticated placement domain is required");
  return { apply, domains };
}

function canonicalDomains(input: string[]) {
  const allowed = new Map(
    AUTHENTICATED_PLACEMENT_REVERIFICATION_DOMAINS.map((domain) => [normalizeDomain(domain), domain])
  );
  const selected: string[] = [];
  for (const requested of input) {
    const canonical = allowed.get(normalizeDomain(requested));
    if (!canonical) throw new Error(`Domain is not allowlisted for authenticated placement re-verification: ${requested}`);
    if (!selected.includes(canonical)) selected.push(canonical);
  }
  return selected;
}

function splitDomains(value: string) {
  return value.split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
}

function readBoolean(value: string | undefined) {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}
