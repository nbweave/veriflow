import { createHash, randomUUID } from "node:crypto";
import type { MailWaitDiagnostic } from "../worker/mail-wait-diagnostic";

/** `diagnostic` (W3, additive): the finite, allowlist-validated mail-wait diagnostic, present only when the backend
 * stated one; `reason` is unchanged. */
export type VerificationResult = { kind: "url" | "magic_link"; url: string; artifactId: string } | { kind: "otp"; otp: string; artifactId: string } | { kind: "timeout"; reason?: string; diagnostic?: MailWaitDiagnostic };
export interface MailboxReservation { id: string; runId: string; siteId: string; recipient: string }
/** One mail wait. The optional fields bind the wait to the verification resource context's own reservation
 * (LEAD DECISIONS D2): poll with that reservation's domain and hosts, never "the mailbox's newest ACTIVE lifecycle".
 * Brokers that predate them ignore them. */
export type MailVerificationWaitInput = {
  runId: string;
  reservationId: string;
  timeoutMs: number;
  /** RegistrationMailReservationLifecycle.id the wait belongs to. */
  reservationLifecycleId?: string;
  /** The reserved site's domain: relatedness and same-site links are judged against it. */
  domain?: string;
  /** The receipt's allowed hosts for a link. */
  allowedHosts?: string[];
  /** The receipt's freshnessAfter: older mail is stale. */
  since?: Date;
  /** The reserved recipient address. */
  recipient?: string;
  /** Candidate-route classification (single candidate, D3-D5); absent or false keeps today's rules. */
  strictCandidateRules?: boolean;
};
/** Item 11 (ACTIVATION_ONLY, served `MailReservationBinding`; renamed because main already names its three-field wait
 * binding `MailReservationBinding` in production-mail-broker.ts): an owner-authorized activation's mailbox reservation.
 * The poll reads through exactly this lifecycle and domain (ACTIVE, or EXPIRED by the sweep), never the mailbox's latest
 * one. It is the activation's alternative to the ordinary wait's own reservation binding (D2), never an addition to it:
 * the production backend refuses a poll that carries both or neither. */
export type ActivationMailReservationBinding = Readonly<{ lifecycleId: string; domain: string }>;
export interface MailBroker {
  reserveMailbox(input: { runId: string; siteId: string }): Promise<MailboxReservation>;
  waitForVerification(input: MailVerificationWaitInput): Promise<VerificationResult>;
  consumeVerificationArtifact(input: { runId: string; artifactId: string }): Promise<void>;
  releaseMailbox(input: { runId: string; reservationId: string }): Promise<void>;
  /** `binding` (an owner-authorized activation only): the poll reads through exactly this reservation lifecycle and domain,
   * never the mailbox's latest one. Without it, behaviour is unchanged. */
  restoreMailboxReservation?(input: { reservationId: string; runId: string; siteId: string; recipient: string; mailboxId: string; since: Date; allowedHosts: string[]; binding?: ActivationMailReservationBinding }): Promise<void>;
  restoreVerificationArtifact?(input: { runId: string; artifactId: string }): Promise<void>;
}

/** Test-only deterministic broker. It deliberately has no IMAP implementation. */
export class FakeMailBroker implements MailBroker {
  private readonly reservations = new Map<string, MailboxReservation>();
  private readonly artifacts = new Map<string, { runId: string; url: string; consumed: boolean }>();
  constructor(private readonly reservationId: () => string = randomUUID) {}
  async reserveMailbox(input: { runId: string; siteId: string }) { const reservation = { id: this.reservationId(), ...input, recipient: `canary-${input.runId}@fixture.invalid` }; this.reservations.set(reservation.id, reservation); return reservation; }
  publishVerification(runId: string, url: string) { const artifactId = createHash("sha256").update(`${runId}|${url}`).digest("hex").slice(0, 24); this.artifacts.set(artifactId, { runId, url, consumed: false }); return artifactId; }
  async waitForVerification(input: { runId: string; reservationId: string; timeoutMs: number }): Promise<VerificationResult> { const reservation = this.reservations.get(input.reservationId); if (!reservation || reservation.runId !== input.runId) throw new Error("mailbox_run_binding_invalid"); const artifact = [...this.artifacts.entries()].find(([, value]) => value.runId === input.runId && !value.consumed); return artifact ? { kind: "url", artifactId: artifact[0], url: artifact[1].url } : { kind: "timeout" }; }
  async consumeVerificationArtifact(input: { runId: string; artifactId: string }) { const artifact = this.artifacts.get(input.artifactId); if (!artifact || artifact.runId !== input.runId) throw new Error("verification_artifact_run_binding_invalid"); if (artifact.consumed) throw new Error("verification_artifact_reused"); artifact.consumed = true; }
  async restoreVerificationArtifact(input: { runId: string; artifactId: string }) { if (!this.artifacts.has(input.artifactId)) this.artifacts.set(input.artifactId, { runId: input.runId, url: "", consumed: false }); }
  async releaseMailbox(input: { runId: string; reservationId: string }) { const reservation = this.reservations.get(input.reservationId); if (!reservation || reservation.runId !== input.runId) throw new Error("mailbox_run_binding_invalid"); this.reservations.delete(input.reservationId); }
  reservationForRun(runId: string) { return [...this.reservations.values()].find((reservation) => reservation.runId === runId); }
}
