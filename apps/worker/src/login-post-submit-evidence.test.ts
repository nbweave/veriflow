import { describe, expect, it } from "vitest";
import {
  boundLoginPostSubmitDiagnostic,
  loginClaimLive,
  loginPostSubmitBlockerSuffix,
  loginPostSubmitErrorCategory,
  loginPostSubmitExceptionDiagnostic,
  loginPostSubmitMayRecover,
  loginNavigationIndicator,
  loginReplyDiagnostic,
  type LoginPostSubmitErrorCategory,
  type LoginPostSubmitStage,
  type LoginReplyCounts,
  type LoginReplyObservation,
} from "./login-post-submit-evidence";

const DIAGNOSTIC_CHARSET = /^[a-z0-9][a-z0-9:_-]{0,159}$/u;

function namedError(name: string, message: string) {
  const error = new Error(message);
  error.name = name;
  return error;
}

function counts(partial: Partial<LoginReplyCounts> = {}): LoginReplyCounts {
  return { requests: 0, finished: 0, failed: 0, pending: 0, statusClass: "NONE", ...partial };
}

function observation(partial: Partial<LoginReplyObservation> & Pick<LoginReplyObservation, "login">): LoginReplyObservation {
  return { other: counts(), navigations: 0, ...partial };
}

describe("login post-submit error category", () => {
  it("classifies execution-context destruction and does not treat a bare navigation substring as destruction", () => {
    expect(loginPostSubmitErrorCategory(new Error("Execution context was destroyed, most likely because of a navigation."))).toBe("execution_context_destroyed");
    expect(loginPostSubmitErrorCategory(namedError("TargetClosedError", "Execution context was destroyed"))).toBe("execution_context_destroyed");
    expect(loginPostSubmitErrorCategory(new Error("navigation"))).toBe("unknown");
    expect(loginPostSubmitErrorCategory(new Error("Navigation timeout of 30000 ms exceeded"))).toBe("unknown");
  });

  it("classifies timeout, target-closed, and unknown without promoting them to a retryable destruction", () => {
    expect(loginPostSubmitErrorCategory(namedError("TimeoutError", "navigation timeout"))).toBe("timeout");
    expect(loginPostSubmitErrorCategory(namedError("TargetClosedError", "page closed"))).toBe("target_closed");
    expect(loginPostSubmitErrorCategory(new Error("Target closed"))).toBe("target_closed");
    expect(loginPostSubmitErrorCategory(new Error("Target page, context or browser has been closed"))).toBe("target_closed");
    expect(loginPostSubmitErrorCategory(new Error("observe-boom"))).toBe("unknown");
    expect(loginPostSubmitErrorCategory("Execution context was destroyed")).toBe("unknown");
    expect(loginPostSubmitErrorCategory({ message: "Execution context was destroyed" })).toBe("unknown");
  });
});

describe("login post-submit claim expiry", () => {
  const deadlineAtMs = 5_000;
  const live = { alreadyRecovered: false, category: "execution_context_destroyed" as const, nowMs: deadlineAtMs - 1, deadlineAtMs };

  it("allows one recovery only for execution_context_destroyed while the claim is live", () => {
    expect(loginPostSubmitMayRecover(live)).toBe(true);
    expect(loginClaimLive(live.nowMs, live.deadlineAtMs)).toBe(true);
    expect(loginPostSubmitMayRecover({
      ...live,
      category: loginPostSubmitErrorCategory(new Error("Execution context was destroyed, most likely because of a navigation.")),
    })).toBe(true);
  });

  it("does not recover timeout, target-closed, unknown, a second destruction, or an expired claim", () => {
    const refused: LoginPostSubmitErrorCategory[] = ["timeout", "target_closed", "unknown"];
    for (const category of refused) expect(loginPostSubmitMayRecover({ ...live, category })).toBe(false);
    expect(loginPostSubmitMayRecover({ ...live, alreadyRecovered: true })).toBe(false);
    expect(loginPostSubmitMayRecover({
      ...live,
      category: loginPostSubmitErrorCategory(namedError("TimeoutError", "navigation timeout")),
    })).toBe(false);
    expect(loginPostSubmitMayRecover({
      ...live,
      category: loginPostSubmitErrorCategory(new Error("Target closed")),
    })).toBe(false);
    expect(loginPostSubmitMayRecover({
      ...live,
      category: loginPostSubmitErrorCategory(new Error("navigation")),
    })).toBe(false);
  });

  it("treats a reached deadline as expired so a recovery wait must not reread or complete", () => {
    expect(loginClaimLive(deadlineAtMs - 1, deadlineAtMs)).toBe(true);
    expect(loginClaimLive(deadlineAtMs, deadlineAtMs)).toBe(false);
    expect(loginClaimLive(deadlineAtMs + 1, deadlineAtMs)).toBe(false);
    expect(loginClaimLive(deadlineAtMs - 1, Number.NaN)).toBe(false);
    expect(loginPostSubmitMayRecover({ ...live, nowMs: deadlineAtMs })).toBe(false);
    expect(loginPostSubmitMayRecover({ ...live, nowMs: deadlineAtMs + 25, deadlineAtMs })).toBe(false);
    expect(loginPostSubmitMayRecover({ ...live, deadlineAtMs: Number.NaN })).toBe(false);
  });
});

