export type SortDirection = "asc" | "desc";

export function normalizeSearchValue(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}

export function matchesSearch(query: string, values: unknown[]) {
  const normalized = normalizeSearchValue(query);
  if (!normalized) return true;
  return values.some((value) => normalizeSearchValue(value).includes(normalized));
}

export function compareText(a: unknown, b: unknown, direction: SortDirection) {
  const result = String(a ?? "").localeCompare(String(b ?? ""), "ru", { numeric: true, sensitivity: "base" });
  return direction === "asc" ? result : -result;
}

export function compareDate(a: unknown, b: unknown, direction: SortDirection) {
  const leftTime = a ? new Date(String(a)).getTime() : 0;
  const rightTime = b ? new Date(String(b)).getTime() : 0;
  const left = Number.isFinite(leftTime) ? leftTime : 0;
  const right = Number.isFinite(rightTime) ? rightTime : 0;
  const result = left - right;
  return direction === "asc" ? result : -result;
}

export function uniqueOptions(values: Array<string | null | undefined>) {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value)))).sort((a, b) =>
    a.localeCompare(b, "ru", { numeric: true, sensitivity: "base" })
  );
}
