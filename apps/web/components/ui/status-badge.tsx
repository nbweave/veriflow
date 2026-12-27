import * as React from "react";

import { cn } from "@/lib/utils";

export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral";
export type StatusBadgeSize = "sm" | "default";

const STATUS_TONES: Record<string, StatusTone> = {
  accepted: "success",
  active: "success",
  allowed: "success",
  available: "success",
  completed: "success",
  ok: "success",
  passed: "success",
  ready: "success",
  succeeded: "success",
  success: "success",
  used: "success",
  warning: "warning",
  manual: "warning",
  manual_review: "warning",
  needs_review: "warning",
  insufficient: "warning",
  blocked: "danger",
  broken: "danger",
  error: "danger",
  failed: "danger",
  inactive: "danger",
  missing: "danger",
  rejected: "danger",
  cancelled: "danger",
  pending: "info",
  progress: "info",
  queued: "info",
  reserved: "info",
  retrying: "info",
  running: "info",
  candidate: "neutral",
  unknown: "neutral",
  unverified: "neutral"
};

const TONE_CLASSES: Record<StatusTone, string> = {
  success: "border-emerald-500/20 bg-emerald-500/10 text-emerald-300 before:bg-emerald-400",
  warning: "border-amber-500/20 bg-amber-500/10 text-amber-200 before:bg-amber-400",
  danger: "border-red-500/20 bg-red-500/10 text-red-300 before:bg-red-400",
  info: "border-sky-500/20 bg-sky-500/10 text-sky-200 before:bg-sky-400",
  neutral: "border-border bg-muted text-muted-foreground before:bg-muted-foreground"
};

export interface StatusBadgeProps extends Omit<React.ComponentProps<"span">, "children"> {
  label: React.ReactNode;
  size?: StatusBadgeSize;
  status?: string | null;
  tone?: StatusTone;
}

export function getStatusTone(status?: string | null): StatusTone {
  return STATUS_TONES[String(status ?? "unknown").trim().toLowerCase()] ?? "neutral";
}

export function StatusBadge({ className, label, size = "default", status, tone, title, ...props }: StatusBadgeProps) {
  const resolvedTone = tone ?? getStatusTone(status);
  const plainLabel = typeof label === "string" ? label : undefined;

  return (
    <span
      data-slot="status-badge"
      data-tone={resolvedTone}
      title={title ?? plainLabel}
      className={cn(
        "inline-flex max-w-48 shrink-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-full border px-2.5 text-xs font-medium leading-none before:block before:size-1.5 before:shrink-0 before:rounded-full",
        size === "default" ? "h-6" : "h-5 px-2 text-[11px]",
        TONE_CLASSES[resolvedTone],
        className
      )}
      {...props}
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

export { STATUS_TONES };