describe("login post-submit diagnostics", () => {
  it("keeps a finite stage and strips the reply to 160 chars of the diagnostic charset", () => {
    const stages: readonly LoginPostSubmitStage[] = ["submit", "settle", "evidence", "observe", "auth_save"];
    for (const stage of stages) {
      const diagnostic = loginPostSubmitExceptionDiagnostic("login_submit:no_watch", stage, "unknown", null);
      expect(diagnostic).toBe(`login_submit:no_watch:stage:${stage}:error:unknown`);
      expect(diagnostic).toMatch(DIAGNOSTIC_CHARSET);
    }
    expect(loginPostSubmitExceptionDiagnostic("login_submit:replied:2xx:1:0", "observe", "timeout", "state:unobserved"))
      .toBe("login_submit:replied:2xx:1:0:stage:observe:error:timeout:state:unobserved");
    expect(loginPostSubmitExceptionDiagnostic("login_submit:no_watch", "evidence", "execution_context_destroyed", "evidence:unobserved"))
      .toBe("login_submit:no_watch:stage:evidence:error:execution_context_destroyed:evidence:unobserved");
    expect(loginPostSubmitExceptionDiagnostic("login_submit:no_request:none:0:0", "evidence", "unknown", "evidence:unobserved"))
      .toBe("login_submit:no_request:none:0:0:stage:evidence:error:unknown:evidence:unobserved");
    const hostile = loginPostSubmitExceptionDiagnostic(`Login FAILED!!! ../x ${"A".repeat(400)}\u2028`, "submit", "unknown", "evidence:unobserved");
    expect(hostile).toMatch(DIAGNOSTIC_CHARSET);
    expect(hostile.length).toBeLessThanOrEqual(160);
    expect(hostile.startsWith("oginx")).toBe(true);
    expect(hostile).not.toMatch(/[A-Z/\s.!\u2028|]/u);
    const capped = loginPostSubmitExceptionDiagnostic("a".repeat(500), "evidence", "unknown", "evidence:unobserved", loginPostSubmitBlockerSuffix(["CAPTCHA", "MFA"]));
    expect(capped).toHaveLength(160);
    expect(capped).toMatch(DIAGNOSTIC_CHARSET);
    expect(loginPostSubmitExceptionDiagnostic("login_submit:no_watch", "evidence", "execution_context_destroyed", null, loginPostSubmitBlockerSuffix(["CAPTCHA", "OTHER"])))
      .toBe("login_submit:no_watch:stage:evidence:error:execution_context_destroyed:blocker:captcha");
    expect(boundLoginPostSubmitDiagnostic(`login_submit:no_watch${loginPostSubmitBlockerSuffix(["CAPTCHA"])}`)).toBe("login_submit:no_watch:blocker:captcha");
    expect(boundLoginPostSubmitDiagnostic(`${"!".repeat(159)}login_submit:kept`)).toBe("login_submit:kept");
    expect(boundLoginPostSubmitDiagnostic(`${"!".repeat(159)}:tail`)).toBe("login_submit:unrecorded");
    expect(loginPostSubmitExceptionDiagnostic("!!!", "evidence", "unknown", "evidence:unobserved")).toBe("login_submit:unrecorded");
    const unusual = loginPostSubmitExceptionDiagnostic(
      "login_submit:ok",
      "Evidence STAGE!!" as LoginPostSubmitStage,
      "Unknown/Error" as LoginPostSubmitErrorCategory,
      null,
      ":blocker:CAPTCHA | extra",
    );
    expect(unusual).toBe("login_submit:ok:stage:vidence:error:nknownrror:blocker::extra");
    expect(unusual).toMatch(DIAGNOSTIC_CHARSET);
    expect(unusual.startsWith(":")).toBe(false);
  });

  it("records an http 2xx reply as an observation and does not turn that status into completion", () => {
    expect(loginPostSubmitBlockerSuffix(["MFA"])).toBe(":blocker:otp");
    expect(loginPostSubmitBlockerSuffix(["CAPTCHA", "MFA"])).toBe(":blocker:captcha:blocker:otp");
    expect(loginPostSubmitBlockerSuffix(["OTHER"])).toBe("");
    const replied = loginReplyDiagnostic(observation({
      login: counts({ requests: 1, finished: 1, statusClass: "2XX" }),
    }));
    expect(replied).toBe("login_submit:replied:2xx:1:0");
    expect(replied).toMatch(DIAGNOSTIC_CHARSET);
    expect(replied).not.toContain("completed");
    expect(loginReplyDiagnostic(observation({
      login: counts({ requests: 1, finished: 1, pending: 1, statusClass: "2XX" }),
    }))).toBe("login_submit:reply_pending:2xx:1:0");
    expect(loginReplyDiagnostic(observation({
      login: counts({ requests: 1, failed: 1, statusClass: "4XX" }),
    }))).toBe("login_submit:reply_failed:4xx:1:0");
    expect(loginReplyDiagnostic(observation({
      login: counts(),
      other: counts({ requests: 2, finished: 2, statusClass: "5XX" }),
    }))).toBe("login_submit:uncorrelated_replied:5xx:0:2");
    expect(loginReplyDiagnostic(observation({ login: counts(), navigations: 1 }))).toBe("login_submit:navigated:none:0:0");
    expect(loginReplyDiagnostic(observation({ login: counts() }))).toBe("login_submit:no_request:none:0:0");
    const capped = loginReplyDiagnostic(observation({
      login: counts({ requests: 12, finished: 12, statusClass: "2XX" }),
      other: counts({ requests: 40 }),
    }));
    expect(capped).toBe("login_submit:replied:2xx:9:9");
    expect(capped.length).toBeLessThanOrEqual(160);
    expect(capped).toMatch(DIAGNOSTIC_CHARSET);
    expect(loginClaimLive(0, 1)).toBe(true);
  });
});

