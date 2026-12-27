"use client";

import { getToken } from "../../../lib/api";

/** Browser download mechanics only; report generation remains an explicit POST. */
export async function downloadProjectFile(path: string, filename: string, failure: string, current: () => boolean) {
  const token = getToken();
  const response = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!response.ok) throw new Error(failure);
  const blob = await response.blob();
  if (!current()) return;
  const href = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = href;
    link.download = filename;
    link.click();
  } finally { URL.revokeObjectURL(href); }
}
