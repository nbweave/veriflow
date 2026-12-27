import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { ExecutionPlanner } from "./platform-placement-fulfillment";
import {
  compileVNextSemanticAdapter,
  mergeObservedRouteActions,
  parseVNextSemanticAdapter,
  planVNextSemanticReplay,
  vNextSemanticActionAuthorityKey,
  type VNextSemanticAction,
} from "./platform-vnext-semantic-adapter";

/**
 * Q7 (DECISIONS-FINAL.md): served `mergeObservedRouteActions` (41413ee) ported verbatim into compile.
 * - The first describe is the served one (served platform-placement-fulfillment.test.ts "merging observed actions into
 *   seeded routes"), verbatim.
 * - R1: without a seeded FILL/NON_MUTATING_CONTROL/LOGIN_IDENTIFIER entry, the merge is main's per-record exact-key
 *   dedupe (differential against an inline copy of main's loop) and compile gives the contractHash (or the refusal) that
 *   main's own compile code gave for the same inputs (pinned below).
 * - The ruled R1 exception (only with a seeded LOGIN_IDENTIFIER and an observed EMAIL/USERNAME fill) is pinned explicitly.
 */
describe("merging observed actions into seeded routes", () => {
  const act = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily = `family:${valueRef ?? derivedIntent}`) =>
    ({ tool, derivedIntent, valueRef, semanticFamily }) as never;
  const fill = (valueRef: string) => act("FILL", "NON_MUTATING_CONTROL", valueRef);
  const refs = (route: Array<{ tool: string; derivedIntent: string; valueRef: string | null }>) => route.map((action) => `${action.tool}:${action.valueRef ?? action.derivedIntent}`);

  it("lets a seeded LOGIN_IDENTIFIER stand for the one observed identifier", () => {
    expect(refs(mergeObservedRouteActions([fill("LOGIN_IDENTIFIER"), fill("PASSWORD")], [fill("EMAIL"), fill("PASSWORD")]))).toEqual(["FILL:LOGIN_IDENTIFIER", "FILL:PASSWORD"]);
    // The same identifier observed again, as by a second plan of the same type, is still the one it covers.
    expect(refs(mergeObservedRouteActions([fill("LOGIN_IDENTIFIER")], [fill("EMAIL"), fill("EMAIL")]))).toEqual(["FILL:LOGIN_IDENTIFIER"]);
  });

  it("never lets an identifier the run observed absorb a later one (review B1)", () => {
    expect(refs(mergeObservedRouteActions([], [fill("LOGIN_IDENTIFIER"), fill("EMAIL"), fill("PASSWORD"), act("CLICK", "REGISTRATION_SUBMIT", null)])))
      .toEqual(["FILL:LOGIN_IDENTIFIER", "FILL:EMAIL", "FILL:PASSWORD", "CLICK:REGISTRATION_SUBMIT"]);
  });

  it("never folds two distinct observed identifiers into one seeded entry (review M1)", () => {
    expect(refs(mergeObservedRouteActions([fill("LOGIN_IDENTIFIER"), fill("PASSWORD")], [fill("EMAIL"), fill("USERNAME"), fill("PASSWORD")])))
      .toEqual(["FILL:LOGIN_IDENTIFIER", "FILL:PASSWORD", "FILL:USERNAME"]);
  });

  it("is directional: a concrete seeded fill never stands for a generic or a different observed one", () => {
    expect(refs(mergeObservedRouteActions([fill("EMAIL")], [fill("LOGIN_IDENTIFIER")]))).toEqual(["FILL:EMAIL", "FILL:LOGIN_IDENTIFIER"]);
    expect(refs(mergeObservedRouteActions([fill("PASSWORD")], [fill("PASSWORD_CONFIRMATION")]))).toEqual(["FILL:PASSWORD", "FILL:PASSWORD_CONFIRMATION"]);
    expect(refs(mergeObservedRouteActions([fill("EMAIL")], [fill("USERNAME")]))).toEqual(["FILL:EMAIL", "FILL:USERNAME"]);
  });

  it("never merges distinct privileged actions", () => {
    expect(refs(mergeObservedRouteActions([act("CLICK", "LOGIN_SUBMIT", null)], [act("CLICK", "REGISTRATION_SUBMIT", null)]))).toEqual(["CLICK:LOGIN_SUBMIT", "CLICK:REGISTRATION_SUBMIT"]);
    expect(refs(mergeObservedRouteActions([act("CLICK", "PLACEMENT_WRITE", null)], [act("CLICK", "EMAIL_VERIFICATION_SUBMIT", null)]))).toEqual(["CLICK:PLACEMENT_WRITE", "CLICK:EMAIL_VERIFICATION_SUBMIT"]);
    expect(refs(mergeObservedRouteActions([act("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER")], [act("CLICK", "LOGIN_SUBMIT", "EMAIL")]))).toEqual(["FILL:LOGIN_IDENTIFIER", "CLICK:EMAIL"]);
  });

  it("keeps the seed untouched and in order", () => {
    const seeded = [act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN"), fill("LOGIN_IDENTIFIER")] as Array<{ valueRef: string | null }>;
    const merged = mergeObservedRouteActions(seeded as never, [fill("EMAIL")]);
    expect(merged).not.toBe(seeded);
    expect(merged[0]).not.toBe(seeded[0]);
    expect(seeded.map((action) => action.valueRef)).toEqual([null, "LOGIN_IDENTIFIER"]);
  });
});

const sem = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily }) as VNextSemanticAction;

/** Inline copy of main's (eca05529d7ab) compile merge: the route starts as a copy of the seed, and every observed action
 * of every recorded plan of that type, in order, is appended unless an entry with the same authority key is present. */
