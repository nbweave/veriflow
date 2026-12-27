"use client";

import { cloneElement, isValidElement, useId } from "react";
import type { ReactNode } from "react";
import { Loader2, RefreshCcw } from "lucide-react";

export function Field({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  const generatedId = useId();
  const isDirectControl = isValidElement<{ id?: string }>(children) && typeof children.type === "string" && ["input", "select", "textarea"].includes(children.type);
  const controlId = isDirectControl ? children.props.id ?? generatedId : undefined;
  const control = isDirectControl ? cloneElement(children, { id: controlId }) : children;
  return <div className={`field ${className}`.trim()}><label htmlFor={controlId}>{label}</label>{control}</div>;
}
export function ResourcePlaceholder({ label }: { label: string }) {
  return <div className="discovery-resource-state" role="status"><Loader2 className="discovery-spin" size={18} /><span>{label}</span></div>;
}
export function ResourceError({ message, onRetry }: { message?: string; onRetry?: () => void }) {
  return <div className="discovery-resource-state is-error" role="alert"><div><strong>Не удалось загрузить данные</strong><p>{message}</p></div>{onRetry ? <button className="btn" type="button" onClick={onRetry}><RefreshCcw size={14} />Повторить</button> : null}</div>;
}
export function EmptyState({ title, text }: { title: string; text: string }) {
  return <div className="discovery-empty-state"><strong>{title}</strong><p>{text}</p></div>;
}
export function InlineError({ title, message }: { title: string; message: string }) {
  return <div className="discovery-source-errors" role="alert"><strong>{title}</strong><p>{message}</p></div>;
}
export function ModalError({ message }: { message: string }) {
  return <div className="discovery-modal-error" role="alert">{message}</div>;
}
