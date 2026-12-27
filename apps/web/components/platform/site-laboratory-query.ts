import type { LaboratoryResponse, SiteStateFilter } from "./site-laboratory-model";

export interface LaboratoryQuery {
  offset: number;
  search: string;
  stateFilter: SiteStateFilter;
}

export interface LaboratoryQueryState {
  data: LaboratoryResponse | null;
  loading: boolean;
  error: string | null;
}

/** Owns reads only. It neither derives eligibility nor starts or cancels work. */
export function createLaboratoryQuery(
  fetchPage: (path: string) => Promise<LaboratoryResponse>,
  publish: (state: LaboratoryQueryState) => void,
  reportError: (message: string | null) => void,
) {
  let active: LaboratoryQuery | null = null;
  let revision = 0;
  let state: LaboratoryQueryState = { data: null, loading: true, error: null };
  const update = (next: LaboratoryQueryState) => { state = next; publish(next); };

  // A stable refresh reads the current committed query, not the query captured
  // by a mutation handler before its await. Debounce cleanup also revokes reads.
  const refresh = async () => {
    const query = active;
    if (!query) return;
    const request = ++revision;
    reportError(null);
    update({ ...state, loading: true, error: null });
    const current = () => active === query && revision === request;
    try {
      const params = new URLSearchParams({ limit: "50", offset: String(query.offset) });
      if (query.search.trim()) params.set("search", query.search.trim());
      if (query.stateFilter !== "ALL") params.set("state", query.stateFilter);
      const data = await fetchPage(`/site-laboratory?${params}`);
      if (current()) update({ data, loading: false, error: null });
    } catch (requestError) {
      if (!current()) return;
      const message = requestError instanceof Error ? requestError.message : "Не удалось загрузить площадки";
      reportError(message);
      update({ ...state, loading: false, error: message });
    }
  };

  return {
    refresh,
    activate(query: LaboratoryQuery) {
      // Copy the scalar query: callers cannot mutate the scope of an in-flight read.
      const scope = { ...query };
      active = scope;
      ++revision;
      update({ ...state, loading: true, error: null });
      return () => {
        if (active === scope) { active = null; ++revision; }
      };
    },
  };
}
