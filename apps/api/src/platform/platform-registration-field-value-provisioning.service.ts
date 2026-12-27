import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { createOrReadRegistrationProvisioningSecret, secretRef } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
export const REGISTRATION_FIELD_PROVISIONING_REVISION = "registration-field-provisioning-v1" as const;
@Injectable()
export class PlatformRegistrationFieldValueProvisioningService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService) {}
  async provision(input: { domain:string; planHash:string; bindingHash:string; owner:string; leaseId:string; receiptId:string; receiptHash:string; emailAccountId:string; asOf:string }) {
    if (!this.flags.enabled("REGISTRATION_FIELD_PROVISIONING_ENABLED")) throw new Error("registration_field_provisioning_disabled");
    return this.provisionCore(input);
  }
  /** The caller must already hold a validated current fulfillment work claim. */
  async provisionForCurrentClaim(input: { domain:string; planHash:string; bindingHash:string; owner:string; leaseId:string; receiptId:string; receiptHash:string; emailAccountId:string; asOf:string }) {
    return this.provisionCore(input);
  }
  private async provisionCore(input: { domain:string; planHash:string; bindingHash:string; owner:string; leaseId:string; receiptId:string; receiptHash:string; emailAccountId:string; asOf:string }) {
    const lease:any=await this.prisma.registrationMailboxLease.findUnique({where:{id:input.leaseId},include:{receipt:true}});
    if (!lease||lease.domain!==input.domain||lease.registrationPlanHash!==input.planHash||lease.ownerIdentity!==input.owner||lease.emailAccountId!==input.emailAccountId||lease.status!=="active"||lease.expiresAt<=new Date(input.asOf)||!lease.receipt||lease.receipt.id!==input.receiptId||lease.receipt.allocationHash!==input.receiptHash) throw new Error("registration_field_provisioning_lineage_invalid");
    const identifier=registrationFieldProvisioningIdentifier(input.planHash,input.owner), ref=registrationFieldProvisioningSecretRef(input);
    const secret=await createOrReadRegistrationProvisioningSecret(ref,{domain:input.domain,siteId:lease.siteId,emailAccountId:input.emailAccountId,registrationPlanHash:input.planHash,bindingHash:input.bindingHash,ownerIdentity:input.owner,leaseId:input.leaseId,receiptId:input.receiptId},identifier);
    const canonical={schemaVersion:REGISTRATION_FIELD_PROVISIONING_REVISION,domain:input.domain,planHash:input.planHash,bindingHash:input.bindingHash,owner:input.owner,leaseId:input.leaseId,receiptId:input.receiptId,receiptHash:input.receiptHash,emailAccountId:input.emailAccountId,identifier,ref};
    return freeze({schemaVersion:REGISTRATION_FIELD_PROVISIONING_REVISION,fieldBindings:[{role:"EMAIL",valueSource:`email-account:${input.emailAccountId}`},{role:"LOGIN_IDENTIFIER",valueHash:digest(identifier)},{role:"PASSWORD",secretRef:secret.secretRef},{role:"PASSWORD_CONFIRMATION",secretRef:secret.secretRef}],loginIdentifierReady:true,passwordReady:true,passwordConfirmationSameSecret:true,siteAccountCredentialCreated:false,mailBrokerReservationCreated:false,captchaCapabilityReady:false,approvalSatisfied:false,executionEligible:false,secretCreated:secret.created,provisioningHash:digest(canonical)});
  }
}
function digest(value:unknown){return createHash("sha256").update(stableSerialize(value)).digest("hex");}
function freeze<T>(value:T):T { if(value&&typeof value==="object"&&!Object.isFrozen(value)){Object.freeze(value);for(const child of Object.values(value as Record<string,unknown>))freeze(child);}return value;}
export function registrationFieldProvisioningIdentifier(planHash:string, owner:string) { return `al${digest({v:REGISTRATION_FIELD_PROVISIONING_REVISION,p:planHash,o:owner}).slice(0,16)}`; }
export function registrationFieldProvisioningSecretRef(input: { planHash:string; bindingHash:string; owner:string; leaseId:string|null; receiptId:string|null }) { return secretRef("registration_provisioning",[REGISTRATION_FIELD_PROVISIONING_REVISION,input.planHash,input.bindingHash,input.owner,input.leaseId,input.receiptId]); }
