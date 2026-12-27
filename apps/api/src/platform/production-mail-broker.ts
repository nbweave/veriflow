import { randomUUID } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import { mailboxVerificationArtifactId } from "@veriflow/shared";
// Served-path compatibility (port-map-11 barrelReExportsRequired): the Family 11 falsifier suites import the artifact
// id helper from this module, where the served build defined it; main moved it to @veriflow/shared.
export { mailboxVerificationArtifactId };
import type { ActivationMailReservationBinding, MailBroker, MailboxReservation, MailVerificationWaitInput, VerificationResult } from "./platform-mail-broker";
export type { ActivationMailReservationBinding };
import { attachMailWaitDiagnostic, mailWaitDiagnostic, mailWaitDiagnosticOf, mailWaitHealthReason, refusalMailWaitDiagnostic, toMailWaitDiagnostic, type MailWaitDiagnostic, type MailWaitReason } from "../worker/mail-wait-diagnostic";

export interface ProductionMailbox { id: string; recipient: string; provider?: string | null }
/** The one reservation a mail wait polls through (LEAD DECISIONS D2): the verification resource context's own
 * RegistrationMailReservationLifecycle, its site domain and its allowed link hosts. The backend classifies with this
 * domain and refuses EMAIL_VERIFICATION_RESERVATION_INVALID when the lifecycle is not usable; it never falls back to
 * "the mailbox's newest ACTIVE lifecycle". */
export type MailReservationBinding = Readonly<{ lifecycleId: string; domain: string; allowedHosts: readonly string[] }>;
/** One bounded backend poll. `reservation` binds it to its own reservation; without one the production backend
 * refuses to poll. `strictCandidateRules` (vNext candidate route only) selects the candidate-route classification:
 * a single candidate, mailbox noise as "no message yet", no same-site unwrapping, evidenced links only.
 * `binding` (Item 11, an owner-authorized activation only) is the activation's own lifecycle and domain. Exactly one of
 * `reservation` and `binding` is present: the production backend refuses both or neither before any lookup. */
export type ImapActivationWaitInput = { mailbox: ProductionMailbox; since: Date; timeoutMs: number; reservation?: MailReservationBinding; binding?: ActivationMailReservationBinding; strictCandidateRules?: boolean };
/** This is a thin boundary around the existing IMAP activation subsystem. The
 * backend owns the mailbox secret and never returns an email body. */
export interface ImapActivationBackend {
  reserve(input: { runId: string; siteId: string }): Promise<ProductionMailbox>;
  waitForVerification?(input: ImapActivationWaitInput): Promise<
    | { kind: "link"; url: string; recipient: string; receivedAt: Date }
    | { kind: "otp"; otp: string; recipient: string; receivedAt: Date }
    | { kind: "timeout"; reason?: string; diagnostic?: MailWaitDiagnostic }
    | null
  >;
  waitForMagicLink(input: ImapActivationWaitInput): Promise<{ url: string; recipient: string; receivedAt: Date } | null>;
  waitForOtp?(input: ImapActivationWaitInput): Promise<{ otp: string; recipient: string; receivedAt: Date } | null>;
  release(input: { mailbox: ProductionMailbox; outcome: "success" | "timeout" | "failed" }): Promise<void>;
  recordHealth?(input: { mailbox: ProductionMailbox; healthy: boolean; reason?: string }): Promise<void>;
  validateRedirect(input: { url: string; allowedHosts: string[] }): Promise<boolean>;
}

/** `activationBinding` (Item 11): set only by a restore that carries an activation's binding; forwarded to the backend. */
type Reservation = MailboxReservation & { mailbox: ProductionMailbox; since: Date; allowedHosts: string[]; activationBinding?: ActivationMailReservationBinding };

export class ProductionMailBroker implements MailBroker {
  private readonly reservations = new Map<string, Reservation>();
  private readonly artifacts = new Map<string, { runId: string; consumed: boolean }>();
  constructor(private readonly backend: ImapActivationBackend, private readonly allowedHostsForSite: (siteId: string) => Promise<string[]>, private readonly now: () => Date = () => new Date()) {}

