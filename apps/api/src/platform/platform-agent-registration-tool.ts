import { createHash } from "node:crypto";
import {
  type AgentAuthAdjudication,
  type AgentLoginSessionDelta,
  type AgentObservation,
} from "./platform-agent-workflow";

export function agentAccountUsername(
  domain: string,
  emailAccountId: string,
  generation = 0,
) {
  const base = `veriflow${createHash("sha256")
    .update(`${domain}|${emailAccountId}`)
    .digest("hex")
    .slice(0, 10)}`;
  return generation > 0 ? `${base}-${generation + 1}` : base;
}

export function adjudicateCleanLoginEvidence(input: {
  observation: AgentObservation;
  loginAttempts: number;
  initialCookieCount: number;
  sessionDelta?: AgentLoginSessionDelta;
  settlementObservations?: number;
}): AgentAuthAdjudication {
  const { observation, sessionDelta } = input;
  const text = [...observation.validationErrors, ...observation.relevantText].join(" ");
  const blockers = [...new Set([
    ...(observation.pageBlockers ?? []),
    ...observation.forms.flatMap((form) => form.blockers ?? []),
  ])];
  const loginSubmitDispatched =
    input.loginAttempts >= 1 && input.loginAttempts <= 2 && Boolean(sessionDelta);
  const freshContext =
    input.initialCookieCount === 0 && sessionDelta?.freshContext === true;
  const sessionChanged = sessionDelta?.sameHostCookieStateChanged === true;
  const strongSignals = [
    ...(sessionChanged ? ["FRESH_SAME_HOST_SESSION_DELTA"] : []),
    ...(observation.authEvidence.some((value) =>
      /^(?:logout|sign out)$/iu.test(value.trim())
    ) ? ["EXPLICIT_LOGOUT_CONTROL"] : []),
    ...(observation.authEvidence.some((value) =>
      /^(?:account-menu|account-control)$/iu.test(value.trim())
    ) ? ["AUTHENTICATED_ACCOUNT_CONTROL"] : []),
  ];
  const activeLogin =
    observation.activeBusinessForm?.semanticRole === "LOGIN"
    || observation.forms.some((form) => form.semanticRole === "LOGIN");
  const supportingSignals = [
    ...(!activeLogin ? ["LOGIN_FORM_DISAPPEARED"] : []),
    ...(sessionDelta && sessionDelta.previousPath !== sessionDelta.resultingPath
      ? ["URL_LEFT_LOGIN_PATH"]
      : []),
    ...(observation.pageType === "PROFILE" ? ["AUTHENTICATED_PAGE_ROLE"] : []),
    ...(observation.authEvidence.some((value) =>
      /^(?:profile|dashboard)$/iu.test(value.trim())
    ) ? ["PROFILE_OR_DASHBOARD_MARKER"] : []),
  ];

  let verdict: AgentAuthAdjudication["verdict"];
  if (
    /\b(?:invalid|incorrect|wrong)\b.*\b(?:credential|password|login|email|username)\b|\b(?:credential|password|login)\b.*\b(?:invalid|incorrect|wrong)\b/iu
      .test(text)
  ) {
    verdict = "LOGIN_INVALID_CREDENTIALS";
  } else if (blockers.some((blocker) => ["CAPTCHA", "MFA", "PHONE"].includes(blocker))) {
    verdict = "LOGIN_CHALLENGE_REQUIRED";
  } else if (!freshContext) {
    verdict = input.initialCookieCount === 0
      ? "LOGIN_SESSION_NOT_ESTABLISHED"
      : "CLEAN_LOGIN_CONTEXT_NOT_FRESH";
  } else if (!loginSubmitDispatched || !sessionChanged) {
    verdict = activeLogin
      ? "LOGIN_SESSION_NOT_ESTABLISHED"
      : "LOGIN_AUTH_EVIDENCE_INSUFFICIENT";
  } else if (
    strongSignals.some((signal) => signal !== "FRESH_SAME_HOST_SESSION_DELTA")
    || (!activeLogin
      && (observation.pageType === "PROFILE"
        || supportingSignals.includes("PROFILE_OR_DASHBOARD_MARKER")))
  ) {
    verdict = "CLEAN_LOGIN_VERIFIED";
  } else {
    verdict = "LOGIN_AUTH_EVIDENCE_INSUFFICIENT";
  }

  const url = new URL(observation.currentUrl);
  return {
    loginSubmitDispatched,
    freshContext,
    resultingUrl: `${url.origin}${url.pathname}`,
    pageType: observation.pageType,
    strongSignals,
    supportingSignals,
    sessionDelta: sessionChanged,
    settlementObservations: input.settlementObservations ?? 0,
    verdict,
  };
}

export { materializeAgentValidationFacts } from "./platform-agent-workflow";
