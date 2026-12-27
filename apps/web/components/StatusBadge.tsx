import { formatStatus } from "../lib/format";

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";
export type StatusSize = "sm" | "md";

export function StatusBadge({
  status,
  label,
  tone,
  size = "md",
  title
}: {
  status?: string | null;
  label?: string;
  tone?: StatusTone;
  size?: StatusSize;
  title?: string;
}) {
  const value = status ?? "unknown";
  const resolvedTone = tone ?? statusTone(value);
  const text = label ?? formatStatus(value);

  return (
    <span className={`badge ${resolvedTone} badge-${size}`} title={title ?? text} data-status={value}>
      <span className="badge-dot" aria-hidden="true" />
      <span className="badge-label">{text}</span>
    </span>
  );
}

const STATUS_TONES: Record<string, StatusTone> = {
  active: "success",
  active_candidate: "success",
  accepted: "success",
  ahrefs_checked: "success",
  allowed: "success",
  available: "success",
  completed: "success",
  ok: "success",
  passed: "success",
  placement_succeeded: "success",
  intake_created: "success",
  promoted: "success",
  ready: "success",
  ready_no_captcha: "success",
  registered: "success",
  succeeded: "success",
  success: "success",
  test_ready: "success",
  technical_passed: "success",
  used: "success",
  public_dofollow: "success",

  queued: "info",
  found: "info",
  reserved: "info",
  retrying: "info",
  running: "info",
  testing: "info",
  planned: "info",
  public_nofollow: "info",

  insufficient_sites: "warning",
  duplicate: "warning",
  manual: "warning",
  manual_retry: "warning",
  manual_review: "warning",
  captcha_review: "warning",
  deferred: "warning",
  needs_browser_check: "warning",
  ready_with_captcha: "warning",
  needs_registration_mapping: "warning",
  needs_authenticated_mapping: "warning",
  observing: "warning",
  pending_ahrefs: "warning",
  paused: "warning",
  review: "warning",
  warning: "warning",

  blocker: "danger",
  blocked: "danger",
  blocked_for_project: "danger",
  broken: "danger",
  cancelled: "danger",
  disabled: "danger",
  excluded: "danger",
  failed: "danger",
  registration_failed: "danger",
  placement_failed_network: "danger",
  placement_failed_other: "danger",
  placement_failed_selector: "danger",
  placement_failed_timeout: "danger",
  placement_failed_validation: "danger",
  placement_login_failed: "danger",
  inactive: "danger",
  invalid: "danger",
  index_rejected: "danger",
  policy_block: "danger",
  reject: "danger",
  rejected: "danger",
  technical_rejected: "danger",
  stopped: "danger"
};

export function statusTone(value: string): StatusTone {
  return STATUS_TONES[value.toLowerCase()] ?? "neutral";
}
