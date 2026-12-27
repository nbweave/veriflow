import type { StructuredPageState, VNextTypedApiContract, VNextTypedApiValueRef } from "@veriflow/shared";
import type { PlacementFulfillmentApiRepository } from "./placement-fulfillment-api-repository";
import { FulfillmentRuntimeTransientError, type FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { FulfillmentTypedApiSecretStore } from "./fulfillment-typed-api-secret-store";
import {
  typedAccountProofState,
  typedExistingAccountObservationState,
  typedDigest,
  typedPlacementActionId,
  typedPlacementState,
  typedRegistrationActionId,
  typedRegistrationState,
} from "./fulfillment-typed-api-state";
import { FulfillmentTypedApiTransportError, type FulfillmentTypedApiTransport } from "./fulfillment-typed-api-transport";

type LoadedClaim = any;

export class FulfillmentTypedApiRuntime {
  constructor(
    private readonly repository: Pick<PlacementFulfillmentApiRepository, "admit" | "bindRegistrationResources" | "markRegistrationSubmitted" | "preparePlan" | "plan">,
    private readonly publicVerifier: Pick<FulfillmentLiveBrowserRuntime, "execute">,
    private readonly transport: FulfillmentTypedApiTransport,
    private readonly secrets: Pick<FulfillmentTypedApiSecretStore, "save" | "load" | "loadExisting"> = new FulfillmentTypedApiSecretStore(),
  ) {}

  async execute(loaded: LoadedClaim, workerId: string) {
    const contract = typedContract(loaded);
    if (loaded.claim.kind === "VERIFY_PUBLIC") return this.publicVerifier.execute(loaded, workerId);
    if (!this.transport.available) return stopped("VNEXT_TYPED_API_EGRESS_NOT_AUTHORIZED");
    if (loaded.claim.kind === "OBSERVE_CURRENT_STATE") return observation(loaded, contract);
    if (loaded.claim.kind === "REGISTER") return this.register(loaded, workerId, contract);
    if (loaded.claim.kind === "CLEAN_LOGIN") return this.accountProof(loaded, contract);
    if (loaded.claim.kind === "PLACE") return this.place(loaded, workerId, contract);
    if (loaded.claim.kind === "RECONCILE") return this.reconcile(loaded, workerId, contract);
    return stopped(`TYPED_API_STAGE_NOT_SUPPORTED:${String(loaded.claim.kind)}`);
  }

  private async register(loaded: LoadedClaim, workerId: string, contract: VNextTypedApiContract) {
    const state = typedRegistrationState(loaded, contract, "REGISTRATION_PREFILL_READY");
    const resources = await this.repository.bindRegistrationResources(loaded.claim.workRef, { workerId, pageState: state });
    const credentialRef = String(resources?.credential?.credentialId ?? "");
    const accountSlug = safeAccountSlug(resources?.credential?.loginIdentifier);
    if (!opaque(credentialRef) || !accountSlug) return stopped("TYPED_API_REGISTRATION_RESOURCE_INVALID", state);
    await this.assertPlanned(loaded, workerId, state, "REGISTRATION", typedRegistrationActionId(contract));
    const admission = await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: typedRegistrationActionId(contract), pageState: state });
    try {
      const response = await this.transport.execute({ contract, operation: contract.operations.registration, values: values(loaded, { ACCOUNT_SLUG: accountSlug }) });
      const token = stringAt(response, contract.operations.registration.responseSecretPath);
      if (!token) return uncertain("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, credentialRef, null, null);
      const authStateRef = await this.secrets.save(binding(loaded, contract, credentialRef), token);
      if (resources?.credential?.credentialSecretRef !== authStateRef) throw new Error("VNEXT_TYPED_API_SECRET_REF_MISMATCH");
      await this.repository.markRegistrationSubmitted(loaded.claim.workRef, { workerId, credentialId: credentialRef, mutationIntentRef: admission.mutationIntentRef });
      return {
        kind: "REGISTRATION_COMPLETED",
        pageState: typedRegistrationState(loaded, contract, "REGISTRATION_SUBMITTED", "ACCOUNT", 2),
        credentialRef,
        mailboxLeaseRef: null,
        authStateRef,
        mutationIntentRef: admission.mutationIntentRef,
        verificationRequired: false,
      };
    } catch (error) {
      if (notDispatched(error)) return dispatchNotStarted("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, error);
      return uncertain("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, credentialRef, null, null);
    }
  }

  private async accountProof(loaded: LoadedClaim, contract: VNextTypedApiContract) {
    const credentialRef = currentCredentialRef(loaded);
    const authStateRef = currentAuthStateRef(loaded);
    if (!credentialRef || !authStateRef) return stopped("TYPED_API_ACCOUNT_SECRET_NOT_BOUND");
    try {
      const token = await loadToken(this.secrets, loaded, contract, credentialRef, authStateRef);
      const response = await this.transport.execute({ contract, operation: contract.operations.accountProof, values: values(loaded, { API_CREDENTIAL: token }) });
      if (!scalarAt(response, contract.operations.accountProof.responseProofPath)) return stopped("TYPED_API_ACCOUNT_PROOF_MISSING");
      const generation = Math.max(3, Number(loaded.current.latestPageState?.session?.contextGeneration ?? 0) + 1);
      return {
        kind: "CLEAN_LOGIN_COMPLETED",
        pageState: typedAccountProofState(loaded, contract, generation),
        accountProofRef: `account-proof:${typedDigest({ fulfillmentRef: loaded.claim.fulfillmentRef, contractHash: contract.contractHash, generation })}`,
        credentialRef,
        authStateRef,
        mutationIntentRef: null,
        freshContextGeneration: generation,
      };
    } catch (error) {
      throw transient("TYPED_API_ACCOUNT_PROOF", error);
    }
  }

  private async place(loaded: LoadedClaim, workerId: string, contract: VNextTypedApiContract) {
    assertTypedApiPlacementPayload(loaded);
    const credentialRef = currentCredentialRef(loaded);
    const authStateRef = currentAuthStateRef(loaded);
    if (!credentialRef || !authStateRef) return stopped("TYPED_API_ACCOUNT_SECRET_NOT_BOUND");
    const state = typedPlacementState(loaded, contract, "NOT_STARTED");
    let token: string;
    try { token = await loadToken(this.secrets, loaded, contract, credentialRef, authStateRef); }
    catch (error) { throw transient("TYPED_API_PLACEMENT_SECRET_LOAD", error); }
    await this.assertPlanned(loaded, workerId, state, "PLACEMENT", typedPlacementActionId(contract));
    const admission = await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: typedPlacementActionId(contract), pageState: state });
    try {
      const response = await this.transport.execute({ contract, operation: contract.operations.placement, values: values(loaded, { API_CREDENTIAL: token }) });
      const publicUrl = exactPublicUrl(stringAt(response, contract.operations.placement.responsePublicUrlPath), contract.exactDomain);
      if (!publicUrl) return uncertain("PLACEMENT_WRITE", state, admission.mutationIntentRef, credentialRef, null, null, authStateRef);
      return {
        kind: "PLACEMENT_COMPLETED",
        pageState: typedPlacementState(loaded, contract, "UNCERTAIN"),
        mutationIntentRef: admission.mutationIntentRef,
        publicUrl,
        persistence: "UNCERTAIN",
        dispatch: "CONFIRMED",
      };
    } catch (error) {
      if (notDispatched(error)) return dispatchNotStarted("PLACEMENT_WRITE", state, admission.mutationIntentRef, error);
      return uncertain("PLACEMENT_WRITE", state, admission.mutationIntentRef, credentialRef, null, null, authStateRef);
    }
  }

  private async reconcile(loaded: LoadedClaim, workerId: string, contract: VNextTypedApiContract) {
    if (loaded.current.pendingReconciliation === "PUBLIC_VERIFICATION") return this.publicVerifier.execute(loaded, workerId);
    const prior = loaded.current.latestPageState as StructuredPageState | null;
    const operation = loaded.current.pendingReconciliation;
    if (!prior || !operation) return stopped("TYPED_API_RECONCILIATION_CONTEXT_REQUIRED");
    if (operation !== "PLACEMENT_WRITE") return { kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl: null };
    const credentialRef = currentCredentialRef(loaded);
    const authStateRef = currentAuthStateRef(loaded);
    if (!credentialRef || !authStateRef) return { kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl: loaded.current.candidatePublicUrl ?? null };
    try {
      const token = await loadToken(this.secrets, loaded, contract, credentialRef, authStateRef);
      const response = await this.transport.execute({ contract, operation: contract.operations.placementReconcile, values: values(loaded, { API_CREDENTIAL: token }) });
      const collection = arrayAt(response, contract.operations.placementReconcile.responseCollectionPath);
      const title = placementTitle(loaded);
      const matches = collection.filter((item) => record(item)?.[contract.operations.placementReconcile.matchField] === title);
      const publicUrl = matches.length === 1 ? exactPublicUrl(record(matches[0])?.[contract.operations.placementReconcile.publicUrlField], contract.exactDomain) : null;
      return {
        kind: "RECONCILIATION_COMPLETED",
        operation,
        outcome: publicUrl ? "EFFECT_EXISTS" : matches.length === 0 ? "EFFECT_ABSENT" : "INDETERMINATE",
        pageState: typedPlacementState(loaded, contract, publicUrl ? "PROVEN" : "FAILED", Math.max(5, prior.session.contextGeneration + 1)),
        publicUrl,
      };
    } catch (error) {
      throw transient("TYPED_API_PLACEMENT_RECONCILIATION", error);
    }
  }

  private async assertPlanned(loaded: LoadedClaim, workerId: string, state: StructuredPageState, planType: "REGISTRATION" | "PLACEMENT", mutationActionId: string) {
    const prepared = await this.repository.preparePlan(loaded.claim.workRef, { workerId, pageState: state, planType });
    renewDeadline(loaded, prepared?.claimExpiresAt);
    const result = await this.repository.plan(loaded.claim.workRef, { workerId, pageState: state, planType });
    renewDeadline(loaded, result?.claimExpiresAt);
    if (result?.state === "STOPPED") throw new Error(`VNEXT_TYPED_API_PLAN_STOPPED:${String(result.diagnosticRef ?? "UNKNOWN")}`);
    const actionIds = new Set((result?.plan?.nodes ?? []).flatMap((node: any) => node?.kind === "BROWSER_ACTION" && typeof node.actionId === "string" ? [node.actionId] : []));
    if (!actionIds.has(mutationActionId)) throw new Error("VNEXT_TYPED_API_PLAN_MISMATCH");
  }
}

