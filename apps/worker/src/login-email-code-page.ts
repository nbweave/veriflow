import type { StructuredPageState } from "@veriflow/shared";

/**
 * Positive recognition of an "enter the code we emailed you" page, read only from an already-extracted
 * StructuredPageState. Pure: no DOM, no I/O.
 *
 * CODE_PAGE means the page holds at least one enabled EMAIL_VERIFICATION_CODE control that sits either in a
 * VERIFICATION surface or loose (surfaceId null). Every control in a StructuredPageState was visible when it was
 * extracted, so "visible" is implied. Code controls inside LOGIN/REGISTRATION/other surfaces are ignored: a login form
 * that also asks for a code carries the MFA surface blocker, which already stops it.
 *
 * Callers may fill only when `ambiguous` is false, i.e. exactly one VERIFICATION surface, no loose code control,
 * exactly one FILL action for EMAIL_VERIFICATION_CODE and exactly one EMAIL_VERIFICATION_SUBMIT in that surface.
 */
export type LoginEmailCodePageRecognition =
  | Readonly<{ kind: "CODE_PAGE"; surfaceId: string | null; formFingerprint: string | null; codeActionIds: readonly string[]; submitActionIds: readonly string[]; ambiguous: boolean }>
  | Readonly<{ kind: "NONE" }>;

export function recognizeLoginEmailCodePage(state: StructuredPageState): LoginEmailCodePageRecognition {
  const verificationSurfaces = new Map(state.surfaces.filter((surface) => surface.role === "VERIFICATION").map((surface) => [surface.surfaceId, surface]));
  const codeControls = state.controls.filter((control) => control.semanticRole === "EMAIL_VERIFICATION_CODE" && !control.disabled
    && (control.surfaceId === null || verificationSurfaces.has(control.surfaceId)));
  if (codeControls.length === 0) return { kind: "NONE" };

  const looseCode = codeControls.some((control) => control.surfaceId === null);
  const surfaceIds = [...new Set(codeControls.flatMap((control) => control.surfaceId === null ? [] : [control.surfaceId]))];
  const surface = surfaceIds.length === 1 ? verificationSurfaces.get(surfaceIds[0]!)! : null;
  if (!surface) return { kind: "CODE_PAGE", surfaceId: null, formFingerprint: null, codeActionIds: [], submitActionIds: [], ambiguous: true };

  const controlSurface = new Map(state.controls.map((control) => [control.controlId, control.surfaceId]));
  const inSurface = (action: StructuredPageState["actions"][number]) => action.controlId !== null && controlSurface.get(action.controlId) === surface.surfaceId;
  const codeActionIds = state.actions.filter((action) => action.tool === "FILL" && action.valueRef === "EMAIL_VERIFICATION_CODE" && inSurface(action)).map((action) => action.actionId);
  const submitActionIds = state.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT" && inSurface(action)).map((action) => action.actionId);
  return {
    kind: "CODE_PAGE",
    surfaceId: surface.surfaceId,
    formFingerprint: surface.formFingerprint,
    codeActionIds,
    submitActionIds,
    ambiguous: looseCode || codeActionIds.length !== 1 || submitActionIds.length !== 1,
  };
}
