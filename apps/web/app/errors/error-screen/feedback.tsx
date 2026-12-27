export interface OperationState {
  status: "pending" | "success" | "error";
  message: string;
}

export function OperationFeedback({ state, label }: { state?: OperationState; label: string }) {
  if (!state) return null;
  return <div className="helper-text" role={state.status === "error" ? "alert" : "status"} aria-label={label}>{state.message}</div>;
}
