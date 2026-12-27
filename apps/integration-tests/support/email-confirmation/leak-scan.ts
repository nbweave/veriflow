import { types } from "node:util";
import { ownedMetadataProofs, isOwnedMetadataCell, type OwnedMetadataProof } from "./owned-metadata-provenance.ts";
import { nativeEventProofsWithCandidateCells, isNativeEventCell, type NativeEventProof } from "./native-event-provenance.ts";

type ScanDatabase = { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> };

/**
 * Leak scan (design section 11 item 11, review missing case 20, LEAD DECISIONS D18): no fixture token, link or code
 * may appear in ANY text or json column of the journey database, in the worker's auth-state store, or on
 * stdout/stderr. The columns are enumerated from information_schema, so a table added later is scanned too.
 * Findings name the table and column only, never the matched value.
 */
export type LeakFinding = Readonly<{ surface: string; needle: number }>;


const SCANNED_TYPES = ["text", "character varying", "character", "json", "jsonb", "ARRAY", "USER-DEFINED"];

export async function scanDatabase(prisma: ScanDatabase, needles: ReadonlyArray<string>): Promise<{ findings: LeakFinding[]; columns: number }> {
  const columns = await prisma.$queryRawUnsafe<Array<{ table_name: string; column_name: string; data_type: string }>>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
     WHERE table_schema = current_schema() AND data_type = ANY($1::text[])
     ORDER BY table_name, column_name`, SCANNED_TYPES);
  const findings: LeakFinding[] = [];
  for (const column of columns) {
    for (const [index, needle] of needles.entries()) {
      const rows = await prisma.$queryRawUnsafe<Array<{ hit: number }>>(
        `SELECT 1 AS hit FROM ${quoteIdent(column.table_name)} WHERE strpos(${quoteIdent(column.column_name)}::text, $1) > 0 LIMIT 1`, needle);
      if (rows.length) findings.push({ surface: `db:${column.table_name}.${column.column_name}`, needle: index });
    }
  }
  return { findings, columns: columns.length };
}

export function scanText(surface: string, text: string, needles: ReadonlyArray<string>): LeakFinding[] {
  return needles.flatMap((needle, index) => text.includes(needle) ? [{ surface, needle: index }] : []);
}

/**
 * Text of the worker auth-state history for the leak scan. Exactly one leaf per cookie record is left out: an own,
 * finite-number `expires` inside `storageState.cookies`. Chromium computes that number itself (creation time + the
 * site's Max-Age, in epoch seconds) and never sends it back in a request (page script may read it for non-HttpOnly
 * cookies via the Cookie Store API, but it derives from the site's own Set-Cookie). Its leading digits are therefore the wall
 * clock: every second from 1793570000 to 1793579999 starts with "179357" and so contains the fixed short code "9357".
 * Everything else is scanned exactly as before: the cookie name, value, domain, path, flags, unknown fields, a
 * string/object `expires`, the same number under any other key, every origin and localStorage entry, and every
 * history field outside storageState. A history entry, storage state or cookie that is not plain JSON data is
 * serialized whole (stricter). This mirrors, but deliberately does not import, the worker's own guard rule.
 */
export function authStateHistoryScanText(history: ReadonlyArray<unknown>): string {
  if (!plainJsonArray(history)) return JSON.stringify(history);
  return JSON.stringify(history.map(entry => {
    if (!plainJsonRecord(entry) || !plainJsonRecord(entry.storageState)) return entry;
    const cookies = entry.storageState.cookies;
    if (!plainJsonArray(cookies)) return entry;
    return { ...entry, storageState: { ...entry.storageState, cookies: cookies.map(withoutNumericCookieExpiry) } };
  }));
}

function plainJsonArray(value: unknown): value is unknown[] {
  if (types.isProxy(value)) return false;
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || "toJSON" in value) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(value);
  return keys.length === value.length + 1 && keys.every(key => typeof key === "string"
    && (key === "length" || /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < value.length)
    && Object.hasOwn(descriptors[key] ?? {}, "value"));
}

function withoutNumericCookieExpiry(cookie: unknown): unknown {
  if (!plainJsonRecord(cookie) || typeof cookie.expires !== "number" || !Number.isFinite(cookie.expires)) return cookie;
  const { expires: _browserComputedExpiry, ...scanned } = cookie;
  return scanned;
}

function plainJsonRecord(value: unknown): value is Record<string, unknown> {
  if (types.isProxy(value)) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || "toJSON" in value) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => Object.hasOwn(descriptor, "value"));
}

function quoteIdent(value: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) throw new Error("LEAK_SCAN_IDENTIFIER_INVALID");
  return `"${value}"`;
}

/**
 * Captures everything written to stdout/stderr and through console.* while active, and still passes it through.
 * The capture lives in memory only.
 */
export function captureOutput() {
  const chunks: string[] = [];
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((method) => console[method]);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { chunks.push(String(chunk)); return (stdoutWrite as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { chunks.push(String(chunk)); return (stderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
  methods.forEach((method, index) => {
    console[method] = (...args: unknown[]) => { chunks.push(args.map((arg) => typeof arg === "string" ? arg : safeJson(arg)).join(" ")); (originals[index] as (...items: unknown[]) => void)(...args); };
  });
  let stopped = false;
  return {
    text: () => chunks.join("\n"),
    stop() {
      if (stopped) return;
      stopped = true;
      process.stdout.write = stdoutWrite as typeof process.stdout.write;
      process.stderr.write = stderrWrite as typeof process.stderr.write;
      methods.forEach((method, index) => { console[method] = originals[index] as never; });
    },
  };
}

function safeJson(value: unknown) {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** Short decimal OTPs can coincide with non-secret SHA/identifier digits. Classify only an exact native event-ID
 * namespace, or a source-bound value verified by recomputation and producer relationships. Shape/path alone is not
 * proof for JSON fields; code-bearing names, paths, values and storage never get this exemption.
 * Both the raw row-match count and every classified hash path are returned, so a short-code scan never hides hits. */
export function classifyShortCodeOccurrences(value: unknown, code: string, field = "", path = "root", source = "", proof?: NativeEventProof | OwnedMetadataProof): { leaks: string[]; hashes: string[] } {
  if (typeof value === "string") {
    if (!value.includes(code)) return { leaks: [], hashes: [] };
    // These are source-proven generated fields, not arbitrary "hash" keys in user content or whole JSON columns.
    const owned = isOwnedMetadataCell(proof, source, path, value);
    const native = source === "PlatformRunEvent.payload" && isNativeEventCell(proof, path, value);
    const nativeScalarEventId = source === "PlatformRunEvent.id" && path === "root" && (
      /^(?:fulfillment_accepted_|fulfillment_state_|fulfillment_settled_|fulfillment_mutation_crash_recovery_|fulfillment_submitted_login_mail_recovery_|fulfillment_claim_|fulfillment_claim_renewal_|fulfillment_reconciliation_reauthorized_|planning_attempt_|planning_plan_|planning_outcome_|fulfillment_sps_|adapter_research_|verification_artifact_|verification_artifact_consumed_|work_)[a-f0-9]{48}$/u.test(value)
      || /^verification_artifact_claim_[a-f0-9]{64}$/u.test(value));
    if (owned || native || nativeScalarEventId) return { leaks: [], hashes: [path] };
    return { leaks: [path], hashes: [] };
  }
  if (Array.isArray(value)) return value.reduce((out, item, index) => {
    const found = classifyShortCodeOccurrences(item, code, field, `${path}.${index}`, source, proof); return { leaks: [...out.leaks, ...found.leaks], hashes: [...out.hashes, ...found.hashes] };
  }, { leaks: [] as string[], hashes: [] as string[] });
  if (value && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      let serialized = ""; try { serialized = JSON.stringify(value); } catch { return { leaks: [path], hashes: [] }; }
      return serialized.includes(code) || String(value).includes(code) ? { leaks: [path], hashes: [] } : { leaks: [], hashes: [] };
    }
    return Object.entries(value).reduce((out, [key, item]) => {
      // A property name is data too. Never echo a matched/unknown key into a diagnostic, or let dots/numeric object
      // keys impersonate canonical path segments (array indices below remain structural).
      const keyMatches = key.includes(code);
      const safeKey = !keyMatches && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ? key : "[key]";
      const childPath = `${path}.${safeKey}`;
      const found = classifyShortCodeOccurrences(item, code, key, childPath, source, proof);
      return { leaks: [...out.leaks, ...(keyMatches ? [childPath] : []), ...found.leaks], hashes: [...out.hashes, ...found.hashes] };
    }, { leaks: [] as string[], hashes: [] as string[] });
  }
  return String(value).includes(code) ? { leaks: [path], hashes: [] } : { leaks: [], hashes: [] };
}

/** Exact read-only context shared with retained-data diagnostic audits. Returned handles keep private leaf
 * authority; callers receive no grant by editing a diagnostic map or reconstructing a plain object. */
export async function loadShortCodeProofs(prisma: ScanDatabase): Promise<{ ownedProofs: ReadonlyMap<string, OwnedMetadataProof>; nativeProofs: ReadonlyMap<string, NativeEventProof> }> {
  const metadataRows = {
    sites: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","domain" FROM "Site"`),
    permissions: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","siteId","evidenceType","evidenceReference","registrySource","registryDigest","registryRow","scope","documentHash","validUntil","revokedAt","note","appliedByUserId","writerId","sourceLane","intentId","runId","cohortId","policyVersion","mutationIntentId","ownershipChallengeId" FROM "SitePermissionEvidence"`),
    candidates: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","siteId","candidateRef","contract","validation","acceptedEvidenceManifestId","manifestHash","snapshotHash" FROM "VNextAdapterCandidateDraft"`),
    observations: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","siteId","sourceUrl","finalUrl","observedAt","mode","httpStatus","visitedUrls","redirects","pageSummaries","observedEntrypoints","requestCount","pagesAttempted","pagesSucceeded","sanitizationVersion","contentHash","blockedReason","policyUncertain","observedTargets","forms","buttons","labels","roles","placeholders","captchaMarkers","frameworkHints","placementSurfaces" FROM "AnonymousSiteEnrichment"`),
    packages: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","domain","schemaVersion","facts","packageHash","provenance","resultId","terminalStatus","visitedUrls","redirects","counters" FROM "SiteEvidencePackage"`),
    qualifications: await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "EvidenceQualification"`),
    manifests: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","domain","schemaVersion","packages","manifestHash" FROM "AcceptedEvidenceManifest"`),
    audits: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","action","entity","entityId","metadata" FROM "AuditEvent"`),
    conveyors: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","policy","targetLinkId" FROM "PlacementConveyor"`),
    attempts: await prisma.$queryRawUnsafe<any[]>(`SELECT a."id",a."platformRunId",a."conveyorId",a."domain",a."siteId",a."route",a."blockerDetail",t."id" AS "targetLinkId" FROM "PlacementConveyorAttempt" a LEFT JOIN "PlacementConveyor" c ON c."id"=a."conveyorId" LEFT JOIN "TargetLink" t ON t."id"=c."targetLinkId"`),
    mutations: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","dispatchReceiptRef","runId","conveyorAttemptId","siteId","cohortId","fulfillmentRef","writerId","sourceLane","policyVersion","operation","logicalMutationOrdinal","idempotencyKey","budgetReservationId","observationId","currentEvidenceHash","contextGeneration","targetLinkId","targetRef","subjectRef","status","settlementReceiptRef","reconciliationCode","dispatchedAt" FROM "PlacementMutationIntent"`),
    budgets: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","intentRef","runId","cohortId","mutationIntentId","budgetScopeRef","operation","provider","ordinal","policyVersion","reservationKey","status","writerId","sourceLane",jsonb_build_object('costState',"usageReceipt"->>'costState','basis',"usageReceipt"->>'basis','kind',"usageReceipt"->>'kind','fact',"usageReceipt"->>'fact','tariffVersion',"usageReceipt"->>'tariffVersion') AS "usageReceipt" FROM "BudgetLedgerEntry"`),
    mailboxLeases: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","ownerIdentity","domain","siteId","registrationPlanHash","emailAccountId","sourceLane","runId","expiresAt" FROM "RegistrationMailboxLease"`),
    mailboxAllocations: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","schemaVersion","ownerIdentity","domain","siteId","registrationPlanHash","emailAccountId","leaseId","sourceLane","runId","selectionPolicyRevision","selectionRank","allocationHash" FROM "RegistrationMailboxAllocationReceipt"`),
    mailReservations: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","schemaVersion","domain","siteId","registrationPlanHash","emailAccountId","mailboxBindingHash","executionOperationHash","reservationHash","manifestHash","authorityHash","snapshotHash","purposeRevision","policyRevision","freshnessAfter","allowedHosts","allowedHostsHash","expiresAt" FROM "RegistrationMailReservationReceipt"`),
    mailLifecycles: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","receiptId","executionOperationHash","brokerReservationId","expiresAt" FROM "RegistrationMailReservationLifecycle"`),
    // Identity metadata only: no secretRef, mailbox, password, encrypted value or credential body is loaded.
    credentialMetadata: await prisma.$queryRawUnsafe<any[]>(`SELECT "id","siteId","intentId","runId","cohortId","policyVersion","writerId","sourceLane","mutationIntentId","status","emailAccountId","registrationPlanHash","registrationBindingHash","registrationOwnerIdentity","registrationLeaseId","registrationReceiptId" FROM "SiteAccountCredential"`),
  };
  const nativeRows = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","runId","eventType","payload","writerId","sourceLane","intentId","cohortId","policyVersion","sequence" FROM "PlatformRunEvent" ORDER BY "runId","sequence"`);
  const runs = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","intentId","siteId","cohortId","policyVersion","sourceLane","entityId","adapterVersionId" FROM "PlatformRun"`);
  const ownedProofs = ownedMetadataProofs({ ...metadataRows, nativeEvents: nativeRows, nativeRuns: runs });
  const nativeProofs = await nativeEventProofsWithCandidateCells(nativeRows, runs, metadataRows.mutations, metadataRows.attempts, metadataRows.credentialMetadata, {candidates:metadataRows.candidates,conveyors:metadataRows.conveyors});
  return { ownedProofs, nativeProofs };
}