describe("login submit-stage navigation token", () => {
  // The runtime's reply segment for one observation (fulfillment-live-browser-runtime.ts replyRef).
  const loginReplyRef = (observed: LoginReplyObservation | null) => observed ? loginReplyDiagnostic(observed) : "login_submit:no_watch";
  const submit = (observed: LoginReplyObservation | null, category: LoginPostSubmitErrorCategory = "timeout") =>
    loginPostSubmitExceptionDiagnostic(loginReplyRef(observed), "submit", category, "evidence:unobserved", "", loginNavigationIndicator(observed));

  it("separates a masked other-request reply by whether a main-frame navigation was observed", () => {
    const other = counts({ requests: 1, finished: 1, statusClass: "2XX" });
    const navigated = observation({ login: counts(), other, navigations: 1 });
    const still = observation({ login: counts(), other, navigations: 0 });
    // Same reply segment: the existing prefix alone cannot tell these apart.
    expect(loginReplyDiagnostic(navigated)).toBe(loginReplyDiagnostic(still));
    expect(submit(navigated)).toBe("login_submit:uncorrelated_replied:2xx:0:1:stage:submit:error:timeout:evidence:unobserved:nav:1");
    expect(submit(still)).toBe("login_submit:uncorrelated_replied:2xx:0:1:stage:submit:error:timeout:evidence:unobserved:nav:0");
    // A correlated login reply and a pending one keep their segment; only the finite token is added, never the count.
    expect(submit(observation({ login: counts({ requests: 1, pending: 1 }), navigations: 7 }))).toBe("login_submit:reply_pending:none:1:0:stage:submit:error:timeout:evidence:unobserved:nav:1");
    expect(submit(observation({ login: counts(), navigations: 3 }), "unknown")).toBe("login_submit:navigated:none:0:0:stage:submit:error:unknown:evidence:unobserved:nav:1");
    expect(submit(observation({ login: counts() }))).toBe("login_submit:no_request:none:0:0:stage:submit:error:timeout:evidence:unobserved:nav:0");
  });

  it("reads unavailable or malformed observations as u", () => {
    expect(submit(null)).toBe("login_submit:no_watch:stage:submit:error:timeout:evidence:unobserved:nav:u");
    expect(loginNavigationIndicator(observation({ login: counts(), navigations: Number.MAX_SAFE_INTEGER }))).toBe("1");
    const throwing = Object.defineProperty({}, "navigations", { get() { throw new Error("FAKE_HOSTILE_GETTER_ONLY"); } });
    for (const malformed of [undefined, null, 1, "1", {}, { navigations: "2" }, { navigations: -1 }, { navigations: 1.5 }, { navigations: Number.NaN },
      { navigations: Number.POSITIVE_INFINITY }, { navigations: 2 ** 60 }, { navigations: null }, throwing]) {
      expect(loginNavigationIndicator(malformed)).toBe("u");
    }
  });

  it("keeps stage, error and evidence complete within the 160-character bound for every source reply segment", () => {
    const states = [
      observation({ login: counts({ requests: 12, finished: 12, statusClass: "2XX" }), other: counts({ requests: 40 }) }),
      observation({ login: counts({ requests: 1, pending: 1 }), other: counts({ requests: 40 }) }),
      observation({ login: counts({ requests: 1, failed: 1, statusClass: "4XX" }) }),
      observation({ login: counts(), other: counts({ requests: 40, pending: 1, statusClass: "5XX" }) }),
      observation({ login: counts(), other: counts({ requests: 40, pending: 1 }), navigations: 1 }),
      observation({ login: counts(), other: counts({ requests: 40, failed: 40 }) }),
      observation({ login: counts(), other: counts({ requests: 9, finished: 9, statusClass: "1XX" }) }),
      observation({ login: counts(), navigations: 2 }),
      observation({ login: counts() }),
      null,
    ];
    const categories: readonly LoginPostSubmitErrorCategory[] = ["execution_context_destroyed", "target_closed", "timeout", "unknown"];
    let longest = 0;
    for (const observed of states) for (const category of categories) {
      const diagnostic = submit(observed, category);
      const unbounded = `${loginReplyRef(observed)}:stage:submit:error:${category}:evidence:unobserved:nav:${loginNavigationIndicator(observed)}`;
      expect(diagnostic).toBe(unbounded);
      expect(diagnostic).toMatch(DIAGNOSTIC_CHARSET);
      expect(diagnostic).toMatch(new RegExp(`:stage:submit:error:${category}:evidence:unobserved:nav:[10u]$`, "u"));
      longest = Math.max(longest, diagnostic.length);
    }
    expect(longest).toBe("login_submit:uncorrelated_reply_pending:none:0:9:stage:submit:error:execution_context_destroyed:evidence:unobserved:nav:1".length);
    expect(longest).toBe(121);
    expect(longest).toBeLessThan(160);
    // A hostile over-long reply is still bounded; the trailing token is the first thing the bound would cut.
    expect(loginPostSubmitExceptionDiagnostic("a".repeat(500), "submit", "timeout", "evidence:unobserved", "", "1")).toHaveLength(160);
  });

  it("leaves every caller that passes no token byte-identical", () => {
    const stages: readonly LoginPostSubmitStage[] = ["submit", "settle", "evidence", "observe", "auth_save"];
    const markers = ["evidence:unobserved", "state:unobserved", null] as const;
    for (const stage of stages) for (const marker of markers) {
      expect(loginPostSubmitExceptionDiagnostic("login_submit:replied:2xx:1:0", stage, "timeout", marker))
        .toBe(loginPostSubmitExceptionDiagnostic("login_submit:replied:2xx:1:0", stage, "timeout", marker, "", null));
      expect(loginPostSubmitExceptionDiagnostic("login_submit:replied:2xx:1:0", stage, "timeout", marker)).not.toContain(":nav:");
    }
    expect(loginPostSubmitExceptionDiagnostic("login_submit:no_watch", "evidence", "execution_context_destroyed", null, loginPostSubmitBlockerSuffix(["CAPTCHA"])))
      .toBe("login_submit:no_watch:stage:evidence:error:execution_context_destroyed:blocker:captcha");
  });
});