  async reserveMailbox(input: { runId: string; siteId: string }): Promise<MailboxReservation> {
    const mailbox = await this.backend.reserve(input); const allowedHosts = await this.allowedHostsForSite(input.siteId);
    if (!mailbox.recipient || !allowedHosts.length) throw new Error("mailbox_or_allowed_hosts_invalid");
    const reservation: Reservation = { id: randomUUID(), ...input, recipient: mailbox.recipient, mailbox, since: this.now(), allowedHosts };
    this.reservations.set(reservation.id, reservation); return reservation;
  }
  async waitForVerification(input: MailVerificationWaitInput): Promise<VerificationResult> {
    const stored = this.reservation(input); if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new Error("mail_timeout_invalid");
    // The wait's own reservation binding (D2) narrows the in-process reservation; it never widens it.
    const reservation = waitBinding(stored, input);
    // Item 11: an activation-restored reservation forwards its binding as stored. The broker never chooses between it and
    // the wait's own binding: the backend refuses a poll carrying both or neither, before any lookup.
    const poll = { mailbox: reservation.mailbox, since: reservation.since, timeoutMs: input.timeoutMs, ...(reservation.binding ? { reservation: reservation.binding } : {}), ...(reservation.activationBinding ? { binding: reservation.activationBinding } : {}), ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}) };
    try {
      if (this.backend.waitForVerification) {
        const result = await this.backend.waitForVerification(poll);
        if (result?.kind === "timeout") {
          await this.backend.recordHealth?.({ mailbox: reservation.mailbox, healthy: true });
          // W3/F6: the backend's diagnostic is validated against the allowlist again here; `reason` is unchanged.
          return { kind: "timeout", reason: safeTimeoutReason(result.reason), ...(result.diagnostic !== undefined ? { diagnostic: toMailWaitDiagnostic(result.diagnostic) } : {}) };
        }
        if (result) {
          // A found link or code that fails its binding is refused at BIND, with what the read demonstrated.
          const evidence = mailWaitDiagnosticOf(result)?.evidence ?? { attempted: true };
          const found = result.kind === "link" ? "LINK" : "CODE";
          const refused = (error: unknown) => attachMailWaitDiagnostic(error, mailWaitDiagnostic(found, "BIND", bindRefusalReason(error), evidence));
          try { this.assertFreshRecipient(result, reservation); } catch (error) { throw refused(error); }
          // Returned, not awaited, exactly as before: a link refusal still bypasses the health record below.
          if (result.kind === "link") return this.artifact(input.runId, result.url, reservation.allowedHosts).catch((error: unknown) => { throw refused(error); });
          if (/^\d{4,12}$/.test(result.otp)) return this.otpArtifact(input.runId, result.otp);
          await this.backend.recordHealth?.({ mailbox: reservation.mailbox, healthy: true });
          return { kind: "timeout", diagnostic: mailWaitDiagnostic("CODE", "BIND", "ARTIFACT_REJECTED", evidence) };
        }
        await this.backend.recordHealth?.({ mailbox: reservation.mailbox, healthy: true }); return { kind: "timeout" };
      }
      const link = await this.backend.waitForMagicLink(poll);
      if (link) { this.assertFreshRecipient(link, reservation); return this.artifact(input.runId, link.url, reservation.allowedHosts); }
      const otp = await this.backend.waitForOtp?.(poll);
      if (otp) { this.assertFreshRecipient(otp, reservation); if (/^\d{4,12}$/.test(otp.otp)) return this.otpArtifact(input.runId, otp.otp); }
      await this.backend.recordHealth?.({ mailbox: reservation.mailbox, healthy: true }); return { kind: "timeout" };
    } catch (error) {
      // F5: the health reason is the finite `<resultKind>:<stage>:<reason>`, never a fragment of the error message.
      await this.backend.recordHealth?.({ mailbox: reservation.mailbox, healthy: false, reason: mailWaitHealthReason(refusalMailWaitDiagnostic(error)) }); throw error;
    }
  }
  /** In-process bookkeeping only: single use is the durable claim. An artifact this process never issued (an API
   * restart, or a wait served by another instance) is `verification_artifact_not_in_process`, which the service
   * tolerates; one bound to another run is still a binding failure. */
  async consumeVerificationArtifact(input: { runId: string; artifactId: string }) { const artifact = this.artifacts.get(input.artifactId); if (!artifact) throw new Error("verification_artifact_not_in_process"); if (artifact.runId !== input.runId) throw new Error("verification_artifact_run_binding_invalid"); if (artifact.consumed) throw new Error("verification_artifact_reused"); artifact.consumed = true; }
  async releaseMailbox(input: { runId: string; reservationId: string }) { const reservation = this.reservation(input); this.reservations.delete(input.reservationId); await this.backend.release({ mailbox: reservation.mailbox, outcome: "success" }); }
  async restoreMailboxReservation(input: { reservationId: string; runId: string; siteId: string; recipient: string; mailboxId: string; since: Date; allowedHosts: string[]; binding?: ActivationMailReservationBinding }) {
    // Item 11 (served): an activation's binding always replaces an in-memory entry, since its context was just re-checked
    // in full. An unbound restore keeps main's early return for every entry without an activation binding, and replaces
    // an activation-bound one (decision Q14), so a later ordinary wait polls with its own reservation binding only. A
    // poll already started keeps the binding it captured.
    const stored = this.reservations.get(input.reservationId);
    if (stored && !input.binding && !stored.activationBinding) return;
    if (input.binding && (!input.binding.lifecycleId || !input.binding.domain || !input.allowedHosts.includes(input.binding.domain))) throw new Error("mailbox_restore_invalid");
    if (!input.recipient || !input.mailboxId || !input.allowedHosts.length || !Number.isFinite(input.since.getTime())) throw new Error("mailbox_restore_invalid");
    this.reservations.set(input.reservationId, { id: input.reservationId, runId: input.runId, siteId: input.siteId, recipient: input.recipient, mailbox: { id: input.mailboxId, recipient: input.recipient }, since: input.since, allowedHosts: [...new Set(input.allowedHosts.map((host) => host.toLowerCase()))], ...(input.binding ? { activationBinding: Object.freeze({ lifecycleId: input.binding.lifecycleId, domain: input.binding.domain }) } : {}) });
  }
  async restoreVerificationArtifact(input: { runId: string; artifactId: string }) {
    if (!/^[a-f0-9]{24}$/u.test(input.artifactId)) throw new Error("verification_artifact_restore_invalid");
    if (!this.artifacts.has(input.artifactId)) this.artifacts.set(input.artifactId, { runId: input.runId, consumed: false });
  }
  async withReservation<T>(input: { runId: string; siteId: string }, work: (reservation: MailboxReservation) => Promise<T>) { const reservation = await this.reserveMailbox(input); let outcome: "success" | "timeout" | "failed" = "failed"; try { const result = await work(reservation); outcome = "success"; return result; } catch (error) { if (String(error).includes("timeout")) outcome = "timeout"; throw error; } finally { const stored = this.reservations.get(reservation.id); if (stored) { this.reservations.delete(reservation.id); await this.backend.release({ mailbox: stored.mailbox, outcome }).catch(() => undefined); } } }
  private reservation(input: { runId: string; reservationId: string }) { const reservation = this.reservations.get(input.reservationId); if (!reservation || reservation.runId !== input.runId) throw new Error("mailbox_run_binding_invalid"); return reservation; }
  private assertFreshRecipient(message: { recipient: string; receivedAt: Date }, reservation: Pick<Reservation, "recipient" | "since">) { if (message.recipient.toLowerCase() !== reservation.recipient.toLowerCase()) throw new Error("mailbox_recipient_binding_invalid"); if (message.receivedAt < reservation.since) throw new Error("verification_message_stale"); }
  private async artifact(runId: string, url: string, allowedHosts: string[]): Promise<VerificationResult> {
    let parsed: URL; try { parsed = new URL(url); } catch { throw new Error("verification_url_invalid"); }
    if (!allowedHosts.includes(parsed.hostname.toLowerCase()) || parsed.username || parsed.password) throw new Error("verification_url_host_invalid");
    if (!(await this.backend.validateRedirect({ url, allowedHosts }))) throw new Error("verification_redirect_invalid");
    const artifactId = mailboxVerificationArtifactId(runId, url); this.remember(artifactId, runId); return { kind: /magic/i.test(parsed.pathname) ? "magic_link" : "url", url, artifactId };
  }
  private otpArtifact(runId: string, otp: string): VerificationResult { const artifactId = mailboxVerificationArtifactId(runId, otp); this.remember(artifactId, runId); return { kind: "otp", otp, artifactId }; }
  /** A re-poll finds the same message and so the same id; it must never turn a consumed entry back into an
   * unconsumed one. The map is bookkeeping only: single use is decided by the durable claim. */
  private remember(artifactId: string, runId: string) { if (!this.artifacts.has(artifactId)) this.artifacts.set(artifactId, { runId, consumed: false }); }
}
/**
 * The reservation one wait polls through: the in-process reservation narrowed by the wait's own binding (D2).
 * - recipient: must be the reservation's recipient;
 * - since: the later of the two freshness bounds;
 * - allowedHosts: the intersection, never empty;
 * - lifecycle and domain: both or neither; the domain must be one of the wait's hosts.
 * Anything else is EMAIL_VERIFICATION_RESERVATION_INVALID, before any poll.
 */