export async function scanDatabaseShortCode(prisma: ScanDatabase, code: string) {
  if (!/^[0-9]{4,8}(?![\s\S])/u.test(code)) throw new Error("SHORT_CODE_SCAN_SHAPE");
  const columns = await prisma.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(`SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND data_type=ANY($1::text[]) ORDER BY table_name,column_name`, SCANNED_TYPES);
  const {ownedProofs,nativeProofs}=await loadShortCodeProofs(prisma);
  const findings: LeakFinding[] = []; const classifiedHashes: Array<{ surface: string; paths: string[] }> = []; let rawMatchingRows = 0;
  for (const column of columns) {
    const rows = await prisma.$queryRawUnsafe<Array<{ value: unknown; id?: string }>>(`SELECT ${["PlatformRunEvent","VNextAdapterCandidateDraft","AnonymousSiteEnrichment","SiteEvidencePackage","EvidenceQualification","AcceptedEvidenceManifest","AuditEvent","PlacementConveyor","PlacementConveyorAttempt","PlacementMutationIntent","BudgetLedgerEntry","SiteAccountCredential","RegistrationMailboxLease","RegistrationMailboxAllocationReceipt","RegistrationMailReservationReceipt","RegistrationMailReservationLifecycle","SitePermissionEvidence"].includes(column.table_name) ? '"id", ' : ""}${quoteIdent(column.column_name)} AS value FROM ${quoteIdent(column.table_name)} WHERE strpos(${quoteIdent(column.column_name)}::text,$1)>0`, code);
    rawMatchingRows += rows.length;
    for (const row of rows) {
      const classified = classifyShortCodeOccurrences(row.value, code, column.column_name, "root", `${column.table_name}.${column.column_name}`, row.id ? column.table_name === "PlatformRunEvent" ? nativeProofs.get(row.id) : ownedProofs.get(`${column.table_name}.${column.column_name}|${row.id}`) : undefined);
      const surface = `db:${column.table_name}.${column.column_name}`;
      // The SQL predicate already proved a raw match. Unknown/unrepresented scalars or structures never vanish.
      if (classified.leaks.length || classified.hashes.length === 0) findings.push({ surface, needle: 0 });
      if (classified.hashes.length) classifiedHashes.push({ surface, paths: classified.hashes });
    }
  }
  return { findings, classifiedHashes, rawMatchingRows, columns: columns.length };
}

