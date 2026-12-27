/**
 * A registration probe is deliberately narrower than a placement smoke test.
 * It may create and confirm an account, but it must never write a target URL,
 * save a profile, or submit content.  Its only output is authenticated DOM
 * evidence for building a site-specific placement scenario.
 */
export {
  REGISTRATION_PROBE_TARGET_URL,
  buildRegistrationProbeSchema,
  buildRegistrationProbeSchemaFromAnalysis,
  isNodebbPreSubmitMarkerRetry,
  isSortableBoardActivationResendHiddenMarkerRetry
} from "./registration-probe-schema";
