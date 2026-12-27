export function registrationProbeRequiresCaptcha(candidate: {
  analysis: unknown;
  site: { requiresCaptcha?: boolean } | null;
}) {
  if (candidate.site?.requiresCaptcha) return true;
  const analysis = record(candidate.analysis);
  const registrationMap = record(analysis?.registrationMap);
  // MyBB exposes its image challenge only after the non-mutating agreement
  // page. The exact contract is the evidence for the upcoming challenge, so
  // paid-provider admission must be decided before that bounded transition.
  if (record(registrationMap?.extendedRegistration)?.kind === "mybb_standard_image_captcha_v1") return true;
  // phpBB3 visual-confirmation pages expose a "refresh captcha" submit-like
  // control even when the main submit is stable. Treat that as a CAPTCHA
  // contract so image solving never runs without explicit paid-provider opt-in.
  if (record(registrationMap?.submit)?.selector === "input[name='refresh_vc']") return true;
  const previousProbe = record(analysis?.registrationProbe);
  if (previousProbe?.status === "failed" && previousProbe?.errorType === "captcha") return true;
  const blockers = Array.isArray(registrationMap?.blockers) ? registrationMap.blockers : [];
  if (blockers.some((blocker) => record(blocker)?.type === "captcha")) return true;
  const capabilities = record(analysis?.capabilities);
  return capabilities?.captchaDetected === true || capabilities?.botChallengeDetected === true;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