function observation(loaded: LoadedClaim, contract: VNextTypedApiContract) {
  const existingCredentialRef = loaded.execution?.accountRouteKind === "EXISTING_CREDENTIAL" ? currentCredentialRef(loaded) : null;
  if (existingCredentialRef) return {
    kind: "OBSERVATION_COMPLETED",
    pageState: typedExistingAccountObservationState(loaded, contract),
    accountRoute: "EXISTING_ACCOUNT",
    registrationPrefillReady: false,
    existingCredentialRef,
  };
  return {
    kind: "OBSERVATION_COMPLETED",
    pageState: typedRegistrationState(loaded, contract, "REGISTRATION_PREFILL_READY"),
    accountRoute: "FRESH_REGISTRATION",
    registrationPrefillReady: true,
    existingCredentialRef: null,
  };
}

function typedContract(loaded: LoadedClaim): VNextTypedApiContract {
  const contract = loaded.execution?.typedApiContract;
  if (loaded.execution?.executorKind !== "TYPED_API" || !contract || contract.exactDomain !== loaded.intent?.domain) throw new Error("VNEXT_TYPED_API_EXECUTION_AUTHORITY_INVALID");
  return contract;
}

function values(loaded: LoadedClaim, override: Partial<Record<VNextTypedApiValueRef, string>>): Record<VNextTypedApiValueRef, string> {
  assertTypedApiPlacementPayload(loaded);
  const targetUrl = String(loaded.execution.targetLink.url);
  const anchor = String(loaded.execution.targetLink.anchor ?? targetUrl).trim().slice(0, 160);
  const description = typeof loaded.execution.targetLink.description === "string" ? loaded.execution.targetLink.description.trim().slice(0, 8_000) : "";
  const document = [
    ...(description ? [{ tag: "p", children: [description] }] : []),
    { tag: "p", children: [{ tag: "a", attrs: { href: targetUrl }, children: [anchor] }] },
  ];
  return {
    ACCOUNT_SLUG: "",
    DISPLAY_NAME: anchor.slice(0, 48) || "VeriFlow",
    API_CREDENTIAL: "",
    PLACEMENT_TITLE: placementTitle(loaded),
    PLACEMENT_DOCUMENT_JSON: JSON.stringify(document),
    ...override,
  };
}

