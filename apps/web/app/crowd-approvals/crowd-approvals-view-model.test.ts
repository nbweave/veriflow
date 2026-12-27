import { describe, expect, it } from "vitest";
import {
  canCancelCrowdPlan,
  canCollectCrowdPlan,
  canCreateCrowdPlan,
  canCreateCrowdDraft,
  canDecideCrowdPlan,
  canQueueCrowdPlan,
  crowdQueueCounts,
  crowdStatusLabel,
  selectPrimaryOpportunity
} from "./crowd-approvals-view-model";

describe("Crowd approvals view model", () => {
  it("summarizes the operator queue without counting approved plans as pending", () => {
    expect(crowdQueueCounts([
      { id: "1", status: "awaiting_approval" },
      { id: "2", status: "collecting" },
      { id: "3", status: "manual_review" },
      { id: "4", status: "approved" }
    ])).toEqual({ total: 4, awaiting: 1, collecting: 2, approved: 1 });
    expect(crowdStatusLabel("awaiting_approval")).toBe("Ожидает решения");
  });

  it("allows an explicitly enabled single approved plan to be queued", () => {
    const approved = { id: "plan", status: "approved", activeApprovalId: "approval" };
    expect(canQueueCrowdPlan(approved, { queueEnabled: true }, true)).toBe(true);
    expect(canQueueCrowdPlan({ ...approved, status: "queue_pending" }, { queueEnabled: true }, true)).toBe(true);
    expect(canQueueCrowdPlan(approved, { queueEnabled: false }, true)).toBe(false);
    expect(canQueueCrowdPlan({ ...approved, status: "queued" }, { queueEnabled: true }, true)).toBe(false);
    expect(canQueueCrowdPlan(approved, { queueEnabled: true }, false)).toBe(false);
  });

  it("keeps the server selection authoritative and otherwise prefers eligible replies", () => {
    const opportunities = [
      { id: "topic", status: "eligible", recommendedAction: "create_topic", relevanceScore: 0.9 },
      { id: "reply", status: "eligible", recommendedAction: "reply_existing", relevanceScore: 0.7 },
      { id: "manual", status: "rejected", recommendedAction: "manual_review", relevanceScore: 1 }
    ];
    expect(selectPrimaryOpportunity(opportunities, "topic")?.id).toBe("topic");
    expect(selectPrimaryOpportunity(opportunities)?.id).toBe("reply");
  });

  it("disables every mutation for viewers and keeps queueing outside the UI", () => {
    const plan = { id: "plan", status: "awaiting_approval", selectedDraftRevisionId: "draft" };
    const opportunity = { id: "op", status: "eligible", recommendedAction: "reply_existing" };
    expect(canCollectCrowdPlan(plan, false)).toBe(false);
    expect(canCollectCrowdPlan({ ...plan, status: "approved" }, true)).toBe(true);
    expect(canCreateCrowdDraft(plan, opportunity, false)).toBe(false);
    expect(canDecideCrowdPlan(plan, false)).toBe(false);
    expect(canCreateCrowdDraft({ ...plan, status: "cancelled" }, opportunity, true)).toBe(false);
    expect(canCreateCrowdPlan({
      projectId: "project-1",
      projectRunId: "run-1",
      targetLinkId: "target-1",
      siteId: "site-1"
    }, false)).toBe(false);
  });

  it("requires an exact project/run/target/site tuple before creating a plan", () => {
    expect(canCreateCrowdPlan({
      projectId: "project-1",
      projectRunId: "run-1",
      targetLinkId: "target-1",
      siteId: "site-1"
    }, true)).toBe(true);
    expect(canCreateCrowdPlan({ projectId: "project-1" }, true)).toBe(false);
  });

  it("moves cancellation to project controls after VNext takes ownership", () => {
    const plan = { id: "plan-1", status: "queued" };
    expect(canCancelCrowdPlan(plan, "crowd", true)).toBe(true);
    expect(canCancelCrowdPlan(plan, "vnext", true)).toBe(false);
    expect(canCancelCrowdPlan(plan, "crowd", false)).toBe(false);
  });
});
