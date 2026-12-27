import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import {
  FULFILLMENT_WORK_QUEUE_NAME,
  parseFulfillmentWorkQueueData,
  type BrowserExecutionCommand,
  type FulfillmentWorkerReceipt,
} from "@veriflow/shared";
import type { BrowserPool } from "./browser-pool";
import type { WorkerConfig } from "./config";
import { parseRedisUrl } from "./config";
import { WorkerBrowserExecutionAdapter } from "./browser-execution-adapter";
import { BrowserExecutionPreflightError, BrowserExecutionPreflightTransientError, browserExecutionPreflightDiagnosticCode, isPermanentBrowserExecutionPreflightError, ProductionBrowserExecutionPreflight } from "./browser-execution-preflight";
import { PlacementFulfillmentApiRepository } from "./placement-fulfillment-api-repository";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { restateWorkerStructuredPageState, WorkerStructuredPageStateContractError } from "./browser-structured-page-state";
import { ProductionCaptchaChallengeExecutor } from "./captcha-challenge-executor";
import { FulfillmentSecretResolutionError } from "./fulfillment-secret-resolver";
import { FulfillmentTypedApiRuntime } from "./fulfillment-typed-api-runtime";
import { DisabledFulfillmentTypedApiTransport, HttpsFulfillmentTypedApiTransport } from "./fulfillment-typed-api-transport";
import { WorkerFulfillmentProgress } from "./worker-health";

export function createPlacementFulfillmentQueueWorker(
  config: WorkerConfig,
  browserPool?: BrowserPool,
  progress = new WorkerFulfillmentProgress(),
) {
  const browserCapacity = (config.browserPool?.maxBrowsers ?? 1) * (config.browserPool?.maxContextsPerBrowser ?? 1);
  const workerOptions = { connection: parseRedisUrl(config.redisUrl), concurrency: Math.max(1, Math.min(config.concurrency || 1, browserCapacity, 10)) };
  if (config.browserExecutionEnabled !== true) {
    return new Worker(FULFILLMENT_WORK_QUEUE_NAME, async () => {
      throw new Error("CANONICAL_BROWSER_EXECUTION_DISABLED");
    }, { ...workerOptions, autorun: false });
  }
  if (!browserPool) throw new Error("CANONICAL_BROWSER_POOL_UNAVAILABLE");
  const workerId = `fulfillment-worker-${randomUUID()}`;
  const repository = new PlacementFulfillmentApiRepository(config, progress);
  // Separate instances: unavailableRobotsUntil is a per-instance robots-unavailable cache.
  // One shared object would let a fetch failure on one path suppress the check on the other.
  // The instances are not equivalent: each may fetch robots.txt again for the same origin inside the 60 second unavailable window.
  const adapterPreflight = new ProductionBrowserExecutionPreflight({
    controlledFixture: config.canonicalControlledFixture,
  });
  const livePreflight = new ProductionBrowserExecutionPreflight({
    controlledFixture: config.canonicalControlledFixture,
  });
  const browser = new WorkerBrowserExecutionAdapter(browserPool, adapterPreflight, config.canonicalControlledFixture);
  const live = new FulfillmentLiveBrowserRuntime(
    browserPool,
    repository,
    livePreflight,
    undefined,
    undefined,
    new ProductionCaptchaChallengeExecutor({
      ...config,
      onAttempt: (attempt) => {
        console.info(JSON.stringify({
          event: "captcha_provider_attempt",
          provider: attempt.provider,
          type: attempt.type,
          status: attempt.status,
          classification: attempt.classification,
          retryable: attempt.retryable,
          attempts: attempt.attempts,
          timeoutMs: attempt.timeoutMs,
          durationMs: attempt.durationMs,
          cost: attempt.cost,
          taskIdPresent: attempt.taskId !== undefined,
          errorCode: attempt.errorCode,
        }));
      },
    }),
    undefined,
    config,
  );
  const typedApiTransport = config.typedApiExecutionEnabled === true
    ? new HttpsFulfillmentTypedApiTransport()
    : new DisabledFulfillmentTypedApiTransport();
  const typedApi = new FulfillmentTypedApiRuntime(repository, live, typedApiTransport);
  return new Worker(FULFILLMENT_WORK_QUEUE_NAME, async (job) => {
    if (config.browserExecutionEnabled !== true) throw new Error("CANONICAL_BROWSER_EXECUTION_DISABLED");
    const { workRef } = parseFulfillmentWorkQueueData(job.data);
    return progress.run(workRef, async () => {
      progress.startWork(workRef);
      try {
        const loaded = await repository.claim(workRef, workerId);
        if (loaded?.state === "COMPLETED") {
          progress.settleSucceeded();
          return loaded;
        }
        const isReadOnlyClosure = loaded.claim.kind === "RECONCILE" || loaded.claim.kind === "VERIFY_PUBLIC";
        if (loaded.claim.allowedEffects === "LIVE"
          && !isReadOnlyClosure
          && (config.registrationMutationEnabled !== true || config.placementMutationEnabled !== true)) {
          throw new Error("CANONICAL_LIVE_MUTATION_GATES_DISABLED");
        }
        progress.recordClaim(loaded.claim.claimExpiresAt);
        const startedAt = new Date().toISOString();
        const fact = await executeFulfillmentClaim(loaded, browser, live, workerId, typedApi);
        const receipt: FulfillmentWorkerReceipt = {
          schemaVersion: "fulfillment-worker-receipt/v1",
          workRef,
          generation: loaded.claim.generation,
          startedAt,
          finishedAt: new Date().toISOString(),
          fact,
        };
        const settled = await repository.settle(workRef, workerId, receipt);
        progress.settleSucceeded();
        return settled;
      } catch (error) {
        progress.settleFailed(error);
        throw error;
      }
    });
  }, workerOptions);
}

