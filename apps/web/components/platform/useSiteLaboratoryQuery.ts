"use client";

import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "../../lib/api";
import { parseLaboratoryResponse } from "./site-laboratory-response";
import { createLaboratoryQuery, type LaboratoryQuery, type LaboratoryQueryState } from "./site-laboratory-query";

export function useSiteLaboratoryQuery(query: LaboratoryQuery, reportError: (message: string | null) => void) {
  const [state, setState] = useState<LaboratoryQueryState>({ data: null, loading: true, error: null });
  const owner = useMemo(() => createLaboratoryQuery(
    async (path) => parseLaboratoryResponse(await apiFetch<unknown>(path)), setState, reportError,
  ), [reportError]);
  const { offset, search, stateFilter } = query;

  useEffect(() => {
    const deactivate = owner.activate({ offset, search, stateFilter });
    const timer = window.setTimeout(() => void owner.refresh(), 300);
    return () => { window.clearTimeout(timer); deactivate(); };
  }, [owner, offset, search, stateFilter]);

  return { ...state, refresh: owner.refresh };
}