/** Exact primitive decimal/span math only. This is neither a source proof nor a numeric exemption. A collector
 * must independently own the actual SQL row/cell/type/typmod and lossless server/JSON/client round trips before
 * recording a separate rendering reason. Generic string/key/cookie/hash classification never consumes this. */
export function sqlNumericPaddingFacts(wire:unknown,canonical:unknown,client:unknown,needle:unknown,precision:unknown,scale:unknown){
  const no=()=>Object.freeze({exactRendering:false,canonicalNeedleAbsent:false,allMatchesInPadding:false,spans:Object.freeze([] as Array<Readonly<{start:number;end:number}>>)});
  if(precision!==12||scale!==6||typeof wire!=="string"||typeof canonical!=="string"||typeof client!=="string"||typeof needle!=="string"
    ||wire.length>14||canonical.length>14||client.length>14||!/^[0-9]{4,8}(?![\s\S])/u.test(needle))return no();
  const rendered=/^(-?)(0|[1-9]\d{0,5})\.(\d{6})$/u.exec(wire),base=/^(-?)(0|[1-9]\d{0,5})(?:\.(\d{0,5}[1-9]))?$/u.exec(canonical);
  if(!rendered||!base||canonical==="-0"||client!==canonical)return no();
  const fraction=base[3]??"",expected=base[1]+base[2]+"."+fraction.padEnd(6,"0");
  const coefficient=(negative:string,integer:string,part:string)=>BigInt((negative||"")+integer+part.padEnd(6,"0"));
  if(wire!==expected||coefficient(rendered[1]!,rendered[2]!,rendered[3]!)!==coefficient(base[1]!,base[2]!,fraction))return no();
  const paddingStart=wire.length-(6-fraction.length),spans:Array<Readonly<{start:number;end:number}>>=[];
  for(let at=wire.indexOf(needle);at>=0;at=wire.indexOf(needle,at+1))spans.push(Object.freeze({start:at,end:at+needle.length}));
  return Object.freeze({exactRendering:true,canonicalNeedleAbsent:!canonical.includes(needle),
    allMatchesInPadding:spans.length>0&&spans.every(span=>span.start>=paddingStart&&span.end<=wire.length),spans:Object.freeze(spans)});
}
