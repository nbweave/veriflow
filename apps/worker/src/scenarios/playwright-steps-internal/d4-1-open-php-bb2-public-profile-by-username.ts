import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import type { PlaywrightScenarioStep, PlaywrightStepState } from "./d1-0-playwright-scenario-step";
import type { PlaywrightStepLimits } from "./d0-0-authenticated-mapping-captcha-selector";
import { PlaywrightStepError, resolveStepTimeout } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { resolveScenarioTemplate, assertCurrentPageSiteScope } from "./d3-0-collect-placement-instruction-candidate-urls";
import { phpBb2ProfileLinksForExactUsername } from "./d1-2-first-visible-enabled-locator";
import { uniqueStrings } from "./d0-1-placement-instruction-description-selectors";
import { assertScenarioNavigationTargetScope } from "./d2-0-fill-required-registration-text-fields";

export async function openPhpBb2PublicProfileByUsername(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "openPhpBb2PublicProfileByUsername" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const username = (job.registrationIdentity?.username ?? state.assignedUsername)?.trim();
  if (!username || !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(username)) {
    throw new PlaywrightStepError("phpBB2 public profile lookup requires the assigned username", "auth", false);
  }
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 20_000);
  const deadlineAt = Date.now() + timeoutMs;
  const current = new URL(page.url());
  const settings = new URL(resolveScenarioTemplate(step.settingsUrl, job, state) ?? "");
  if (
    !settings.pathname.toLowerCase().endsWith("/profile.php") ||
    settings.searchParams.get("mode")?.toLowerCase() !== "editprofile" ||
    current.hostname !== settings.hostname ||
    current.pathname !== settings.pathname
  ) {
    throw new PlaywrightStepError("phpBB2 public profile lookup did not stay on the exact profile handler", "manual_review", false, {
      manualReviewReason: "The exact authenticated phpBB2 profile handler was not preserved after save"
    });
  }
  const memberlist = new URL("memberlist.php", settings);
  memberlist.searchParams.set("mode", "joined");
  memberlist.searchParams.set("order", "DESC");
  // Old phpBB2 boards can abort a browser navigation while their profile-save
  // redirect is still settling. BrowserContext.request shares the authenticated
  // cookies but does not compete with that navigation, so it is deterministic
  // and remains a read-only lookup.
  const response = await page.context().request.get(memberlist.toString(), {
    failOnStatusCode: false,
    timeout: resolveStepTimeout(deadlineAt - Date.now(), 15_000)
  });
  if (!response.ok()) {
    throw new PlaywrightStepError(`phpBB2 member list returned HTTP ${response.status()}`, "network", true);
  }
  const candidates = phpBb2ProfileLinksForExactUsername(await response.text(), memberlist, username);
  const publicUrls = uniqueStrings(candidates).flatMap((href) => {
    try {
      const url = new URL(href, page.url());
      if (
        url.hostname !== settings.hostname ||
        url.pathname !== settings.pathname ||
        url.searchParams.get("mode") !== "viewprofile" ||
        !/^\d+$/.test(url.searchParams.get("u") ?? "")
      ) return [];
      url.searchParams.delete("sid");
      return [url.toString()];
    } catch {
      return [];
    }
  });
  if (publicUrls.length !== 1) {
    throw new PlaywrightStepError("Could not resolve the exact phpBB2 public profile", "manual_review", false, {
      manualReviewReason: `Expected one newest-member link for the assigned username, found ${publicUrls.length}`
    });
  }
  assertScenarioNavigationTargetScope(publicUrls[0], job, "before_phpbb_public_profile_navigation");
  await page.goto(publicUrls[0], {
    waitUntil: "domcontentloaded",
    timeout: resolveStepTimeout(deadlineAt - Date.now(), 15_000)
  });
  assertCurrentPageSiteScope(page, job, "after_phpbb_public_profile_navigation");
  state.profileUrl = page.url();
  state.placedUrl = page.url();
}
