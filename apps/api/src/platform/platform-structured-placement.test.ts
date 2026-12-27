import { describe, expect, it } from "vitest";
import { deriveAgentAdmissibleActions, type AgentControl, type AgentObservation } from "./platform-agent-workflow";
import { assessStructuredPlacement, capturePreparedRowLineage, discoverStructuredPlacementCommit, validateStructuredPlacementCommitProposal } from "./platform-structured-placement";
import { deriveAgentMutationIntent } from "./platform-registration-progress";

const fill = { fill: true, check: false, click: false, select: false } as const;
const click = { fill: false, check: false, click: true, select: false } as const;
const progress = { requiredControls: 0, satisfiedRequiredControls: 0, blockingRequiredControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true } as const;
const field = (id: string, label: string, semanticRole: AgentControl["semanticRole"], completion: AgentControl["completion"] = "EMPTY", name?: string): AgentControl => ({ id, kind: "input", type: "text", ...(name ? { name } : {}), label, semanticRole, capabilities: fill, completion });
const button = (id: string, label: string, semanticRole?: AgentControl["semanticRole"], type = "button", actionable = true): AgentControl => ({ id, kind: "button", type, label, ...(semanticRole ? { semanticRole } : {}), capabilities: { ...click, click: actionable }, completion: "UNKNOWN" });

function observation(controls: AgentControl[], extra: Partial<AgentObservation["forms"][number]> = {}, preparation?: AgentObservation["placementPreparation"]): AgentObservation {
  return {
    domain: "fixture.test", currentUrl: "https://fixture.test/profile", businessStage: "PLACING", pageType: "PROFILE",
    forms: [{ id: "profile", method: "POST", actionPath: "/profile", actionSafe: true, semanticRole: "PROFILE", blockers: [], controls, progress, ...extra }],
    actions: [], completedSemanticActions: [], links: [], validationErrors: [], authEvidence: ["account-menu"], captcha: { state: "ABSENT", evidence: [] }, relevantText: [], previousAction: null, previousResult: null,
    ...(preparation ? { placementPreparation: preparation } : {}),
  };
}

const prepared = { websiteFilled: true, titleFilled: true } as const;

