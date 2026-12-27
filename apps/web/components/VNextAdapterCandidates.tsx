"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";

type Candidate = {
  adapterVersionId: string;
  adapterStatus: string;
  state: "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "REVOKED" | "INVALID";
  domain: string | null;
  version: number;
  createdAt: string;
  hasBinding: boolean;
  approval: { reason: string; approvedAt: string; revokedAt: string | null; revocationReason: string | null } | null;
};

type CandidateDetail = Candidate & {
  contract: unknown;
  sourceRunId: string | null;
  candidateTrace: { id: string; sequence: number; payload: unknown; createdAt: string } | null;
  evidence: Array<{ id: string; publicUrl: string; finalUrl?: string | null; httpStatus?: number | null; verificationStatus: string; matchedAssertions?: unknown; checkedAt: string }>;
};

type CurrentUser = { role: "admin" | "operator" | "viewer" };

export function VNextAdapterCandidates() {
  const [items, setItems] = useState<Candidate[]>([]);
  const [selected, setSelected] = useState<CandidateDetail | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [canDecide, setCanDecide] = useState(false);
  const refresh = async () => setItems(await apiFetch<Candidate[]>("/vnext-adapter-registry"));

  useEffect(() => {
    void Promise.all([refresh(), apiFetch<CurrentUser>("/auth/me").then((user) => setCanDecide(user.role !== "viewer"))])
      .catch((cause) => setError(cause instanceof Error ? cause.message : "Не удалось загрузить adapter candidates"));
  }, []);

  const inspect = async (adapterVersionId: string) => {
    try { setSelected(await apiFetch<CandidateDetail>(`/vnext-adapter-registry/${adapterVersionId}`)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось открыть candidate"); }
  };
  const decide = async (action: "approve" | "reject" | "revoke") => {
    if (!selected || reason.trim().length < 3) return;
    try {
      const updated = await apiFetch<CandidateDetail>(`/vnext-adapter-registry/${selected.adapterVersionId}/${action}`, { method: "POST", body: JSON.stringify({ reason: reason.trim() }) });
      setSelected(updated); setReason(""); await refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Решение не сохранено"); }
  };

  return <section className="card">
    <h2>VNext adapter candidates — operator approval</h2>
    <p>Candidate не участвует в routing, пока оператор явно не подтвердит связанную версию.</p>
    {error ? <p className="error-message">{error}</p> : null}
    <div className="table-wrap"><table><thead><tr><th>Domain</th><th>Version</th><th>State</th><th>Binding</th><th>Created</th><th /></tr></thead><tbody>
      {items.map((item) => <tr key={item.adapterVersionId}><td>{item.domain ?? "—"}</td><td>{item.version}</td><td>{item.state}</td><td>{item.hasBinding ? "yes" : "no"}</td><td>{new Date(item.createdAt).toLocaleString()}</td><td><button onClick={() => void inspect(item.adapterVersionId)}>Inspect</button></td></tr>)}
    </tbody></table></div>
    {!items.length ? <p className="empty-state">Adapter candidates отсутствуют.</p> : null}
    {selected ? <article>
      <h3>{selected.domain ?? selected.adapterVersionId}</h3>
      <p>State: <strong>{selected.state}</strong> · version <code>{selected.adapterVersionId}</code></p>
      <p>Source run: <code>{selected.sourceRunId ?? "missing"}</code></p>
      {selected.evidence.map((item) => <div key={item.id}>
        <a href={item.publicUrl} target="_blank" rel="noreferrer">{item.finalUrl ?? item.publicUrl}</a>
        {` · ${item.verificationStatus} · HTTP ${item.httpStatus ?? "—"} · ${new Date(item.checkedAt).toLocaleString()}`}
        <details><summary>Verification assertions</summary><pre>{JSON.stringify(item.matchedAssertions ?? null, null, 2)}</pre></details>
      </div>)}
      {!selected.evidence.length ? <p className="error-message">Verified public evidence отсутствует.</p> : null}
      <details><summary>Canonical candidate trace</summary><pre>{JSON.stringify(selected.candidateTrace?.payload ?? null, null, 2)}</pre></details>
      <details><summary>Semantic contract</summary><pre>{JSON.stringify(selected.contract, null, 2)}</pre></details>
      {canDecide ? <>
        <label>Причина решения <input value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} /></label>
        {selected.state === "PENDING_REVIEW" ? <><button disabled={reason.trim().length < 3} onClick={() => void decide("approve")}>Approve</button><button disabled={reason.trim().length < 3} onClick={() => void decide("reject")}>Reject</button></> : null}
        {selected.state === "APPROVED" ? <button disabled={reason.trim().length < 3} onClick={() => void decide("revoke")}>Revoke</button> : null}
      </> : <p>Роль viewer может только проверять evidence и contract.</p>}
    </article> : null}
  </section>;
}
