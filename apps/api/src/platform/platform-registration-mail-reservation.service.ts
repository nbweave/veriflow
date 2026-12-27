import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS } from "@veriflow/shared";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import type { MailBroker } from "./platform-mail-broker";
import { REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION, REGISTRATION_PRE_SUBMIT_PREPARATION_SCHEMA_VERSION, PlatformRegistrationPreSubmitPreparationService, type RegistrationPreSubmitPreparationResult } from "./platform-registration-pre-submit-preparation.service";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";

export const REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION = "registration-mail-reservation-v1" as const;
export const REGISTRATION_MAIL_RESERVATION_POLICY_REVISION = "registration-mail-reservation-v1" as const;
export const PRODUCTION_REGISTRATION_MAIL_BROKER = Symbol("PRODUCTION_REGISTRATION_MAIL_BROKER");
export const REGISTRATION_MAIL_RESERVATION_TTL_MS = FULFILLMENT_EMAIL_VERIFICATION_CLAIM_MS + 5 * 60_000;

type ReservationInput = {
  domain: string;
  manifestHash: string;
  authorityHash: string;
  snapshotHash: string;
  registrationPlan: RegistrationBoundaryPlan;
  expectedRegistrationPlanHash: string;
  expectedReservationPolicyRevision: string;
  executionOperationId: string;
  purposeRevision: string;
  asOf: string;
  /** Fresh parent-orchestrated preparation may be consumed immediately without a second inspection. */
  preparation?: RegistrationPreSubmitPreparationResult;
};

export type RegistrationMailReservationReadiness = {
  schemaVersion: typeof REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION;
  domain: string;
  registrationPlanHash: string;
  mailboxBindingHash: string;
  mailboxResolved: true;
  recipientResolved: true;
  productionBackendReady: true;
  mailBrokerReady: true;
  reservation: { reservationId: string; reservationHash: string; expiresAt: string; freshnessAfter: string; allowedHostsPolicyHash: string };
  reservationReady: true;
  futureVerificationPollingReady: true;
  resultHash: string;
};

/** One narrow seam for a pre-submit, exact-lineage mailbox reservation. It never polls mail or submits a form. */
@Injectable()
export class PlatformRegistrationMailReservationService {
  constructor(
    private readonly flags: PlatformFlagsService,
    private readonly prisma: PrismaService,
    private readonly preparation: PlatformRegistrationPreSubmitPreparationService,
    @Inject(PRODUCTION_REGISTRATION_MAIL_BROKER)
    private readonly broker: MailBroker
  ) {}

  async reserve(input: ReservationInput): Promise<RegistrationMailReservationReadiness> {
    if (!this.flags.enabled("REGISTRATION_MAIL_RESERVATION_ENABLED")) throw new Error("registration_mail_reservation_disabled");
    return this.reserveCore(input);
  }

  /** The caller must already hold a validated current fulfillment work claim. */
  async reserveForCurrentClaim(input: ReservationInput): Promise<RegistrationMailReservationReadiness> {
    return this.reserveCore(input);
  }