function assertTypedApiPlacementPayload(loaded: LoadedClaim) {
  if (loaded.execution?.targetLink?.renderedContent) throw new Error("TYPED_API_APPROVED_RENDERED_CONTENT_UNSUPPORTED");
}

function placementTitle(loaded: LoadedClaim) {
  return `VeriFlow ${typedDigest({ fulfillmentRef: loaded.claim.fulfillmentRef, target: loaded.execution.targetLink.url }).slice(0, 20)}`;
}

function binding(loaded: LoadedClaim, contract: VNextTypedApiContract, credentialRef: string) {
  return { fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef, contractHash: contract.contractHash };
}

function currentCredentialRef(loaded: LoadedClaim) {
  const value = loaded.execution?.credential?.credentialId ?? loaded.current?.credentialRef;
  return opaque(value) ? value : null;
}

function currentAuthStateRef(loaded: LoadedClaim) {
  const value = loaded.execution?.authStateRef ?? (loaded.execution?.credential?.kind === "EXISTING_ACCOUNT" ? loaded.execution.credential.credentialSecretRef : null);
  return typeof value === "string" && /^fulfillment_auth_[a-f0-9]{40}$/u.test(value) ? value : null;
}

async function loadToken(
  secrets: Pick<FulfillmentTypedApiSecretStore, "load" | "loadExisting">,
  loaded: LoadedClaim,
  contract: VNextTypedApiContract,
  credentialRef: string,
  authStateRef: string,
) {
  return loaded.execution?.credential?.kind === "EXISTING_ACCOUNT"
    ? secrets.loadExisting(authStateRef, { siteId: loaded.intent.siteId, credentialRef, contractHash: contract.contractHash })
    : secrets.load(authStateRef, binding(loaded, contract, credentialRef));
}