function mainIncrementalMerge(seeded: readonly VNextSemanticAction[], records: ReadonlyArray<readonly VNextSemanticAction[]>) {
  const route: VNextSemanticAction[] = seeded.map((action) => ({ tool: action.tool, derivedIntent: action.derivedIntent, valueRef: action.valueRef, semanticFamily: action.semanticFamily }));
  for (const observed of records) {
    for (const semantic of observed) {
      if (!route.some((candidate) => vNextSemanticActionAuthorityKey(candidate) === vNextSemanticActionAuthorityKey(semantic))) route.push(semantic);
    }
  }
  return route;
}
const plain = (route: readonly VNextSemanticAction[]) => route.map((action) => [action.tool, action.derivedIntent, action.valueRef, action.semanticFamily]);
const isFill = (action: VNextSemanticAction, valueRefs: readonly string[]) => action.tool === "FILL" && action.derivedIntent === "NON_MUTATING_CONTROL" && valueRefs.includes(String(action.valueRef));

describe("R1: the served merge equals main's incremental merge unless a seeded LOGIN_IDENTIFIER covers an observed identifier", () => {
  const ALPHABET = [
    sem("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"),
    sem("FILL", "NON_MUTATING_CONTROL", "EMAIL", "fill-email"),
    sem("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME"),
    sem("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER", "FIELD:LOGIN_IDENTIFIER"),
    sem("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"),
    sem("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN"),
    sem("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN"),
    sem("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTER"),
  ];
  const sequences: VNextSemanticAction[][] = [[]];
  for (let length = 1; length <= 3; length += 1) {
    for (const prefix of sequences.filter((sequence) => sequence.length === length - 1)) {
      for (const action of ALPHABET) sequences.push([...prefix, action]);
    }
  }

  it("enumerates every seed and observation of length 0..3: equal output without the cover precondition; every difference has it", () => {
    let compared = 0;
    let differing = 0;
    let preconditioned = 0;
    const unexpected: unknown[] = [];
    for (const seeded of sequences) {
      const seededGeneric = seeded.some((action) => isFill(action, ["LOGIN_IDENTIFIER"]));
      for (const observed of sequences) {
        const precondition = seededGeneric && observed.some((action) => isFill(action, ["EMAIL", "USERNAME"]));
        const served = JSON.stringify(plain(mergeObservedRouteActions(seeded, observed)));
        const main = JSON.stringify(plain(mainIncrementalMerge(seeded, [observed])));
        // main merged per recorded plan: the same observation recorded as two plans of one type merges identically.
        const split = Math.floor(observed.length / 2);
        if (JSON.stringify(plain(mainIncrementalMerge(seeded, [observed.slice(0, split), observed.slice(split)]))) !== main) unexpected.push({ split: true, seeded, observed });
        compared += 1;
        if (precondition) preconditioned += 1;
        if (served === main) continue;
        differing += 1;
        if (!precondition) unexpected.push({ seeded: plain(seeded), observed: plain(observed), served, main });
      }
    }
    expect(unexpected).toEqual([]);
    expect(sequences).toHaveLength(585);
    expect(compared).toBe(585 * 585);
    // The changed class is real and is a strict subset of the preconditioned combinations.
    expect(differing).toBeGreaterThan(0);
    expect(differing).toBeLessThan(preconditioned);
  }, 120_000);

  it("never alters, reorders or shortens the seed", () => {
    for (const seeded of sequences) {
      for (const observed of sequences.filter((sequence) => sequence.length <= 2)) {
        expect(plain(mergeObservedRouteActions(seeded, observed).slice(0, seeded.length))).toEqual(plain(seeded));
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
// Compile-level pins. Fixtures follow platform-placement-fulfillment.test.ts (pageState/control/action helpers).

type Outcome = `sha256:${string}` | `throws:${string}`;
type CompileCase = Readonly<{ name: string; plans: PlanSet; loginSeed: LoginSeed; registrationSeed: RegistrationSeed }>;
type PlanSet = "regEmailUsername+loginEmail+placement" | "regEmail+loginEmail+placement" | "loginEmail+placement" | "loginUsername+placement" | "regEmail+loginUsername+placement";
type LoginSeed = "none" | "nav+email" | "email" | "username" | "password+submit" | "nav+loginIdentifier" | "loginIdentifier";
type RegistrationSeed = "none" | "email" | "email+username+confirm" | "username" | "loginIdentifier";

const seedAct = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
const LOGIN_SEEDS: Record<LoginSeed, unknown[] | null> = {
  none: null,
  "nav+email": [seedAct("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN"), seedAct("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
  email: [seedAct("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
  username: [seedAct("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
  "password+submit": [seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
  "nav+loginIdentifier": [seedAct("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN"), seedAct("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER", "FIELD:LOGIN_IDENTIFIER"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
  loginIdentifier: [seedAct("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER", "FIELD:LOGIN_IDENTIFIER"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
};
const REGISTRATION_SEEDS: Record<RegistrationSeed, unknown[] | null> = {
  none: null,
  email: [seedAct("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
  "email+username+confirm": [seedAct("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), seedAct("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD_CONFIRMATION", "FIELD:PASSWORD_CONFIRMATION"), seedAct("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
  username: [seedAct("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
  loginIdentifier: [seedAct("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER", "FIELD:LOGIN_IDENTIFIER"), seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), seedAct("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
};
const PLAN_SETS: readonly PlanSet[] = ["regEmailUsername+loginEmail+placement", "regEmail+loginEmail+placement", "loginEmail+placement", "loginUsername+placement", "regEmail+loginUsername+placement"];

async function recordedPlans(set: PlanSet) {
  const planner = new ExecutionPlanner();
  const registration = set.split("+")[0];
  const states: Array<[StructuredPageState, "REGISTRATION" | "LOGIN" | "PLACEMENT"]> = [];
  if (registration === "regEmailUsername" || registration === "regEmail") states.push([registrationState(registration === "regEmailUsername"), "REGISTRATION"]);
  states.push([loginState(set.includes("loginUsername") ? "USERNAME" : "EMAIL"), "LOGIN"], [placementState(), "PLACEMENT"]);
  return Promise.all(states.map(([state, planType]) => planner.plan({ state, planType, modelContext: null }).then((planned) => ({ sourceState: state, planned }))));
}
function seedFor(compileCase: CompileCase) {
  const login = LOGIN_SEEDS[compileCase.loginSeed];
  const registration = REGISTRATION_SEEDS[compileCase.registrationSeed];
  if (!login && !registration) return undefined;
  return {
    entrypoints: { ...(registration ? { register: "https://example.test/register" } : {}), login: "https://example.test/login", placement: "https://example.test/settings" },
    routes: { ...(registration ? { REGISTRATION: registration } : {}), ...(login ? { LOGIN: login } : {}) },
  };
}
async function compileOutcome(compileCase: CompileCase): Promise<Outcome> {
  const plans = await recordedPlans(compileCase.plans);
  try {
    const seed = seedFor(compileCase);
    const contract = compileVNextSemanticAdapter({ domain: "example.test", candidateRef: "adapter-candidate:merge-pin", publicEvidenceId: "public-evidence:merge-pin", plans, ...(seed ? { seed: seed as never } : {}) });
    return contract.contractHash as Outcome;
  } catch (error) {
    return `throws:${(error as Error).message}`;
  }
}
async function compileCase(compileCase: CompileCase) {
  const plans = await recordedPlans(compileCase.plans);
  const seed = seedFor(compileCase);
  return { plans, contract: compileVNextSemanticAdapter({ domain: "example.test", candidateRef: "adapter-candidate:merge-pin", publicEvidenceId: "public-evidence:merge-pin", plans, ...(seed ? { seed: seed as never } : {}) }) };
}
const identifiersOf = (route: readonly VNextSemanticAction[] | undefined) => (route ?? []).filter((action) => isFill(action, ["EMAIL", "USERNAME", "LOGIN_IDENTIFIER"])).map((action) => action.valueRef);
const observedOf = (plans: Awaited<ReturnType<typeof recordedPlans>>, planType: "REGISTRATION" | "LOGIN" | "PLACEMENT") => plans
  .filter((record) => record.planned.plan.planType === planType)
  .flatMap((record) => record.planned.plan.nodes.flatMap((node) => node.kind === "BROWSER_ACTION" ? [record.sourceState.actions.find((candidate) => candidate.actionId === node.actionId)!] : []))
  .map((item) => sem(item.tool, item.derivedIntent, item.valueRef, item.semanticFamily));
const hasSeededLoginIdentifier = (item: CompileCase) => [LOGIN_SEEDS[item.loginSeed], REGISTRATION_SEEDS[item.registrationSeed]]
  .some((route) => (route as VNextSemanticAction[] | null)?.some((action) => isFill(action, ["LOGIN_IDENTIFIER"])) ?? false);

const ALL_CASES: CompileCase[] = PLAN_SETS.flatMap((plans) => (Object.keys(LOGIN_SEEDS) as LoginSeed[]).flatMap((loginSeed) =>
  (Object.keys(REGISTRATION_SEEDS) as RegistrationSeed[]).map((registrationSeed) => ({ name: `${plans} | login:${loginSeed} | registration:${registrationSeed}`, plans, loginSeed, registrationSeed }))));
const MAIN_SHAPED_CASES = ALL_CASES.filter((item) => !hasSeededLoginIdentifier(item));
const LOGIN_IDENTIFIER_CASES = ALL_CASES.filter(hasSeededLoginIdentifier);

/** Outcomes of main's own compileVNextSemanticAdapter (eca05529d7ab: its platform-vnext-semantic-adapter.ts, unchanged),
 * run on exactly these fixtures, recorded plans and seeds. Generated once with main's file; never edited by hand. */
const MAIN_OUTCOMES: Record<string, Outcome> = {
  "regEmailUsername+loginEmail+placement | login:none | registration:none": "sha256:96ec4f47db37f03719a84986f44788c9a28a98b01bdcdc3a3c34681dc25c9a14",
  "regEmailUsername+loginEmail+placement | login:none | registration:email": "sha256:dff3d7e3f98e2eeb07b4c587cd737cb1cd22211b2d16955ff4157f86480fe41b",
  "regEmailUsername+loginEmail+placement | login:none | registration:email+username+confirm": "sha256:f750afd569de18cc0bbae985f7e490b227ef6abe06bf2f15ca87dcd1a25b83e3",
  "regEmailUsername+loginEmail+placement | login:none | registration:username": "sha256:541ba23c5046aa57d70a0d026e078ccaaa7380bbac1e6b566d3c926d656727d8",
  "regEmailUsername+loginEmail+placement | login:none | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:nav+email | registration:none": "sha256:b23c21bc7cdaa4b9e219ea416bf6e76d594c92b13cdbc04e0e0ad41c6071a734",
  "regEmailUsername+loginEmail+placement | login:nav+email | registration:email": "sha256:7c189967dde36c909914532c2f64d151ec143f1726daa668081eb4fcb6468acf",
  "regEmailUsername+loginEmail+placement | login:nav+email | registration:email+username+confirm": "sha256:73c110d9c685ac76ba1f51f12f24b4a0d58576bf8edcf3197a408664adc58c8a",
  "regEmailUsername+loginEmail+placement | login:nav+email | registration:username": "sha256:502557e110f2bb95c853b885029c0e0b2b503405b659588f8a81c1697305ebd4",
  "regEmailUsername+loginEmail+placement | login:nav+email | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:email | registration:none": "sha256:233e272c91087ab5f8dc7aa58be4c49450d84b1fcb9a25725449d03204332439",
  "regEmailUsername+loginEmail+placement | login:email | registration:email": "sha256:c6898ce6f6f599a28958471f66473de9ff5c03709233f319a5ede7bbdd9e95ca",
  "regEmailUsername+loginEmail+placement | login:email | registration:email+username+confirm": "sha256:071f545689f9cf78966968c9fabd3d8e88dcc33e18840f84f7bc35306e6701cc",
  "regEmailUsername+loginEmail+placement | login:email | registration:username": "sha256:9a510dcd24e52cfe1515f8b856bfc7a66c6941f55bd188e6c4805b8ba83bd06c",
  "regEmailUsername+loginEmail+placement | login:email | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:username | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:username | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:username | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:username | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:username | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:password+submit | registration:none": "sha256:4946122e7658d536402a3a827b1bb3919dd1076741dee97ce94e122c13bbaa72",
  "regEmailUsername+loginEmail+placement | login:password+submit | registration:email": "sha256:52de6cde86605b5a88596ccc63d293f643bcaff3a4d2dba2348c2289d9fa821c",
  "regEmailUsername+loginEmail+placement | login:password+submit | registration:email+username+confirm": "sha256:8713ad217cb48fb8ac3095fc6bff2156c9dbe826cb9bd6164830a364f6513f68",
  "regEmailUsername+loginEmail+placement | login:password+submit | registration:username": "sha256:dc5c05abc3c59abe4552d803f86598e3211896e7ecb8eb01a330f2cfa452ae9b",
  "regEmailUsername+loginEmail+placement | login:password+submit | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:nav+loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:nav+loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:nav+loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:nav+loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:nav+loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmailUsername+loginEmail+placement | login:loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:none | registration:none": "sha256:fb8d1911e49496c55800d37c67e67c3352140742fa6b4be4e8a97573703d5eed",
  "regEmail+loginEmail+placement | login:none | registration:email": "sha256:46270520287effaf15e4802341d5b53a0797b955d0a72a6c09430beca67868cc",
  "regEmail+loginEmail+placement | login:none | registration:email+username+confirm": "sha256:f750afd569de18cc0bbae985f7e490b227ef6abe06bf2f15ca87dcd1a25b83e3",
  "regEmail+loginEmail+placement | login:none | registration:username": "sha256:541ba23c5046aa57d70a0d026e078ccaaa7380bbac1e6b566d3c926d656727d8",
  "regEmail+loginEmail+placement | login:none | registration:loginIdentifier": "sha256:e0afe448eddd355df577422ee01805d673b6c8bb8a59aba0b95b515ea51c7ec5",
  "regEmail+loginEmail+placement | login:nav+email | registration:none": "sha256:54f13d04ce574123504b284b2122732740adc15bb2b2711229be6fec98f64044",
  "regEmail+loginEmail+placement | login:nav+email | registration:email": "sha256:22bc53e2dfacf0e4e95ea59241957e2ffe13981a251de1d7dec8541e0007303c",
  "regEmail+loginEmail+placement | login:nav+email | registration:email+username+confirm": "sha256:73c110d9c685ac76ba1f51f12f24b4a0d58576bf8edcf3197a408664adc58c8a",
  "regEmail+loginEmail+placement | login:nav+email | registration:username": "sha256:502557e110f2bb95c853b885029c0e0b2b503405b659588f8a81c1697305ebd4",
  "regEmail+loginEmail+placement | login:nav+email | registration:loginIdentifier": "sha256:9feb5f09c043b7b11d9592b980ac156beb3be098b470cba4e6aae9c9bce7cad8",
  "regEmail+loginEmail+placement | login:email | registration:none": "sha256:9d7409749db7a418b907b31f389c50da94e53107d2f4586b897c15bfa6be56fe",
  "regEmail+loginEmail+placement | login:email | registration:email": "sha256:c434bbfb591f77615dcbab08d978740efadef69244bbb2f7b84c0b97d590b1e1",
  "regEmail+loginEmail+placement | login:email | registration:email+username+confirm": "sha256:071f545689f9cf78966968c9fabd3d8e88dcc33e18840f84f7bc35306e6701cc",
  "regEmail+loginEmail+placement | login:email | registration:username": "sha256:9a510dcd24e52cfe1515f8b856bfc7a66c6941f55bd188e6c4805b8ba83bd06c",
  "regEmail+loginEmail+placement | login:email | registration:loginIdentifier": "sha256:00c8e99221a090b8f1e5085ffceb90875a6f70f588e43ea78e67a42ab38cb6f2",
  "regEmail+loginEmail+placement | login:username | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:username | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:username | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:username | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:username | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:password+submit | registration:none": "sha256:c757c2f23f14dc56f3d10a2bbaf46f5d0527ab84434f1c34ef1939238942c2f0",
  "regEmail+loginEmail+placement | login:password+submit | registration:email": "sha256:5f67d2a9183b83f3ecc854ce5969be54059896876caa97145199e7c157a92411",
  "regEmail+loginEmail+placement | login:password+submit | registration:email+username+confirm": "sha256:8713ad217cb48fb8ac3095fc6bff2156c9dbe826cb9bd6164830a364f6513f68",
  "regEmail+loginEmail+placement | login:password+submit | registration:username": "sha256:dc5c05abc3c59abe4552d803f86598e3211896e7ecb8eb01a330f2cfa452ae9b",
  "regEmail+loginEmail+placement | login:password+submit | registration:loginIdentifier": "sha256:11be10bd7e4e119655d7ad682a6f6cd11214b6e8f38cd0af7df0fbb9c0bac414",
  "regEmail+loginEmail+placement | login:nav+loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:nav+loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:nav+loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:nav+loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:nav+loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginEmail+placement | login:loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:none | registration:none": "sha256:04b4249bfa4731220228aca852534eeadd9a53ac442b3469ff8d3eb2637a19aa",
  "loginEmail+placement | login:none | registration:email": "sha256:3e90d2701654d569546c78c71103a311cd345679ef4c33901d0550e42d2606c3",
  "loginEmail+placement | login:none | registration:email+username+confirm": "sha256:f750afd569de18cc0bbae985f7e490b227ef6abe06bf2f15ca87dcd1a25b83e3",
  "loginEmail+placement | login:none | registration:username": "sha256:9807e69223b22040d79a15a3e3fac2680e5eab409932813a73ac670ceec69ab2",
  "loginEmail+placement | login:none | registration:loginIdentifier": "sha256:e9cffdc05f28bca61cfac8b9db4768dfb3f1ddf6d981e50fd658960005f91555",
  "loginEmail+placement | login:nav+email | registration:none": "sha256:d59a68096b1d89876bb5e45c1067529c5bb5cb5ec52e41069de7b0cdfeabb559",
  "loginEmail+placement | login:nav+email | registration:email": "sha256:b694a89b6836b9e768a29cb5d0bc87d68ddc00d782d0d03271139a45adf96304",
  "loginEmail+placement | login:nav+email | registration:email+username+confirm": "sha256:73c110d9c685ac76ba1f51f12f24b4a0d58576bf8edcf3197a408664adc58c8a",
  "loginEmail+placement | login:nav+email | registration:username": "sha256:1afbb57c75e4895900c214fc0c910b95cdb3a6793cde18b162787f474ed6dee0",
  "loginEmail+placement | login:nav+email | registration:loginIdentifier": "sha256:2a14f1a58f51d809e740d09b84d329568e0f315b206d1d350945746f48ceb06a",
  "loginEmail+placement | login:email | registration:none": "sha256:2c09be96c6c262fb7024ad2e3ab2d6e544d9d3086382c9e8da6f43008e8eb957",
  "loginEmail+placement | login:email | registration:email": "sha256:e6a8bd331f2b5dabde90f9b62c7757a9d4bc6ef7f7f136bc13bdd411e0d04095",
  "loginEmail+placement | login:email | registration:email+username+confirm": "sha256:071f545689f9cf78966968c9fabd3d8e88dcc33e18840f84f7bc35306e6701cc",
  "loginEmail+placement | login:email | registration:username": "sha256:62bccc2dbc04b1b40523eb3bcb409a51f472eb2a4b60a1a819de0cd41ec889e7",
  "loginEmail+placement | login:email | registration:loginIdentifier": "sha256:9a495e5ccef363b2522f21309df53d758e7dc4e552f860d3cc851525dc449438",
  "loginEmail+placement | login:username | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:username | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:username | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:username | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:username | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:password+submit | registration:none": "sha256:4610b57bc037f2623319eca3d394a34125321b6cf2b07985e92d501806caf77a",
  "loginEmail+placement | login:password+submit | registration:email": "sha256:56acd3c47470cc68c6935eebffec1d6493378aa84ece39399f424dc4fd0f4815",
  "loginEmail+placement | login:password+submit | registration:email+username+confirm": "sha256:8713ad217cb48fb8ac3095fc6bff2156c9dbe826cb9bd6164830a364f6513f68",
  "loginEmail+placement | login:password+submit | registration:username": "sha256:ee26221b9c80477fba315f2cd4b3714717847faa905aff3117a352239d3772f6",
  "loginEmail+placement | login:password+submit | registration:loginIdentifier": "sha256:377af0e6f5dcae8491d9c3ee9728aab92dc3aa62fefc5221c7c31f059b7335ac",
  "loginEmail+placement | login:nav+loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:nav+loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:nav+loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:nav+loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:nav+loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginEmail+placement | login:loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:none | registration:none": "sha256:b971e6f37ec18fe9faec14bc1e593e1f89670549f7e23c2928b9ea0caf4f2d8f",
  "loginUsername+placement | login:none | registration:email": "sha256:878d6f18189b04708c461cf60acf4121abf479c127141b845f856d82c8fa144d",
  "loginUsername+placement | login:none | registration:email+username+confirm": "sha256:395c902d3e95ea68cfead06f0aeb2fb9939b3024a354293ab0f56f1b1028a383",
  "loginUsername+placement | login:none | registration:username": "sha256:995d3ddce5af02210f23f29182ed64b83bbafac2b053d1594bf9401c7d6b321a",
  "loginUsername+placement | login:none | registration:loginIdentifier": "sha256:41d98a7eb2e05c468848ce504c9eb9dc334a700f4dc628eba1616c89cf89f5dc",
  "loginUsername+placement | login:nav+email | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+email | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+email | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+email | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+email | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:email | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:email | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:email | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:email | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:email | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:username | registration:none": "sha256:024a28602441549f894b39f93a72be6446189d0e02fa709b17548245c34867b1",
  "loginUsername+placement | login:username | registration:email": "sha256:b0f038c961b67d4979d2fb0d8f977592ab37137983c9a4831e1361b498135470",
  "loginUsername+placement | login:username | registration:email+username+confirm": "sha256:f13b4bd1bcad9aed6fc64738258fb9c7fc7fca2af63eeb7a47c0774f835e6d03",
  "loginUsername+placement | login:username | registration:username": "sha256:75529270ad213db2962538a0ef2f7c93b465c1ca9d14732963812242e788055c",
  "loginUsername+placement | login:username | registration:loginIdentifier": "sha256:ab5b2cd2ed3b670ce3f579d3083cd65fffe8f8a0caa50fa4b45d611e3ceb0d4c",
  "loginUsername+placement | login:password+submit | registration:none": "sha256:0085436f7bda578b2f20bdcfa61ac0244a07a591a3150d1e78be2060ba114b3d",
  "loginUsername+placement | login:password+submit | registration:email": "sha256:75632e670dc55eb208c428869da1f61f276f3e11f4d2bf4c708ba182bd233829",
  "loginUsername+placement | login:password+submit | registration:email+username+confirm": "sha256:84f9bafea5dde618ffd291832f8503aa3b0a8270353446b51f6532105436e8f9",
  "loginUsername+placement | login:password+submit | registration:username": "sha256:fa082e014fbecd3ac6ec5f04ce4256f942585b4021290cc96b3b1eb2c83dcfb7",
  "loginUsername+placement | login:password+submit | registration:loginIdentifier": "sha256:c22e21998a0fc84919e796a0fb9f958af08fd6d4b4179e05b571c68a98342049",
  "loginUsername+placement | login:nav+loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:nav+loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "loginUsername+placement | login:loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:none | registration:none": "sha256:741e73755694750c570e0ae74bee13994759b7f0725c35c4dc0e25bd1bd39999",
  "regEmail+loginUsername+placement | login:none | registration:email": "sha256:04477b095276876a8693775976f2b0fb8b7b3a3da17357d65a71cce8add1d222",
  "regEmail+loginUsername+placement | login:none | registration:email+username+confirm": "sha256:395c902d3e95ea68cfead06f0aeb2fb9939b3024a354293ab0f56f1b1028a383",
  "regEmail+loginUsername+placement | login:none | registration:username": "sha256:c00598364b520998b68dd6fc673d66a8e289521573f7e0b77975393e5ae1d4b8",
  "regEmail+loginUsername+placement | login:none | registration:loginIdentifier": "sha256:911bdae633d471fac1492868cbfc2de460b4c0e77b22495d2ccf3915d2220840",
  "regEmail+loginUsername+placement | login:nav+email | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+email | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+email | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+email | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+email | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:email | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:email | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:email | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:email | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:email | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:username | registration:none": "sha256:0e9bc9a1ebf0ccd68e577b2b9ac4411edee10cbbe085713684a32935537e7f34",
  "regEmail+loginUsername+placement | login:username | registration:email": "sha256:dfcd7fe4e496e9e36bdcd96436cbd32e84c2d1ddd900f5107f86007d3139f23e",
  "regEmail+loginUsername+placement | login:username | registration:email+username+confirm": "sha256:f13b4bd1bcad9aed6fc64738258fb9c7fc7fca2af63eeb7a47c0774f835e6d03",
  "regEmail+loginUsername+placement | login:username | registration:username": "sha256:9801ff27471679d06e787f8615c33cc602080e7c0bf38a742a3a6d0a580f43f4",
  "regEmail+loginUsername+placement | login:username | registration:loginIdentifier": "sha256:5ca383c916bfb2f207dee7c0843f7df03654f918eae5ba5573ebfc59bcf59ed8",
  "regEmail+loginUsername+placement | login:password+submit | registration:none": "sha256:ef0b5ac791b4d80e7902e9a06ad974cebee79dc92543ef8e2f5ab6b0771b41ac",
  "regEmail+loginUsername+placement | login:password+submit | registration:email": "sha256:ef49cefed37fece900cff66f285a26982e981d25cde7bc6d6c9a06e37865157f",
  "regEmail+loginUsername+placement | login:password+submit | registration:email+username+confirm": "sha256:84f9bafea5dde618ffd291832f8503aa3b0a8270353446b51f6532105436e8f9",
  "regEmail+loginUsername+placement | login:password+submit | registration:username": "sha256:4ab3c8c42d12258d0e4a0677e87bcb3141b27134de51d88770cde621f55e4d60",
  "regEmail+loginUsername+placement | login:password+submit | registration:loginIdentifier": "sha256:4231fd1bb1199641a6990d86fe454d43c0bb286d01e28d6f01085471e0f64f32",
  "regEmail+loginUsername+placement | login:nav+loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:nav+loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:loginIdentifier | registration:none": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:loginIdentifier | registration:email": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:loginIdentifier | registration:email+username+confirm": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:loginIdentifier | registration:username": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
  "regEmail+loginUsername+placement | login:loginIdentifier | registration:loginIdentifier": "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID",
};

describe("R1: compile gives main's contractHash or main's refusal for every input without a seeded LOGIN_IDENTIFIER", () => {
  it("covers every enumerated case", () => {
    expect(ALL_CASES).toHaveLength(175);
    expect(MAIN_SHAPED_CASES).toHaveLength(100);
    expect(Object.keys(MAIN_OUTCOMES).sort()).toEqual(ALL_CASES.map((item) => item.name).sort());
    // Both outcome kinds are exercised by the main-shaped cases.
    expect(MAIN_SHAPED_CASES.some((item) => MAIN_OUTCOMES[item.name]!.startsWith("sha256:"))).toBe(true);
    expect(MAIN_SHAPED_CASES.some((item) => MAIN_OUTCOMES[item.name]!.startsWith("throws:"))).toBe(true);
  });

  it.each(MAIN_SHAPED_CASES.map((item) => [item.name, item] as const))("%s", async (_name, item) => {
    expect(await compileOutcome(item)).toBe(MAIN_OUTCOMES[item.name]);
  });
});

describe("ruled R1 exception (Q7): a seeded LOGIN_IDENTIFIER fill covers the one observed EMAIL/USERNAME fill", () => {
  const byName = (name: string) => LOGIN_IDENTIFIER_CASES.find((item) => item.name === name)!;

  it("LOGIN: main refused the compile (two login identifiers); now one LOGIN_IDENTIFIER, and replay still finds the observed field", async () => {
    for (const name of ["loginEmail+placement | login:nav+loginIdentifier | registration:none", "loginUsername+placement | login:nav+loginIdentifier | registration:none"]) {
      expect(MAIN_OUTCOMES[name]).toBe("throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID");
      const { plans, contract } = await compileCase(byName(name));
      expect(identifiersOf(contract.routes.LOGIN)).toEqual(["LOGIN_IDENTIFIER"]);
      expect(contract.routes.LOGIN!.map((action) => vNextSemanticActionAuthorityKey(action))).toEqual(["NAVIGATE|NAVIGATION||NAVIGATION:LOGIN", "FILL|NON_MUTATING_CONTROL|LOGIN_IDENTIFIER", "FILL|NON_MUTATING_CONTROL|PASSWORD", "CLICK|LOGIN_SUBMIT|"]);
      expect(contract).not.toHaveProperty("emailVerification");
      expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
      const login = plans.find((record) => record.planned.plan.planType === "LOGIN")!.sourceState;
      const replay = planVNextSemanticReplay(contract, login, "LOGIN");
      expect(replay).toMatchObject({ source: "DETERMINISTIC", plan: { planType: "LOGIN" } });
      expect(replay.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
        .toEqual([name.startsWith("loginUsername") ? "fill-login-username" : "fill-login-email", "fill-login-password", "submit-login"]);
    }
  });

  it("REGISTRATION: seeded LOGIN_IDENTIFIER and an observed EMAIL compile to one identifier (main compiled two), so the contractHash differs", async () => {
    const name = "regEmail+loginEmail+placement | login:email | registration:loginIdentifier";
    expect(MAIN_OUTCOMES[name]!.startsWith("sha256:")).toBe(true);
    const { plans, contract } = await compileCase(byName(name));
    expect(identifiersOf(contract.routes.REGISTRATION)).toEqual(["LOGIN_IDENTIFIER"]);
    expect(contract.contractHash).not.toBe(MAIN_OUTCOMES[name]);
    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
    // main's merge of the same seed and observation carried both identifiers.
    expect(identifiersOf(mainIncrementalMerge(REGISTRATION_SEEDS.loginIdentifier as VNextSemanticAction[], [observedOf(plans, "REGISTRATION")]))).toEqual(["LOGIN_IDENTIFIER", "EMAIL"]);
  });

  it("REGISTRATION: seeded LOGIN_IDENTIFIER and observed EMAIL + USERNAME compile to two identifiers (main refused three)", async () => {
    const name = "regEmailUsername+loginEmail+placement | login:email | registration:loginIdentifier";
    expect(MAIN_OUTCOMES[name]).toBe("throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID");
    const { contract } = await compileCase(byName(name));
    expect(identifiersOf(contract.routes.REGISTRATION)).toEqual(["LOGIN_IDENTIFIER", "USERNAME"]);
    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
  });

  it("pins every seeded-LOGIN_IDENTIFIER case: main's outcome whenever no observed identifier of that plan type was covered", async () => {
    let changed = 0;
    for (const item of LOGIN_IDENTIFIER_CASES) {
      const now = await compileOutcome(item);
      const plans = await recordedPlans(item.plans);
      const covered = (["LOGIN", "REGISTRATION"] as const).some((planType) => {
        const seed = (planType === "LOGIN" ? LOGIN_SEEDS[item.loginSeed] : REGISTRATION_SEEDS[item.registrationSeed]) as VNextSemanticAction[] | null;
        return Boolean(seed?.some((action) => isFill(action, ["LOGIN_IDENTIFIER"])))
          && observedOf(plans, planType).some((action) => isFill(action, ["EMAIL", "USERNAME"]));
      });
      if (!covered) expect({ name: item.name, now }).toEqual({ name: item.name, now: MAIN_OUTCOMES[item.name] });
      else if (now === MAIN_OUTCOMES[item.name]) {
        // Covered, but another rule still refuses this input, exactly as main did.
        expect({ name: item.name, now }).toEqual({ name: item.name, now: "throws:VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID" });
      } else changed += 1;
    }
    expect(LOGIN_IDENTIFIER_CASES).toHaveLength(75);
    expect(changed).toBeGreaterThan(0);
    expect(changed).toBeLessThan(LOGIN_IDENTIFIER_CASES.length);
  });

  it("I3 replay pin (one-page ambiguous shape): compiled [LOGIN_IDENTIFIER, USERNAME] REGISTRATION route fails closed with ADAPTER_REPLAY_ACTION_AMBIGUOUS when EMAIL and USERNAME appear together on one form", async () => {
    const name = "regEmailUsername+loginEmail+placement | login:email | registration:loginIdentifier";
    const { contract } = await compileCase(byName(name));
    expect(identifiersOf(contract.routes.REGISTRATION)).toEqual(["LOGIN_IDENTIFIER", "USERNAME"]);
    expect(() => planVNextSemanticReplay(contract, registrationState(true), "REGISTRATION"))
      .toThrow("ADAPTER_REPLAY_ACTION_AMBIGUOUS");
  });

  it("I3 replay pin (admissible two-step registration shape): seeded LOGIN_IDENTIFIER + step-1 EMAIL pending-submit fill + step-2 USERNAME submit compiles to [LOGIN_IDENTIFIER, USERNAME] and replays deterministically across both steps", async () => {
    // Step 1: EMAIL + PASSWORD + PASSWORD_CONFIRMATION with one disabled named native submit (registrationSubmitPending === true).
    const step1Base = registrationState(false);
    const step1Body: Omit<StructuredPageState, "hashes"> = {
      ...step1Base,
      observationId: "observation-reg-step-1",
      surfaces: step1Base.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, commitAvailable: false } })),
      controls: step1Base.controls.map((item) => item.controlId === "submit"
        ? { ...item, accessibleName: "Continue" as never, disabled: true, capabilities: [] }
        : item),
      actions: step1Base.actions.filter((item) => item.derivedIntent !== "REGISTRATION_SUBMIT"),
    };
    const step1: StructuredPageState = { ...step1Body, hashes: computeStructuredPageStateHashes(step1Body, null) };

    // Step 2: progressive-disclosure form presenting USERNAME + PASSWORD + PASSWORD_CONFIRMATION and the enabled native submit (no EMAIL input on step 2).
    const step2WithBoth = registrationState(true);
    const step2Body: Omit<StructuredPageState, "hashes"> = {
      ...step2WithBoth,
      observationId: "observation-reg-step-2",
      surfaces: step2WithBoth.surfaces.map((surface) => ({ ...surface, readiness: { required: 3, satisfied: 0, blocking: 0, commitAvailable: true } })),
      controls: step2WithBoth.controls.filter((item) => item.controlId !== "email"),
      actions: step2WithBoth.actions.filter((item) => item.actionId !== "fill-email"),
    };
    const step2: StructuredPageState = { ...step2Body, hashes: computeStructuredPageStateHashes(step2Body, null) };

    const seededWithConfirm: VNextSemanticAction[] = [
      seedAct("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER", "FIELD:LOGIN_IDENTIFIER") as VNextSemanticAction,
      seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD") as VNextSemanticAction,
      seedAct("FILL", "NON_MUTATING_CONTROL", "PASSWORD_CONFIRMATION", "FIELD:PASSWORD_CONFIRMATION") as VNextSemanticAction,
      seedAct("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION") as VNextSemanticAction,
    ];
    const planner = new ExecutionPlanner();
    const step1Planned = await planner.plan({ state: step1, planType: "REGISTRATION", modelContext: null, candidateReplayContract: {
      exactDomain: "example.test",
      candidateRef: "candidate-i3-two-step",
      candidateHash: `sha256:${"9".repeat(64)}`,
      planningMode: "STAGED",
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: "https://example.test/register" },
      routes: { REGISTRATION: seededWithConfirm },
    } });
    const step2Planned = await planner.plan({ state: step2, planType: "REGISTRATION", modelContext: null });
    const login = loginState("EMAIL");
    const loginPlanned = await planner.plan({ state: login, planType: "LOGIN", modelContext: null });
    const placement = placementState();
    const placementPlanned = await planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null });

    const compiled = compileVNextSemanticAdapter({
      domain: "example.test",
      candidateRef: "adapter-candidate:i3-two-step",
      publicEvidenceId: "public-evidence:i3-two-step",
      seed: { entrypoints: { register: "https://example.test/register" }, routes: { REGISTRATION: seededWithConfirm } },
      plans: [
        { sourceState: step1, planned: step1Planned },
        { sourceState: step2, planned: step2Planned },
        { sourceState: login, planned: loginPlanned },
        { sourceState: placement, planned: placementPlanned },
      ],
    });
    expect(identifiersOf(compiled.routes.REGISTRATION)).toEqual(["LOGIN_IDENTIFIER", "USERNAME"]);

    const replayStep1 = planVNextSemanticReplay(compiled, step1, "REGISTRATION");
    expect(replayStep1.plan.exits).toEqual([{ from: "node-3", outcome: "REPLAN", when: ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS", "BLOCKED"] }]);
    expect(replayStep1.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "fill-confirm"]);

    const replayStep2 = planVNextSemanticReplay(compiled, step2, "REGISTRATION");
    expect(replayStep2.plan.exits).toEqual([{ from: "node-4", outcome: "BOUNDARY_REACHED", when: ["DISPATCH_CONFIRMED", "TERMINAL_EVIDENCE"] }]);
    expect(replayStep2.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-username", "fill-password", "fill-confirm", "submit-registration"]);
  });
});

function pageState(stage: StructuredPageState["stage"], kind: StructuredPageState["page"]["kind"]): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${stage.toLowerCase()}`,
    capturedAt: "2026-08-17T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage,
    page: { kind, frameworkHints: ["owned-fixture"], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationState(withUsername: boolean): StructuredPageState {
  const base = pageState("REGISTERING", "REGISTRATION");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "registration-form";
  const controls: StructuredPageState["controls"] = [
    control("email", "EMAIL"),
    ...(withUsername ? [control("username", "USERNAME")] : []),
    control("password", "PASSWORD"),
    control("confirm", "PASSWORD_CONFIRMATION"),
    control("submit", "UNKNOWN", "BUTTON", ["CLICK"]),
  ];
  const actions: StructuredPageState["actions"] = [
    action("fill-email", "FILL", "email", "EMAIL", "NON_MUTATING_CONTROL"),
    ...(withUsername ? [action("fill-username", "FILL", "username", "USERNAME", "NON_MUTATING_CONTROL")] : []),
    action("fill-password", "FILL", "password", "PASSWORD", "NON_MUTATING_CONTROL"),
    action("fill-confirm", "FILL", "confirm", "PASSWORD_CONFIRMATION", "NON_MUTATING_CONTROL"),
    action("submit-registration", "CLICK", "submit", null, "REGISTRATION_SUBMIT"),
  ];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    surfaces: [{ surfaceId, role: "REGISTRATION", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/register", active: true, blockers: [], readiness: { required: withUsername ? 4 : 3, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })),
    actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function loginState(identifier: "EMAIL" | "USERNAME"): StructuredPageState {
  const base = pageState("LOGGING_IN", "LOGIN");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "login-form";
  const id = identifier === "EMAIL" ? "login-email" : "login-username";
  const controls: StructuredPageState["controls"] = [control(id, identifier), control("login-password", "PASSWORD"), control("login-submit", "UNKNOWN", "BUTTON", ["CLICK"])];
  const actions: StructuredPageState["actions"] = [
    action(`fill-${id}`, "FILL", id, identifier, "NON_MUTATING_CONTROL"),
    action("fill-login-password", "FILL", "login-password", "PASSWORD", "NON_MUTATING_CONTROL"),
    action("submit-login", "CLICK", "login-submit", null, "LOGIN_SUBMIT"),
  ];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/login", pathClass: "LOGIN" } },
    surfaces: [{ surfaceId, role: "LOGIN", formFingerprint: `sha256:${"b".repeat(64)}`, method: "POST", actionPath: "/login", active: true, blockers: [], readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })), actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function placementState(): StructuredPageState {
  const base = pageState("PLACING", "PROFILE");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "placement-form";
  const controls: StructuredPageState["controls"] = [control("website", "WEBSITE"), control("placement-submit", "UNKNOWN", "BUTTON", ["CLICK"])];
  const actions: StructuredPageState["actions"] = [action("fill-website", "FILL", "website", "WEBSITE", "NON_MUTATING_CONTROL"), action("save-placement", "CLICK", "placement-submit", null, "PLACEMENT_WRITE")];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/profile", pathClass: "PROFILE" } },
    surfaces: [{ surfaceId, role: "PLACEMENT", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/profile", active: true, blockers: [], readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })), actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function control(
  controlId: string,
  semanticRole: StructuredPageState["controls"][number]["semanticRole"],
  kind: StructuredPageState["controls"][number]["kind"] = "INPUT",
  capabilities: StructuredPageState["controls"][number]["capabilities"] = ["FILL"],
): StructuredPageState["controls"][number] {
  return {
    controlId, surfaceId: null, kind, ariaRole: kind === "BUTTON" ? "button" : "textbox", accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${"c".repeat(64)}`, required: kind !== "BUTTON", disabled: false,
    completion: kind === "BUTTON" ? "UNKNOWN" : "EMPTY", capabilities, validation: [],
  };
}

function action(
  actionId: string,
  tool: StructuredPageState["actions"][number]["tool"],
  controlId: string,
  valueRef: StructuredPageState["actions"][number]["valueRef"],
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"],
): StructuredPageState["actions"][number] {
  return { actionId, tool, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: actionId, derivedIntent, evidenceRefs: [] };
}
