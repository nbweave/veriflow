export type EmailVerificationCodeExtraction =
  | { kind: "code"; value: string }
  | { kind: "none" }
  | { kind: "ambiguous" };

/** Pure legacy-compatible parser. Callers must keep the returned value inside
 * a secret-owning runtime and expose only an opaque value reference. */
export function extractEmailVerificationCode(input: string): EmailVerificationCodeExtraction {
  const normalized = input
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\s+/g, " ");
  const keyword = "(?:confirmation|verification|activation|security|confirm|verify|activate|code|код|подтверж)";
  const patterns = [
    new RegExp(`${keyword}[^0-9]{0,80}([0-9]{4,8})(?![0-9])`, "gi"),
    new RegExp(`(?:^|[^0-9])([0-9]{4,8})[^0-9]{0,80}${keyword}`, "gi")
  ];
  const matches = new Set<string>();
  for (const pattern of patterns) for (const match of normalized.matchAll(pattern)) if (match[1]) matches.add(match[1]);
  if (matches.size === 0) return { kind: "none" };
  if (matches.size > 1) return { kind: "ambiguous" };
  return { kind: "code", value: [...matches][0]! };
}
