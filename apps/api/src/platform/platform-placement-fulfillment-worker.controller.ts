import { Body, Controller, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import type { FulfillmentMutationAdmitRequest, FulfillmentWorkerReceipt, LoginEmailConfirmationConsumeRequest, LoginEmailConfirmationLeaseRequest, LoginEmailConfirmationWaitRequest } from "@veriflow/shared";
import { WorkerTokenGuard } from "../worker/worker-token.guard";
import { PlatformFulfillmentMutationAuthority, PlatformFulfillmentPublicVerificationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { PlatformFulfillmentPlanningService } from "./platform-fulfillment-planning.service";
import { PlatformFulfillmentRegistrationResourceService } from "./platform-fulfillment-registration-resource.service";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";

@UseGuards(WorkerTokenGuard)
@Controller("worker/placement-fulfillments")
export class PlatformPlacementFulfillmentWorkerController {
  constructor(private readonly fulfillments: PrismaPlacementFulfillmentRepository, private readonly authority: PlatformFulfillmentMutationAuthority, private readonly publicVerification: PlatformFulfillmentPublicVerificationAuthority, private readonly planning: PlatformFulfillmentPlanningService, private readonly registrationResources: PlatformFulfillmentRegistrationResourceService, private readonly emailVerification: PlatformFulfillmentEmailVerificationService) {}

  @Post(":workRef/claim")
  claim(@Param("workRef") workRef: string, @Body() body: { workerId: string; workerReleaseSha?: string }) {
    return this.fulfillments.claim(workRef, body.workerId, body.workerReleaseSha);
  }

  @Post(":workRef/receipt")
  receipt(@Param("workRef") workRef: string, @Body() body: { workerId: string; receipt: FulfillmentWorkerReceipt }) {
    return this.fulfillments.settle(workRef, body.workerId, body.receipt);
  }

  @Post(":workRef/admit")
  admit(@Param("workRef") workRef: string, @Body() body: FulfillmentMutationAdmitRequest) {
    // A plain type, never a class DTO: the global ValidationPipe (whitelist, forbidNonWhitelisted) would otherwise strip
    // or refuse the two optional e-mail verification fields. verificationValue is transient: forwarded by name to the
    // authority only, never logged or stored here.
    const request: FulfillmentMutationAdmitRequest & { workRef: string } = {
      workRef,
      workerId: body.workerId,
      selectedActionId: body.selectedActionId,
      pageState: body.pageState,
      verificationArtifactRef: body.verificationArtifactRef,
      verificationValue: body.verificationValue,
    };
    return this.authority.admit(request);
  }

  @Post(":workRef/verify-public")
  verifyPublic(@Param("workRef") workRef: string, @Body() body: { workerId: string; verification: any }) {
    return this.publicVerification.verify({ workRef, workerId: body.workerId, verification: body.verification });
  }

  @Post(":workRef/verify-public-lease")
  verifyPublicLease(@Param("workRef") workRef: string, @Body() body: { workerId: string }) {
    return this.fulfillments.renewPublicVerificationClaim(workRef, body.workerId);
  }

  @Post(":workRef/plan")
  async plan(@Param("workRef") workRef: string, @Body() body: { workerId: string; pageState: unknown; planType: "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR" }) {
    const attempt = await this.fulfillments.planningAttempt(workRef, body.workerId, body.pageState, body.planType);
    if (attempt.existing) return { ...attempt.existing, claimExpiresAt: attempt.claimExpiresAt };
    const context = attempt.context;
    const planned = await this.planning.plan({ ...context, planType: body.planType });
    if ("plan" in planned) {
      const recorded = await this.fulfillments.recordPlan(workRef, body.workerId, context.state, planned, context.planningAttemptRef);
      return { ...recorded.existing, claimExpiresAt: recorded.claimExpiresAt ?? attempt.claimExpiresAt };
    }
    const recorded = await this.fulfillments.recordPlanningStop(workRef, body.workerId, context.state, body.planType, planned, context.planningAttemptRef);
    return { ...recorded.existing, claimExpiresAt: "claimExpiresAt" in recorded ? recorded.claimExpiresAt : attempt.claimExpiresAt };
  }

  @Post(":workRef/plan-lease")
  async planLease(@Param("workRef") workRef: string, @Body() body: { workerId: string; pageState: unknown; planType: "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR" }) {
    const attempt = await this.fulfillments.planningAttempt(workRef, body.workerId, body.pageState, body.planType);
    return { claimExpiresAt: attempt.claimExpiresAt };
  }

  @Post(":workRef/captcha-lease")
  renewCaptchaClaim(@Param("workRef") workRef: string, @Body() body: { workerId: string }) {
    return this.fulfillments.renewCaptchaClaim(workRef, body.workerId);
  }

  @Post(":workRef/registration-resources-lease")
  renewRegistrationResourceClaim(@Param("workRef") workRef: string, @Body() body: { workerId: string }) {
    return this.fulfillments.renewRegistrationResourceClaim(workRef, body.workerId);
  }

  @Post(":workRef/semantic-transition")
  semanticTransition(@Param("workRef") workRef: string, @Body() body: { workerId: string; fromState: unknown; actionId: string; toState: unknown; outcome: "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "BLOCKED" }) {
    return this.fulfillments.recordSemanticTransition(workRef, body.workerId, body);
  }

  @Post(":workRef/registration-resources")
  bindRegistrationResources(@Param("workRef") workRef: string, @Body() body: { workerId: string; pageState: unknown }) {
    return this.registrationResources.bind({ workRef, workerId: body.workerId, pageState: body.pageState });
  }

  @Post(":workRef/captcha-reveal-authorize")
  authorizeCaptchaReveal(@Param("workRef") workRef: string, @Body() body: { workerId: string; pageState: unknown }) {
    return this.fulfillments.authorizeCaptchaReveal(workRef, body.workerId, body.pageState);
  }

  @Post(":workRef/captcha-reveal-settle")
  settleCaptchaReveal(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.settleCaptchaReveal(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-authorize")
  authorizeCaptcha(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.authorizeCaptcha(workRef, body);
  }

  @Post(":workRef/captcha-hydration-authorize")
  authorizeCaptchaHydration(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.authorizeCaptchaHydration(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-hydration-bind")
  bindCaptchaHydration(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.bindCaptchaHydration(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-hydration-settle")
  settleCaptchaHydration(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.settleCaptchaHydration(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-settle")
  settleCaptcha(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.settleCaptcha(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-progress")
  recordCaptchaProgress(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.recordCaptchaProgress(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-verification-authorize")
  authorizeCaptchaVerification(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.authorizeCaptchaVerification(workRef, body?.workerId, body);
  }

  @Post(":workRef/captcha-verification-settle")
  settleCaptchaVerification(@Param("workRef") workRef: string, @Body() body: Record<string, unknown>) {
    return this.fulfillments.settleCaptchaVerification(workRef, body?.workerId, body);
  }

  @Post(":workRef/registration-submitted")
  markRegistrationSubmitted(@Param("workRef") workRef: string, @Body() body: { workerId: string; credentialId: string; mutationIntentRef: string }) {
    return this.registrationResources.markSubmitted({ workRef, workerId: body.workerId, credentialId: body.credentialId, mutationIntentRef: body.mutationIntentRef });
  }

  @Post(":workRef/verification-artifact")
  verificationArtifact(@Param("workRef") workRef: string, @Body() body: { workerId: string; timeoutMs?: number }) {
    return this.emailVerification.wait({ workRef, workerId: body.workerId, timeoutMs: body.timeoutMs });
  }

  @Post(":workRef/verification-consumed")
  verificationConsumed(@Param("workRef") workRef: string, @Body() body: { workerId: string; artifactId: string }) {
    return this.emailVerification.consume({ workRef, workerId: body.workerId, artifactId: body.artifactId });
  }

  /** Root2692 integration: the login confirmation lease, before the wait (binding plus one claim renewal, no poll). */
  @Post(":workRef/login-email-confirmation-lease")
  @HttpCode(200)
  loginEmailConfirmationLease(@Param("workRef") workRef: string, @Body() body: LoginEmailConfirmationLeaseRequest) {
    return this.emailVerification.leaseLoginEmailConfirmation({ workRef, workerId: body?.workerId, loginMutationIntentRef: body?.loginMutationIntentRef });
  }

  /** Root2692: one bounded wait for the login confirmation code from the bound credential's own mailbox. A plain body
   * type, never a class DTO. Every definite answer is 200 (CODE or UNAVAILABLE); the code is never logged here. */
  @Post(":workRef/login-email-confirmation-wait")
  @HttpCode(200)
  loginEmailConfirmationWait(@Param("workRef") workRef: string, @Body() body: LoginEmailConfirmationWaitRequest) {
    return this.emailVerification.waitLoginEmailConfirmation({ workRef, workerId: body?.workerId, loginMutationIntentRef: body?.loginMutationIntentRef, timeoutMs: body?.timeoutMs });
  }

  /** Root2692: single use of the admitted login confirmation artifact; a replay answers claimed:false. */
  @Post(":workRef/login-email-confirmation-consumed")
  @HttpCode(200)
  loginEmailConfirmationConsumed(@Param("workRef") workRef: string, @Body() body: LoginEmailConfirmationConsumeRequest) {
    return this.emailVerification.consumeLoginEmailConfirmation({ workRef, workerId: body?.workerId, artifactRef: body?.artifactRef });
  }
}
