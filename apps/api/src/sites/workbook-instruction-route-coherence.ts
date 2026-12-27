export function hasCoherentExactWorkbookInstruction(evidenceInput: unknown, recipeInput: unknown) {
  const evidence = record(evidenceInput);
  const recipe = record(recipeInput);
  if (!evidence || !recipe) return false;
  if (evidence.actionable !== true || evidence.exactRouteReady !== true) return false;
  if (typeof evidence.confidence !== "number" || evidence.confidence < 0.75) return false;
  if (stringArray(evidence.blockers).length > 0) return false;
  if (!String(recipe.fingerprint ?? "").startsWith("workbook_instruction:")) return false;

  const evidenceRegistration = normalizedSet(stringArray(evidence.registrationUrls));
  const recipeRegistration = normalizedSet(stringArray(recipe.registrationUrls));
  if (evidence.noRegistration !== true && !setsOverlap(evidenceRegistration, recipeRegistration)) return false;

  const evidenceDestination = normalizedSet([
    ...stringArray(evidence.editUrls),
    ...stringArray(evidence.contentSubmitUrls)
  ]);
  const recipeDestination = normalizedSet([
    ...stringArray(recipe.editUrls),
    ...stringArray(recipe.contentSubmitUrls),
    ...stringArray(recipe.submitUrls)
  ]);
  return setsOverlap(evidenceDestination, recipeDestination);
}

export function hasSelfContainedExactWorkbookRecipe(recipeInput: unknown) {
  const recipe = record(recipeInput);
  if (!recipe || recipe.exactRouteReady !== true) return false;
  if (!String(recipe.fingerprint ?? "").startsWith("workbook_instruction:")) return false;
  if (typeof recipe.confidence !== "number" || recipe.confidence < 0.75) return false;
  const registration = stringArray(recipe.registrationUrls);
  const destination = [recipe.editUrls, recipe.contentSubmitUrls, recipe.submitUrls].flatMap(stringArray);
  return registration.length > 0 && destination.length > 0;
}

function normalizedSet(values: string[]) {
  return new Set(values.map(normalizedRoute).filter(Boolean));
}

function setsOverlap(left: Set<string>, right: Set<string>) {
  return [...left].some((value) => right.has(value));
}

function normalizedRoute(input: string) {
  try {
    const url = new URL(input);
    url.hash = "";
    if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString();
  } catch {
    return input.trim().replace(/\/+$/, "");
  }
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}