  private async reserveCore(input: ReservationInput): Promise<RegistrationMailReservationReadiness> {
    const value = assertInput(input);
    const preparation = value.preparation
      ? assertPreparation(value.preparation, value)
      : await this.preparation.inspect({
        domain: value.domain,
        registrationPlan: value.registrationPlan,
        expectedRegistrationPlanHash: value.expectedRegistrationPlanHash,
        expectedPreparationPolicyRevision: REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION,
        asOf: value.asOf
      });
    const mailboxBindingHash = preparation.binding.bindingHash;
    const mailboxId = preparation.allocation.mailboxId;
    const site = await this.prisma.site.findUnique({ where: { domain: value.domain }, select: { id: true } });
    const mailbox = await this.prisma.emailAccount.findUnique({ where: { id: mailboxId }, select: { id: true, email: true, status: true, secretRef: true } });
    if (!site || !mailbox || mailbox.status !== "available" || !mailbox.secretRef || mailbox.id !== mailboxId || !mailbox.email) throw new Error("MAILBROKER_REGISTRATION_RESERVATION_NOT_READY");

    const now = date(value.asOf);
    const allowedHosts = allowedVerificationHosts(value.registrationPlan.registrationSurface?.action, value.domain);
    if (!allowedHosts.length) throw new Error("MAILBROKER_ALLOWED_HOST_POLICY_NOT_READY");
    const allowedHostsPolicyHash = digest({ schemaVersion: REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION, policyRevision: value.expectedReservationPolicyRevision, allowedHosts });
    const executionOperationHash = digest({ schemaVersion: REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION, domain: value.domain, manifestHash: value.manifestHash, authorityHash: value.authorityHash, snapshotHash: value.snapshotHash, registrationPlanHash: value.expectedRegistrationPlanHash, mailboxBindingHash, executionOperationId: value.executionOperationId, purposeRevision: value.purposeRevision, policyRevision: value.expectedReservationPolicyRevision });
    const recipientHash = digest({ schemaVersion: "registration-mail-recipient-v1", recipient: mailbox.email.trim().toLowerCase() });

    const replay = await this.createOrReplay({ value, now, siteId: site.id, mailboxId, mailboxBindingHash, recipient: mailbox.email.trim().toLowerCase(), recipientHash, executionOperationHash, allowedHosts, allowedHostsPolicyHash });
    if (replay.kind === "ACTIVE") return result(replay.row);
    if (replay.kind === "RESERVING") throw new Error("MAILBROKER_REGISTRATION_RESERVATION_IN_PROGRESS");

    let reservation;
    try {
      reservation = await this.broker.reserveMailbox({ runId: executionOperationHash, siteId: site.id });
      if (reservation.recipient.trim().toLowerCase() !== mailbox.email.trim().toLowerCase()) throw new Error("MAILBROKER_REGISTRATION_RECIPIENT_MISMATCH");
    } catch (error) {
      await this.prisma.registrationMailReservationLifecycle.updateMany({ where: { id: replay.row.id, status: "RESERVING" }, data: { status: "CANCELLED", cancelledAt: new Date() } });
      throw error;
    }
    const active = await this.prisma.registrationMailReservationLifecycle.update({
      where: { id: replay.row.id },
      data: { status: "ACTIVE", brokerReservationId: reservation.id }
    });
    return result({ ...active, receipt: replay.row.receipt });
  }