export async function executeFulfillmentClaim(loaded: any, browser: Pick<WorkerBrowserExecutionAdapter, "execute">, live?: Pick<FulfillmentLiveBrowserRuntime, "execute" | "exploreGoal"> & Partial<Pick<FulfillmentLiveBrowserRuntime, "diagnoseResource">>, workerId = "test-worker", typedApi?: Pick<FulfillmentTypedApiRuntime, "execute">) {
  try { return await executeClaim(loaded, browser, live, workerId, typedApi); }
  catch (error) {
    if (error instanceof FulfillmentSecretResolutionError && error.failureClass === "DETERMINISTIC") {
      return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: `secret:${error.code.toLowerCase()}` };
    }
    if (error instanceof WorkerStructuredPageStateContractError) {
      return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "worker-contract:structured-page-state-invalid" };
    }
    if (error instanceof BrowserExecutionPreflightError) {
      const safeCode = browserExecutionPreflightDiagnosticCode(error);
      if (!isPermanentBrowserExecutionPreflightError(error)) {
        throw new BrowserExecutionPreflightTransientError(`BROWSER_PREFLIGHT_TRANSIENT:${safeCode}`);
      }
      return { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: `browser:${safeCode}` };
    }
    throw error;
  }
}

async function executeClaim(loaded: any, browser: Pick<WorkerBrowserExecutionAdapter, "execute">, live?: Pick<FulfillmentLiveBrowserRuntime, "execute" | "exploreGoal"> & Partial<Pick<FulfillmentLiveBrowserRuntime, "diagnoseResource">>, workerId = "test-worker", typedApi?: Pick<FulfillmentTypedApiRuntime, "execute">) {
  const claim = loaded.claim;
  if (loaded.planningOutcome?.state === "STOPPED") return {
    kind: "WORK_STOPPED",
    disposition: loaded.planningOutcome.disposition,
    next: loaded.planningOutcome.next,
    diagnosticRef: loaded.planningOutcome.diagnosticRef,
    pageState: loaded.planningOutcome.pageState,
  };
  const diagnostic = await live?.diagnoseResource?.(loaded, workerId);
  if (diagnostic) return diagnostic;
  if (loaded.execution?.executorKind === "TYPED_API") {
    return typedApi ? typedApi.execute(loaded, workerId) : { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "vnext-typed-api-runtime-not-connected" };
  }
  if (claim.allowedEffects === "READONLY" && claim.kind !== "OBSERVE_CURRENT_STATE") {
    return { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "shadow-readonly-complete" };
  }
  if (claim.kind !== "OBSERVE_CURRENT_STATE") {
    return live ? live.execute(loaded, workerId) : { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: `m3-worker-stage-not-connected:${String(claim.kind).toLowerCase()}` };
  }
  if (claim.allowedEffects === "LIVE") {
    return live
      ? live.exploreGoal(loaded, workerId)
      : { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "goal-exploration-not-connected" };
  }
  const command: BrowserExecutionCommand = {
    schemaVersion: "browser-execution-command/v1",
    executionRef: workRefAsExecutionRef(claim.workRef),
    operation: "OBSERVE_SAME_ORIGIN",
    siteId: loaded.intent.siteId,
    runId: claim.runId,
    intentId: loaded.intent.ref,
    policyVersion: loaded.intent.policyVersion,
    requestedAt: new Date().toISOString(),
    deadlineAt: claim.claimExpiresAt,
    contextGeneration: 1,
    capability: {
      scope: "BROWSER_READONLY",
      conveyorAttemptId: loaded.execution.conveyorAttemptId,
      leaseOwner: loaded.execution.leaseOwner,
      leaseGeneration: loaded.execution.leaseGeneration,
    },
    target: { canonicalOrigin: loaded.intent.canonicalOrigin, path: loaded.execution.entryPath },
  };
  const receipt = await browser.execute(command);
  if (receipt.status !== "SUCCEEDED") {
    if (receipt.failureCode !== "ROBOTS_BLOCKED" && receipt.failureCode !== "POLICY_REJECTED") {
      throw new BrowserExecutionPreflightTransientError(`BROWSER_EXECUTION_TRANSIENT:${receipt.failureCode.toLowerCase()}`);
    }
    return { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: `browser:${receipt.failureCode.toLowerCase()}` };
  }
  if (claim.allowedEffects === "READONLY") {
    return { kind: "READONLY_RESEARCH_COMPLETED", pageState: receipt.pageState, httpStatus: receipt.httpStatus };
  }
  const registration = receipt.pageState.surfaces.find((surface) => surface.active && surface.role === "REGISTRATION");
  const registrationPrefillReady = Boolean(registration && registration.commit.kind !== "NONE" && registration.commit.kind !== "UNKNOWN" && !registration.blockers.length);
  const pageState = registrationPrefillReady
    ? restateWorkerStructuredPageState(receipt.pageState, { stage: "REGISTERING", progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } })
    : receipt.pageState;
  return {
    kind: "OBSERVATION_COMPLETED",
    pageState,
    accountRoute: loaded.execution.existingCredentialRef ? "EXISTING_ACCOUNT" : "FRESH_REGISTRATION",
    registrationPrefillReady,
    existingCredentialRef: loaded.execution.existingCredentialRef,
  };
}

function workRefAsExecutionRef(workRef: string) {
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(workRef)) throw new Error("fulfillment workRef is invalid");
  return workRef;
}
