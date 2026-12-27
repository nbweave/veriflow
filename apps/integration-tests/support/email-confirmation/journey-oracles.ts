import { expect } from "vitest";
import type { Journey, StageResult } from "./journey";
import { scanText } from "./leak-scan";

/**
 * The oracles every loopback journey ends on (review findings E2E-R0-1, E2E-R0-2 and E2E-W4-R0-02), for seeded and
 * producer-made candidates alike:
 * - nothing about this journey reached a persisted row, the auth-state store or a log line (P7 leak scan over every
 *   text/json column, the auth-state store, stdout/stderr, API refusals and preflight records), and no secret store
 *   was touched;
 * - nothing left the fixture host: no request reached the forbidden origin, no tunnel was opened to it, the test
 *   CONNECT proxy refused nothing and the pool's context rule refused nothing;
 * - every mail wait went through the production prefix with what the product itself selected: on the product under
 *   test, the candidate-route classification and this run's own reservation (D2), resolved to this site's domain;
 *   on base product code (RED baseline), base's call shape (no flag, no reservation) and base's domain rule.
 */
export async function expectJourneyOracles(j: Journey, options: Readonly<{
  /** The test file's secret-store I/O counter (its vi.mock of the API secret store); must stay 0. */
  secretStoreCalls: () => number;
  /** RED baseline on base product code (EMAIL_CONFIRMATION_E2E_BASELINE=1). */
  baseline?: boolean;
}>) {
  const baseline = options.baseline === true;
  const scan = await j.scanLeaks();
  expect(scan.columns).toBeGreaterThan(100);
  expect(scan.findings).toEqual([]);
  expect(options.secretStoreCalls(), "a secret store was touched").toBe(0);
  expect(j.forbidden.hits(), "a request reached the forbidden origin").toBe(0);
  expect(j.proxy.tunnels(`${j.forbiddenHost}:443`), "a tunnel was opened to the forbidden origin").toBe(0);
  expect(j.proxy.refused(), "the test CONNECT proxy refused a request").toEqual([]);
  expect(j.pool.refused, "the pool's context rule refused a request").toEqual([]);
  const lifecycles = j.chain.bound.map((bound) => bound.lifecycleId);
  for (const wait of j.backend.waits) {
    expect(wait.strictCandidateRules, "the classification the product selected for a mail wait").toBe(!baseline);
    if (baseline) expect(wait.reservationLifecycleId).toBeNull();
    else expect(lifecycles, "the reservation the product threaded into a mail wait (D2)").toContain(wait.reservationLifecycleId);
    expect(wait.domain, "the domain the production prefix resolved for a mail wait").toBe(j.host);
  }
}

/**
 * The VERIFY_EMAIL stage's stdout/stderr never holds the bound e-mail, the bound login identifier or any mailed token,
 * link or code (LEAD DECISIONS section 14 nits and 14.4 E2E-W5-R0-02; the P7 leak scan covers every other surface but
 * looks only for mailed values and the password). The identity comes from the claim the worker loaded for the stage
 * (credential.email and credential.loginIdentifier, the non-secret fields the observer binds to) and the journey's
 * recipient. A claim without a login identifier of at least 8 characters fails, so the scan never silently skips it.
 */
export function expectVerifyEmailOutputClean(j: Pick<Journey, "recipient" | "needles">, ran: ReadonlyArray<StageResult>) {
  for (const stage of ran.filter((item) => item.kind === "VERIFY_EMAIL")) {
    const credential = stage.loaded?.execution?.credential ?? {};
    expect(typeof credential.loginIdentifier === "string" && credential.loginIdentifier.length >= 8, "the bound login identifier is known to the leak scan").toBe(true);
    const bound = [j.recipient, credential.email, credential.loginIdentifier].filter((value): value is string => typeof value === "string" && value.length >= 6);
    expect(scanText("verify-email-output", stage.consoleOutput, [...bound, ...j.needles()]), "VERIFY_EMAIL stdout/stderr").toEqual([]);
  }
}