  private async createOrReplay(input: {
    value: ReturnType<typeof assertInput>; now: Date; siteId: string; mailboxId: string; mailboxBindingHash: string; recipient: string; recipientHash: string;
    executionOperationHash: string; allowedHosts: string[]; allowedHostsPolicyHash: string;
  }): Promise<{ kind: "ACTIVE" | "RESERVING"; row: any } | { kind: "NEW"; row: any }> {
    await this.expire(input.executionOperationHash, input.now, this.prisma);
    const existing = await this.prisma.registrationMailReservationLifecycle.findFirst({ where: { executionOperationHash: input.executionOperationHash, status: { in: ["RESERVING", "ACTIVE"] } }, include: { receipt: true }, orderBy: { createdAt: "desc" } });
    if (existing) return existingState(existing, input.now, input);
    const expiresAt = new Date(input.now.getTime() + REGISTRATION_MAIL_RESERVATION_TTL_MS);
    const canonical = receiptCanonical(input, expiresAt);
    const reservationHash = digest(canonical);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`registration-mail:${input.executionOperationHash}`}))`);
        await this.expire(input.executionOperationHash, input.now, tx);
        const held = await tx.registrationMailReservationLifecycle.findFirst({ where: { executionOperationHash: input.executionOperationHash, status: { in: ["RESERVING", "ACTIVE"] } }, include: { receipt: true }, orderBy: { createdAt: "desc" } });
        if (held) return existingState(held, input.now, input);
        const receipt = await tx.registrationMailReservationReceipt.create({ data: { ...canonical, reservationHash } });
        const lifecycle = await tx.registrationMailReservationLifecycle.create({ data: { receiptId: receipt.id, executionOperationHash: input.executionOperationHash, status: "RESERVING", expiresAt } });
        return { kind: "NEW" as const, row: { ...lifecycle, receipt } };
      });
    } catch (error) {
      if (!unique(error)) throw error;
      const replay = await this.prisma.registrationMailReservationLifecycle.findFirst({ where: { executionOperationHash: input.executionOperationHash, status: { in: ["RESERVING", "ACTIVE"] } }, include: { receipt: true }, orderBy: { createdAt: "desc" } });
      if (!replay) throw error;
      return existingState(replay, input.now, input);
    }
  }

  private async expire(executionOperationHash: string, now: Date, prisma: any) {
    await prisma.registrationMailReservationLifecycle.updateMany({ where: { executionOperationHash, status: { in: ["RESERVING", "ACTIVE"] }, expiresAt: { lte: now } }, data: { status: "EXPIRED", expiredAt: now } });
  }
}

function receiptCanonical(input: { value: ReturnType<typeof assertInput>; now: Date; siteId: string; mailboxId: string; mailboxBindingHash: string; recipientHash: string; executionOperationHash: string; allowedHosts: string[]; allowedHostsPolicyHash: string }, expiresAt: Date) {
  return { schemaVersion: REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION, domain: input.value.domain, manifestHash: input.value.manifestHash, authorityHash: input.value.authorityHash, snapshotHash: input.value.snapshotHash, registrationPlanHash: input.value.expectedRegistrationPlanHash, siteId: input.siteId, mailboxBindingHash: input.mailboxBindingHash, emailAccountId: input.mailboxId, recipientHash: input.recipientHash, executionOperationHash: input.executionOperationHash, purposeRevision: input.value.purposeRevision, policyRevision: input.value.expectedReservationPolicyRevision, freshnessAfter: input.now, allowedHosts: input.allowedHosts, allowedHostsHash: input.allowedHostsPolicyHash, expiresAt };
}
function existingState(row: any, now: Date, expected: { value: ReturnType<typeof assertInput>; siteId: string; mailboxId: string; mailboxBindingHash: string; recipientHash: string; executionOperationHash: string; allowedHostsPolicyHash: string }): { kind: "ACTIVE" | "RESERVING"; row: any } {
  if (!row.receipt || row.expiresAt <= now) throw new Error("MAILBROKER_REGISTRATION_RESERVATION_EXPIRED");
  if (!validReceipt(row.receipt)) throw new Error("MAILBROKER_REGISTRATION_RESERVATION_LINEAGE_INVALID");
  const receipt = row.receipt;
  if (receipt.domain !== expected.value.domain || receipt.manifestHash !== expected.value.manifestHash || receipt.authorityHash !== expected.value.authorityHash || receipt.snapshotHash !== expected.value.snapshotHash || receipt.registrationPlanHash !== expected.value.expectedRegistrationPlanHash || receipt.siteId !== expected.siteId || receipt.mailboxBindingHash !== expected.mailboxBindingHash || receipt.emailAccountId !== expected.mailboxId || receipt.recipientHash !== expected.recipientHash || receipt.executionOperationHash !== expected.executionOperationHash || receipt.purposeRevision !== expected.value.purposeRevision || receipt.policyRevision !== expected.value.expectedReservationPolicyRevision || receipt.allowedHostsHash !== expected.allowedHostsPolicyHash) throw new Error("MAILBROKER_REGISTRATION_RESERVATION_LINEAGE_INVALID");
  if (row.status === "ACTIVE") return { kind: "ACTIVE", row };
  return { kind: "RESERVING", row };
}
function result(row: any): RegistrationMailReservationReadiness {
  const receipt = row.receipt;
  if (!receipt || row.status !== "ACTIVE" || !row.brokerReservationId || !validReceipt(receipt)) throw new Error("MAILBROKER_REGISTRATION_RESERVATION_NOT_READY");
  const canonical = { schemaVersion: REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION, domain: receipt.domain, registrationPlanHash: receipt.registrationPlanHash, mailboxBindingHash: receipt.mailboxBindingHash, mailboxResolved: true as const, recipientResolved: true as const, productionBackendReady: true as const, mailBrokerReady: true as const, reservation: { reservationId: row.id, reservationHash: receipt.reservationHash, expiresAt: row.expiresAt.toISOString(), freshnessAfter: receipt.freshnessAfter.toISOString(), allowedHostsPolicyHash: receipt.allowedHostsHash }, reservationReady: true as const, futureVerificationPollingReady: true as const };
  return freeze({ ...canonical, resultHash: digest(canonical) });
}
function validReceipt(row: any) {
  const canonical = { schemaVersion: row.schemaVersion, domain: row.domain, manifestHash: row.manifestHash, authorityHash: row.authorityHash, snapshotHash: row.snapshotHash, registrationPlanHash: row.registrationPlanHash, siteId: row.siteId, mailboxBindingHash: row.mailboxBindingHash, emailAccountId: row.emailAccountId, recipientHash: row.recipientHash, executionOperationHash: row.executionOperationHash, purposeRevision: row.purposeRevision, policyRevision: row.policyRevision, freshnessAfter: row.freshnessAfter, allowedHosts: row.allowedHosts, allowedHostsHash: row.allowedHostsHash, expiresAt: row.expiresAt };
  return row.schemaVersion === REGISTRATION_MAIL_RESERVATION_SCHEMA_VERSION && row.policyRevision === REGISTRATION_MAIL_RESERVATION_POLICY_REVISION && hash(row.reservationHash) && row.reservationHash === digest(canonical);
}
function assertInput(input: ReservationInput) {
  if (!input || !domain(input.domain) || ![input.manifestHash, input.authorityHash, input.snapshotHash, input.expectedRegistrationPlanHash, input.executionOperationId].every(hash) || !input.purposeRevision || input.expectedReservationPolicyRevision !== REGISTRATION_MAIL_RESERVATION_POLICY_REVISION || Number.isNaN(Date.parse(input.asOf)) || input.registrationPlan?.status !== "DECLARATIVE_ONLY" || input.registrationPlan.domain !== input.domain || input.registrationPlan.planHash !== input.expectedRegistrationPlanHash || input.registrationPlan.snapshotHash !== input.snapshotHash) throw new Error("registration_mail_reservation_input_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function assertPreparation(preparation: RegistrationPreSubmitPreparationResult, input: ReturnType<typeof assertInput>) {
  if (!preparation || preparation.schemaVersion !== REGISTRATION_PRE_SUBMIT_PREPARATION_SCHEMA_VERSION || preparation.domain !== input.domain || preparation.registrationPlanHash !== input.expectedRegistrationPlanHash || !hash(preparation.preparationHash) || preparation.binding?.status !== "BINDING_READY" || !hash(preparation.binding.bindingHash) || !preparation.allocation?.mailboxId || !preparation.values?.emailReady || !preparation.values.loginIdentifierReady || !preparation.values.passwordSecretReady || !preparation.values.passwordConfirmationReady || preparation.executionEligible) throw new Error("MAILBROKER_REGISTRATION_PREPARATION_LINEAGE_INVALID");
  return preparation;
}
function date(value: string) { const result = new Date(value); if (Number.isNaN(result.getTime())) throw new Error("registration_mail_reservation_time_invalid"); return result; }
function allowedVerificationHosts(action: unknown, domain: string) { try { const url = new URL(typeof action === "string" ? action : ""); return url.protocol === "https:" && url.hostname.toLowerCase() === domain ? [domain] : []; } catch { return []; } }
function unique(error: unknown) { return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "P2002"; }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
