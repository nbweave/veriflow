export interface ErrorRecord {
  id: string;
  stage: string;
  message: string;
  type: string;
  screenshotPath?: string | null;
  tracePath?: string | null;
  logPath?: string | null;
  diagnosticClass?: string | null;
  repairRecommendation?: string | null;
  repairRecommendationReason?: string | null;
  diagnosticsSource?: string | null;
  diagnosedAt?: string | null;
  context?: Record<string, unknown> | null;
  createdAt: string;
  project?: { number: string } | null;
  site?: { domain: string } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Validate the fields consumed as text by this screen. Do not coerce, filter
// rows, reorder, or reject additional producer fields (including arbitrary JSON
// context). Prisma's optional project/site relations remain optional here.
export function parseErrorRecords(value: unknown): ErrorRecord[] {
  const ids = new Set<string>();
  const valid = Array.isArray(value) && value.every((row: unknown) => {
    if (!isRecord(row)) return false;
    if (!["id", "stage", "message", "type", "createdAt"].every((key) => typeof row[key] === "string")) return false;
    const id = row.id as string;
    if (ids.has(id)) return false;
    ids.add(id);
    if (!["screenshotPath", "tracePath", "logPath", "diagnosticClass", "repairRecommendation", "repairRecommendationReason", "diagnosticsSource", "diagnosedAt"]
      .every((key) => row[key] == null || typeof row[key] === "string")) return false;
    if (row.project != null && (!isRecord(row.project) || typeof row.project.number !== "string")) return false;
    if (row.site != null && (!isRecord(row.site) || typeof row.site.domain !== "string")) return false;
    return true;
  });
  if (!valid) throw new Error("Некорректный ответ списка ошибок");
  return value as ErrorRecord[];
}
