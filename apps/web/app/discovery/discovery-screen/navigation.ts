import { parseDiscoveryTab, type DiscoveryTab } from "../discovery-view-model";

export const SELECTED_RUN_STORAGE_KEY = "veriflow_discovery_selected_run";

export function readDiscoveryLocation(href: string) {
  const url = new URL(href);
  return { tab: parseDiscoveryTab(url.searchParams.get("tab")), runId: url.searchParams.get("run") };
}

export function discoveryLocation(href: string, tab: DiscoveryTab, runId: string | null) {
  const url = new URL(href);
  if (tab === "candidates") url.searchParams.delete("tab");
  else url.searchParams.set("tab", tab);
  if (runId) url.searchParams.set("run", runId);
  else url.searchParams.delete("run");
  return `${url.pathname}${url.search}${url.hash}`;
}

export function readRunPreference(read: (key: string) => string | null) {
  try { return read(SELECTED_RUN_STORAGE_KEY); }
  catch { return null; } // Optional browser storage must not turn a successful API read into an error.
}

export function writeRunPreference(runId: string | null, write: (key: string, value: string | null) => void) {
  try { write(SELECTED_RUN_STORAGE_KEY, runId); }
  catch { /* Selection remains in React and the URL when browser storage is denied/full. */ }
}