describe("structured website placement", () => {
  it("proves a repeated prepared row is serialized by its current profile form", () => {
    const initial = observation([
      field("existing-url", "Website", "WEBSITE", "PRESENT", "urls[]"),
      field("existing-title", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("prepared-url-old", "Website", "WEBSITE", "EMPTY", "urls[]"),
      field("prepared-title-old", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      button("add-old", "Add", "WEBSITE_ADD"), button("save-old", "Save", "PROFILE_SAVE"),
    ]);
    const current = observation([
      field("existing-url-current", "Website", "WEBSITE", "PRESENT", "urls[]"),
      field("existing-title-current", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("prepared-url", "Website", "WEBSITE", "SATISFIED", "urls[]"),
      field("prepared-title", "Website title", "WEBSITE_TITLE", "SATISFIED", "titles[]"),
      button("add", "Add", "WEBSITE_ADD"), button("save", "Save", "PROFILE_SAVE"),
    ], {}, { websiteFilled: true, titleFilled: true, lineage: capturePreparedRowLineage(initial, "prepared-url-old") });
    current.placementCommitHistory = "GROUP_ACTION_NO_EFFECT";

    const discovery = discoverStructuredPlacementCommit(current);
    expect(discovery).toMatchObject({
      selectedFormId: "profile", formMethod: "POST", formAction: "/profile",
      urlSerializable: true, titleSerializable: true,
      groupActionCandidates: [], excludedActionCandidates: ["add"], formActionCandidates: ["save"],
      deterministicPattern: "FORM_SERIALIZES_STRUCTURED_ROWS",
    });
    expect(validateStructuredPlacementCommitProposal(discovery, {
      commitPattern: "FORM_SUBMIT_COMMIT", selectedActionId: "save", selectedActionRole: "PLACEMENT_FORM_ACTION",
      requiredSequence: "FORM_COMMIT", confidence: 0.95, missingEvidence: [],
    })).toMatchObject({ commitPattern: "FORM_SUBMIT_COMMIT", commitContract: "FORM_COMMIT", selectedActionId: "save" });
    expect(() => validateStructuredPlacementCommitProposal(discovery, {
      commitPattern: "FORM_SUBMIT_COMMIT", selectedActionId: "invented", selectedActionRole: "PLACEMENT_FORM_ACTION",
      requiredSequence: "FORM_COMMIT", confidence: 1, missingEvidence: [],
    })).toThrow("PLACEMENT_COMMIT_UNPROVEN");
  });

  it("accepts a proven dynamic serializer on a GET profile form and excludes a no-effect Add", () => {
    const initial = observation([
      field("existing-url", "Website", "WEBSITE", "PRESENT", "urls[]"),
      field("existing-title", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("prepared-url-old", "Website", "WEBSITE", "EMPTY", "urls[]"),
      field("prepared-title-old", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      button("add-old", "Add", "WEBSITE_ADD"), button("save-old", "Save", "PROFILE_SAVE"),
    ], { method: "GET" });
    const current = observation([
      field("existing-url-current", "Website", "WEBSITE", "PRESENT", "urls[]"),
      field("existing-title-current", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("prepared-url", "Website", "WEBSITE", "SATISFIED", "urls[]"),
      field("prepared-title", "Website title", "WEBSITE_TITLE", "SATISFIED", "titles[]"),
      button("add-current", "Add", "WEBSITE_ADD"),
      { ...button("save-current", "Save", "PROFILE_SAVE"), declarativeCommit: { method: "POST" as const, actionPath: "/profile/save", serializesOwningForm: true as const, evidence: "CURRENT_DYNAMIC_FORM_SERIALIZER" as const } },
    ], { method: "GET" }, { websiteFilled: true, titleFilled: true, lineage: capturePreparedRowLineage(initial, "prepared-url-old") });
    current.placementCommitHistory = "GROUP_ACTION_NO_EFFECT";

    const discovery = discoverStructuredPlacementCommit(current);
    expect(discovery).toMatchObject({
      formMethod: "POST", formAction: "/profile/save", urlSerializable: true, titleSerializable: true,
      groupActionCandidates: [], excludedActionCandidates: ["add-current"], formActionCandidates: ["save-current"],
      deterministicPattern: "DYNAMIC_FORM_SERIALIZER", serializerEvidenceClasses: ["CURRENT_DYNAMIC_FORM_SERIALIZER"],
    });
    expect(deriveAgentAdmissibleActions(current)).toEqual([{ tool: "CLICK", controlId: "save-current", formId: "profile" }]);
    expect(validateStructuredPlacementCommitProposal(discovery, {
      commitPattern: "FORM_SUBMIT_COMMIT", selectedActionId: "save-current", selectedActionRole: "PLACEMENT_FORM_ACTION",
      requiredSequence: "FORM_COMMIT", confidence: 0.95, missingEvidence: [],
    })).toMatchObject({ commitContract: "FORM_COMMIT", selectedActionId: "save-current" });
  });

  it("stops before mutation when a GET profile button has no proven dynamic serializer", () => {
    const current = observation([
      field("url", "Website", "WEBSITE", "SATISFIED", "url"),
      field("title", "Website title", "WEBSITE_TITLE", "SATISFIED", "title"),
      button("add", "Add", "WEBSITE_ADD"), button("save", "Save", "PROFILE_SAVE"),
    ], { method: "GET" }, prepared);
    current.placementCommitHistory = "GROUP_ACTION_NO_EFFECT";

    expect(assessStructuredPlacement(current)).toMatchObject({ valid: false, blocker: "PLACEMENT_DYNAMIC_SERIALIZER_UNPROVEN" });
    expect(deriveAgentAdmissibleActions(current)).toEqual([]);
  });

  it("keeps group commit required when prepared controls are not form-serializable", () => {
    const container = "prepared-row";
    const current = observation([
      { ...field("url", "Website", "WEBSITE", "SATISFIED"), structuralContainerId: container },
      { ...field("title", "Website title", "WEBSITE_TITLE", "SATISFIED", "titles[]"), structuralContainerId: container },
      { ...button("add", "Add", "WEBSITE_ADD"), structuralContainerId: container }, button("save", "Save", "PROFILE_SAVE"),
    ], {}, prepared);
    const discovery = discoverStructuredPlacementCommit(current);
    expect(discovery).toMatchObject({ urlSerializable: false, titleSerializable: true, deterministicPattern: "GROUP_LOCAL_THEN_FORM_COMMIT" });
    expect(() => validateStructuredPlacementCommitProposal(discovery, {
      commitPattern: "FORM_SUBMIT_COMMIT", selectedActionId: "save", selectedActionRole: "PLACEMENT_FORM_ACTION",
      requiredSequence: "FORM_COMMIT", confidence: 0.95, missingEvidence: [],
    })).toThrow("PLACEMENT_FORM_SERIALIZATION_UNPROVEN");
  });

  it("rejects disabled prepared controls but permits repeated successful names", () => {
    const repeated = observation([
      field("existing", "Website", "WEBSITE", "PRESENT", "urls[]"),
      field("prepared", "Website", "WEBSITE", "SATISFIED", "urls[]"),
      button("save", "Save", "PROFILE_SAVE"),
    ], {}, prepared);
    const lineage = capturePreparedRowLineage(observation([
      field("existing-old", "Website", "WEBSITE", "PRESENT", "urls[]"),
      field("prepared-old", "Website", "WEBSITE", "EMPTY", "urls[]"),
      button("save-old", "Save", "PROFILE_SAVE"),
    ]), "prepared-old");
    repeated.placementPreparation = { websiteFilled: true, titleFilled: false, lineage };
    expect(discoverStructuredPlacementCommit(repeated)).toMatchObject({ urlSerializable: true });
    repeated.forms[0]!.controls.find((control) => control.id === "prepared")!.disabled = true;
    expect(discoverStructuredPlacementCommit(repeated)).toMatchObject({ urlSerializable: false });
  });

  it("isolates website-like checkboxes and unrelated URL fields", () => {
    const checkbox = { id: "dark", kind: "input" as const, type: "checkbox", label: "Dark Website Design", semanticRole: "UNKNOWN" as const, capabilities: { ...fill, fill: false, check: true }, completion: "UNCHECKED" as const };
    expect(assessStructuredPlacement(observation([checkbox]))).toMatchObject({ groupFound: false, blocker: "PLACEMENT_SURFACE_NOT_FOUND" });
    expect(assessStructuredPlacement(observation([field("personal", "Personal website", "WEBSITE"), field("company", "Company website", "WEBSITE"), button("save", "Save", undefined, "submit")]))).toMatchObject({ groupFound: true, valid: false, blocker: "PLACEMENT_FIELDS_AMBIGUOUS" });
  });

  it("prepares a typed group without exposing a commit, then binds the current commit", () => {
    const container = "website-entry";
    const initial = observation([{ ...field("url-old", "Website URL", "WEBSITE"), structuralContainerId: container }, { ...field("title-old", "Website title", "WEBSITE_TITLE"), structuralContainerId: container }, field("bio", "Biography", "UNKNOWN"), { ...button("add-old", "Add website", "WEBSITE_ADD"), structuralContainerId: container }]);
    expect(assessStructuredPlacement(initial)).toMatchObject({ valid: true, group: { lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED", controlIds: ["url-old", "title-old"] } });
    expect(deriveAgentAdmissibleActions(initial).map((action) => action.tool === "NAVIGATE" ? action.url : action.controlId)).toEqual(["url-old", "title-old"]);
    expect(deriveAgentMutationIntent(initial, { tool: "FILL", controlId: "url-old", valueRef: "WEBSITE" })).toBe("PLACEMENT_WRITE");

    const current = observation([{ ...field("url-current", "Website URL", "WEBSITE", "SATISFIED"), structuralContainerId: container }, { ...field("title-current", "Website title", "WEBSITE_TITLE", "SATISFIED"), structuralContainerId: container }, { ...button("add-current", "Add website", "WEBSITE_ADD"), structuralContainerId: container }], {}, prepared);
    expect(assessStructuredPlacement(current)).toMatchObject({ valid: true, group: { lifecycle: "COMMIT_READY", commitContract: "GROUP_COMMIT", commitControl: { id: "add-current" } } });
    expect(deriveAgentMutationIntent(current, { tool: "CLICK", controlId: "add-current" })).toBe("PLACEMENT_WRITE");
  });

  it("separates group and form ownership after preparation", () => {
    const container = "selected-row";
    const result = assessStructuredPlacement(observation([
      { ...field("url", "Website URL", "WEBSITE", "SATISFIED"), structuralContainerId: container },
      { ...field("title", "Website title", "WEBSITE_TITLE", "SATISFIED"), structuralContainerId: container },
      { ...button("add", "Add website", "WEBSITE_ADD"), structuralContainerId: container },
      button("save", "Save", "PROFILE_SAVE"),
    ], {}, prepared));
    expect(result).toMatchObject({ valid: true, group: {
      lifecycle: "COMMIT_READY", commitControl: { id: "add" }, commitContract: "GROUP_THEN_FORM_IF_REQUIRED",
      actionOwnership: [
        { control: { id: "add" }, ownership: "PLACEMENT_GROUP_ACTION", evidence: "SAME_STRUCTURED_CONTAINER" },
        { control: { id: "save" }, ownership: "PLACEMENT_FORM_ACTION", evidence: "OWNING_FORM" },
      ],
    } });
    expect(deriveAgentAdmissibleActions(observation([
      { ...field("url", "Website URL", "WEBSITE", "SATISFIED"), structuralContainerId: container },
      { ...field("title", "Website title", "WEBSITE_TITLE", "SATISFIED"), structuralContainerId: container },
      { ...button("add", "Add website", "WEBSITE_ADD"), structuralContainerId: container }, button("save", "Save", "PROFILE_SAVE"),
    ], {}, prepared)).map((action) => action.tool === "NAVIGATE" ? action.url : action.controlId)).toEqual(["add"]);
  });

  it("reassesses a production-shaped dynamic Add after the exact row is filled", () => {
    const initialControls = [
      field("existing-url", "URL to a website", "WEBSITE", "PRESENT", "urls[]"),
      field("existing-title", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("url-old", "Add a website", "WEBSITE", "EMPTY", "urls[]"),
      field("title-old", "Title of the website", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      button("add-old", "Add new link", "WEBSITE_ADD", "button", false),
      button("save-old", "Save", "PROFILE_SAVE"),
    ];
    expect(assessStructuredPlacement(observation(initialControls))).toMatchObject({ valid: true, group: { lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED", controlIds: ["url-old", "title-old"] } });

    const result = assessStructuredPlacement(observation([
      field("existing-url-current", "URL to a website", "WEBSITE", "PRESENT", "urls[]"),
      field("existing-title-current", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("url-current", "Add a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("title-current", "Title of the website", "WEBSITE_TITLE", "SATISFIED", "titles[]"),
      button("add-current", "Add new link", "WEBSITE_ADD"),
      { ...button("save-current", "Save", "PROFILE_SAVE"), declarativeCommit: { method: "POST" as const, serializesOwningForm: true as const, evidence: "INLINE_FORMDATA_MUTATION" as const } },
    ], {}, { websiteFilled: true, titleFilled: true, lineage: capturePreparedRowLineage(observation(initialControls), "url-old") }));
    expect(result).toMatchObject({ valid: true, group: { pattern: "ADD_WEBSITE_ROW", lifecycle: "COMMIT_READY", commitControl: { id: "save-current" }, commitContract: "FORM_COMMIT", commitDiscovery: { deterministicPattern: "FORM_SERIALIZES_STRUCTURED_ROWS", urlSerializable: true, titleSerializable: true } } });
    expect(result.group?.actionOwnership).toEqual(expect.arrayContaining([
      expect.objectContaining({ control: expect.objectContaining({ id: "add-current" }), ownership: "PLACEMENT_GROUP_ACTION", evidence: "EXACT_PREPARED_ROW_ADJACENCY" }),
      expect.objectContaining({ control: expect.objectContaining({ id: "save-current" }), ownership: "PLACEMENT_FORM_ACTION" }),
    ]));
  });

  it("fails closed when post-fill group actions are ambiguous", () => {
    const container = "selected-row";
    expect(assessStructuredPlacement(observation([
      { ...field("url", "Website URL", "WEBSITE", "SATISFIED"), structuralContainerId: container },
      { ...button("add-1", "Add website", "WEBSITE_ADD"), structuralContainerId: container },
      { ...button("add-2", "Save website", "WEBSITE_SAVE"), structuralContainerId: container },
    ], {}, prepared))).toMatchObject({ valid: false, blocker: "PLACEMENT_COMMIT_ACTION_AMBIGUOUS" });
  });

  it("reports missing post-fill commit precisely", () => {
    const initial = observation([
      field("url-existing", "URL to a website", "WEBSITE", "PRESENT", "urls[]"),
      field("title-existing", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("url-add", "Add a website", "WEBSITE", "EMPTY", "urls[]"),
      field("title-add", "Title of the website", "WEBSITE_TITLE", "EMPTY", "titles[]"),
    ], { method: "GET" });
    expect(assessStructuredPlacement(initial)).toMatchObject({ valid: true, group: { lifecycle: "PREPARING", urlControl: { id: "url-add" } } });
    const current = observation([
      field("url-existing-2", "URL to a website", "WEBSITE", "PRESENT", "urls[]"),
      field("title-existing-2", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("url-current", "Add a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("title-current", "Title of the website", "WEBSITE_TITLE", "SATISFIED", "titles[]"),
    ], { method: "GET" }, { websiteFilled: true, titleFilled: true, lineage: capturePreparedRowLineage(initial, "url-add") });
    expect(assessStructuredPlacement(current)).toMatchObject({ groupFound: true, valid: false, blocker: "PLACEMENT_COMMIT_ACTION_UNAVAILABLE" });
  });

  it("requires exactly one normalized current prepared row", () => {
    expect(assessStructuredPlacement(observation([
      field("url-existing", "URL", "WEBSITE", "PRESENT", "urls[]"),
      field("url-empty", "Add a website", "WEBSITE", "EMPTY", "urls[]"),
      button("save", "Save", "PROFILE_SAVE"),
    ], {}, prepared))).toMatchObject({ valid: false, blocker: "PLACEMENT_PREPARED_GROUP_LOST" });
    expect(assessStructuredPlacement(observation([
      field("url-1", "URL", "WEBSITE", "SATISFIED", "urls[]"),
      field("url-2", "URL", "WEBSITE", "SATISFIED", "urls[]"),
      button("save", "Save", "PROFILE_SAVE"),
    ], {}, prepared))).toMatchObject({ valid: false, blocker: "PLACEMENT_PREPARED_GROUP_LOST" });
  });

  it("rebinds the selected empty row when historical rows contain duplicate targets", () => {
    const initial = observation([
      field("historical-1", "URL to a website", "WEBSITE", "PRESENT", "urls[]"),
      field("historical-title-1", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("historical-2", "URL to a website", "WEBSITE", "PRESENT", "urls[]"),
      field("historical-title-2", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("selected-old", "Add a website", "WEBSITE", "EMPTY", "urls[]"),
      field("selected-title-old", "Title of the website", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      button("add-old", "Add new link", "WEBSITE_ADD", "button", false),
      button("save-old", "Save", "PROFILE_SAVE"),
    ]);
    const lineage = capturePreparedRowLineage(initial, "selected-old");
    expect(lineage).toBeDefined();

    const current = observation([
      field("historical-1-current", "URL to a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("historical-title-1-current", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("historical-2-current", "URL to a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("historical-title-2-current", "Title of the website", "WEBSITE_TITLE", "PRESENT", "titles[]"),
      field("selected-current", "Add a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("selected-title-current", "Title of the website", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      button("add-current", "Add new link", "WEBSITE_ADD"),
      button("save-current", "Save", "PROFILE_SAVE", "submit"),
    ], {}, { websiteFilled: true, titleFilled: false, lineage });

    expect(assessStructuredPlacement(current)).toMatchObject({
      valid: true,
      group: {
        lifecycle: "PREPARING",
        urlControl: { id: "selected-current" },
        titleControl: { id: "selected-title-current" },
        continuity: { verdict: "PREPARED_GROUP_REBOUND", globalTargetMatches: 3, candidateCount: 1 },
      },
    });
  });

  it("rebinds a uniquely fingerprinted prepared row after reorder and insertion", () => {
    const selectedFingerprint = "selected-semantic-container";
    const initial = observation([
      { ...field("historical", "URL to a website", "WEBSITE", "PRESENT", "urls[]"), structuralContainerFingerprint: "historical-container" },
      { ...field("historical-title", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"), structuralContainerFingerprint: "historical-container" },
      { ...field("selected-old", "Add a website", "WEBSITE", "EMPTY", "urls[]"), structuralContainerFingerprint: selectedFingerprint },
      { ...field("selected-title-old", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"), structuralContainerFingerprint: selectedFingerprint },
    ]);
    const lineage = capturePreparedRowLineage(initial, "selected-old");

    const current = observation([
      { ...field("selected-current", "Add a website", "WEBSITE", "SATISFIED", "urls[]"), structuralContainerFingerprint: selectedFingerprint },
      { ...field("selected-title-current", "Website title", "WEBSITE_TITLE", "SATISFIED", "titles[]"), structuralContainerFingerprint: selectedFingerprint },
      { ...field("inserted", "URL to a website", "WEBSITE", "PRESENT", "urls[]"), structuralContainerFingerprint: "inserted-container" },
      { ...field("inserted-title", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"), structuralContainerFingerprint: "inserted-container" },
      { ...field("historical-current", "URL to a website", "WEBSITE", "SATISFIED", "urls[]"), structuralContainerFingerprint: "historical-container" },
      { ...field("historical-title-current", "Website title", "WEBSITE_TITLE", "PRESENT", "titles[]"), structuralContainerFingerprint: "historical-container" },
      { ...button("add-current", "Add website", "WEBSITE_ADD"), structuralContainerFingerprint: selectedFingerprint },
      button("save-current", "Save", "PROFILE_SAVE", "submit"),
    ], {}, { websiteFilled: true, titleFilled: true, lineage });

    expect(assessStructuredPlacement(current)).toMatchObject({ valid: true, group: { urlControl: { id: "selected-current" }, continuity: { verdict: "PREPARED_GROUP_REBOUND", candidateCount: 1 } } });
  });

  it("fails closed when two current rows are equally plausible lineage successors", () => {
    const initial = observation([field("selected-old", "Add a website", "WEBSITE", "EMPTY", "urls[]"), field("selected-title-old", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]")]);
    const lineage = capturePreparedRowLineage(initial, "selected-old");
    const current = observation([
      field("candidate-a", "Add a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("candidate-title-a", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      field("candidate-b", "Add a website", "WEBSITE", "SATISFIED", "urls[]"),
      field("candidate-title-b", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"),
    ], {}, { websiteFilled: true, titleFilled: false, lineage });

    expect(assessStructuredPlacement(current)).toMatchObject({ valid: false, blocker: "PLACEMENT_PREPARED_GROUP_LOST", continuity: { verdict: "PREPARED_GROUP_AMBIGUOUS", candidateCount: 2 } });
  });

  it("fails closed for several empty repeated rows", () => {
    expect(assessStructuredPlacement(observation([
      field("url-1", "Add a website", "WEBSITE", "EMPTY", "urls[]"), field("title-1", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"),
      field("url-2", "Add a website", "WEBSITE", "EMPTY", "urls[]"), field("title-2", "Website title", "WEBSITE_TITLE", "EMPTY", "titles[]"), button("add", "Add website", "WEBSITE_ADD"),
    ]))).toMatchObject({ valid: false, blocker: "PLACEMENT_FIELDS_AMBIGUOUS" });
  });

  it("supports form commit and evidence-bound autosave without weakening preparation", () => {
    expect(assessStructuredPlacement(observation([field("url", "Website", "WEBSITE") , button("save", "Save", undefined, "submit")]))).toMatchObject({ valid: true, group: { lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED" } });
    expect(assessStructuredPlacement(observation([field("url-current", "Website", "WEBSITE", "SATISFIED", "website"), button("save-current", "Save", undefined, "submit")], {}, prepared))).toMatchObject({ valid: true, group: { lifecycle: "COMMIT_READY", commitContract: "FORM_COMMIT", saveMechanism: "FORM_SUBMIT" } });
    expect(assessStructuredPlacement(observation([field("url", "Website", "WEBSITE")], { autosave: { controlId: "url", trigger: "BLUR", method: "POST", actionPath: "/profile/autosave", currentEvidence: "DECLARED_SAME_ORIGIN_MUTATION" } }))).toMatchObject({ valid: true, group: { lifecycle: "PREPARING" } });
    expect(assessStructuredPlacement(observation([field("url-current", "Website", "WEBSITE", "SATISFIED")], { autosave: { controlId: "url-current", trigger: "BLUR", method: "POST", actionPath: "/profile/autosave", currentEvidence: "DECLARED_SAME_ORIGIN_MUTATION" } }, prepared))).toMatchObject({ valid: true, group: { lifecycle: "COMMIT_READY", pattern: "AUTOSAVE_WEBSITE_FIELD", autosave: true, saveMechanism: "AUTOSAVE_COMMIT" } });
    expect(assessStructuredPlacement(observation([field("url-current", "Website", "WEBSITE", "SATISFIED")], {}, prepared))).toMatchObject({ valid: false, blocker: "PLACEMENT_COMMIT_ACTION_UNAVAILABLE" });
    expect(assessStructuredPlacement(observation([field("url", "Website", "WEBSITE"), button("save", "Save", undefined, "submit")], { actionSafe: false }))).toMatchObject({ valid: false, blocker: "PLACEMENT_PATTERN_UNSUPPORTED" });
  });

  it("accepts one current form action and fails closed on post-fill ambiguity", () => {
    const externalSave = { ...button("save", "Save", "PROFILE_SAVE"), formAssociation: "FORM_ATTRIBUTE" as const, declarativeCommit: { method: "POST" as const, serializesOwningForm: true as const, evidence: "INLINE_FORMDATA_MUTATION" as const } };
    expect(assessStructuredPlacement(observation([field("url", "Website", "WEBSITE", "SATISFIED", "website"), externalSave], {}, prepared))).toMatchObject({ valid: true, group: { lifecycle: "COMMIT_READY", commitControl: { id: "save" }, commitContract: "FORM_COMMIT", associationEvidence: "FORM_ATTRIBUTE" } });
    expect(assessStructuredPlacement(observation([
      field("url", "Website", "WEBSITE", "SATISFIED", "website"), externalSave,
      { ...button("save-profile", "Save profile", "PROFILE_SAVE"), formAssociation: "FORM_ATTRIBUTE" as const },
    ], {}, prepared))).toMatchObject({ valid: false, blocker: "PLACEMENT_COMMIT_ACTION_AMBIGUOUS" });
  });
});