function safeAccountSlug(value: unknown) {
  const slug = typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9_]/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 32) : "";
  return /^[a-z0-9_]{1,32}$/u.test(slug) ? slug : null;
}

function exactPublicUrl(value: unknown, exactDomain: string) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.toLowerCase() === exactDomain && !url.username && !url.password && !url.port && !url.search && !url.hash ? url.href : null;
  } catch { return null; }
}

function stringAt(value: unknown, path: readonly string[]) {
  const found = at(value, path);
  return typeof found === "string" && found.length <= 8_192 ? found : null;
}

function scalarAt(value: unknown, path: readonly string[]) {
  const found = at(value, path);
  return typeof found === "string" && found.length <= 8_192 || typeof found === "number" && Number.isFinite(found) ? found : null;
}

function arrayAt(value: unknown, path: readonly string[]) {
  const found = at(value, path);
  return Array.isArray(found) && found.length <= 100 ? found : [];
}

function at(value: unknown, path: readonly string[]) {
  let current: unknown = value;
  for (const key of path) {
    const object = record(current);
    if (!object || !Object.hasOwn(object, key)) return null;
    current = object[key];
  }
  return current;
}

function record(value: unknown): Record<string, any> | null {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : null;
}

function opaque(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/u.test(value);
}

function stopped(code: string, pageState?: StructuredPageState) {
  return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: code.toLowerCase(), ...(pageState ? { pageState } : {}) };
}

function uncertain(operation: "REGISTRATION_SUBMIT" | "PLACEMENT_WRITE", pageState: StructuredPageState, mutationIntentRef: string, credentialRef: string | null, mailboxLeaseRef: string | null, publicUrl: string | null, authStateRef?: string | null) {
  return { kind: "MUTATION_DISPATCH_UNCERTAIN", operation, pageState, mutationIntentRef, credentialRef, mailboxLeaseRef, publicUrl, ...(authStateRef ? { authStateRef } : {}) };
}

function dispatchNotStarted(operation: "REGISTRATION_SUBMIT" | "PLACEMENT_WRITE", pageState: StructuredPageState, mutationIntentRef: string, error: FulfillmentTypedApiTransportError) {
  return {
    kind: "MUTATION_DISPATCH_NOT_STARTED",
    operation,
    pageState,
    mutationIntentRef,
    disposition: error.disposition,
    next: error.disposition === "TRANSIENT" ? "RETRY_LATER" : error.disposition === "POLICY" ? "NONE" : "NEW_INTENT",
    diagnosticRef: `typed-api:${error.code.toLowerCase().replace(/[^a-z0-9:_-]+/gu, "-").slice(0, 100)}`,
  };
}

function notDispatched(error: unknown): error is FulfillmentTypedApiTransportError {
  return error instanceof FulfillmentTypedApiTransportError && error.dispatchState === "NOT_DISPATCHED";
}

function transient(scope: string, error: unknown) {
  return new FulfillmentRuntimeTransientError(`${scope}:${error instanceof Error ? error.name : "ERROR"}`);
}

function renewDeadline(loaded: LoadedClaim, raw: unknown) {
  const current = Date.parse(String(loaded.claim.claimExpiresAt ?? ""));
  const renewed = Date.parse(String(raw ?? ""));
  if (Number.isFinite(current) && Number.isFinite(renewed) && renewed > current && renewed <= Date.now() + 60 * 60_000) loaded.claim.claimExpiresAt = new Date(renewed).toISOString();
}