function waitBinding(reservation: Reservation, input: MailVerificationWaitInput): Reservation & { binding?: { lifecycleId: string; domain: string; allowedHosts: string[] } } {
  const invalid = () => new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID");
  if (input.recipient !== undefined && input.recipient.trim().toLowerCase() !== reservation.recipient.trim().toLowerCase()) throw invalid();
  let since = reservation.since;
  if (input.since !== undefined) {
    if (!(input.since instanceof Date) || !Number.isFinite(input.since.getTime())) throw invalid();
    if (input.since > since) since = input.since;
  }
  let allowedHosts = reservation.allowedHosts;
  if (input.allowedHosts !== undefined) {
    const requested = new Set(input.allowedHosts.map((host) => host.trim().toLowerCase()));
    allowedHosts = reservation.allowedHosts.filter((host) => requested.has(host.toLowerCase()));
    if (!allowedHosts.length) throw invalid();
  }
  if (input.reservationLifecycleId === undefined && input.domain === undefined) return { ...reservation, since, allowedHosts };
  const domain = input.domain?.trim().toLowerCase();
  if (!input.reservationLifecycleId || !domain || !allowedHosts.map((host) => host.toLowerCase()).includes(domain)) throw invalid();
  return { ...reservation, since, allowedHosts, binding: { lifecycleId: input.reservationLifecycleId, domain, allowedHosts: [...allowedHosts] } };
}
/** The broker's own binding refusals, by exact code. */
const BIND_REFUSALS: ReadonlyMap<string, MailWaitReason> = new Map([
  ["mailbox_recipient_binding_invalid", "RECIPIENT_MISMATCH"],
  ["verification_message_stale", "STALE_MESSAGE"],
  ["verification_url_invalid", "ARTIFACT_REJECTED"],
  ["verification_url_host_invalid", "ARTIFACT_REJECTED"],
  ["verification_redirect_invalid", "ARTIFACT_REJECTED"],
]);
function bindRefusalReason(error: unknown): MailWaitReason { return (error instanceof Error ? BIND_REFUSALS.get(error.message) : undefined) ?? "UNKNOWN"; }

function safeTimeoutReason(value: unknown) {
  const reason = typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9:_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96) : "";
  return reason || undefined;
}
