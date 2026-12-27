import { CrowdOpportunityAction } from "@prisma/client";
import { normalizeForumUrl, stableHash } from "./crowd-placement-policy";

export interface ForumDispatchPlanInput {
  engine?: string | null;
  action: CrowdOpportunityAction;
  contextUrl: string;
  title?: string | null;
  body: string;
  identityRef: string;
  targetUrl: string;
  snapshotHash: string;
  termsPolicyHash: string;
}

export interface ForumDispatchEnvelope {
  adapterKey: "discourse-posts-v1";
  operation: "reply_topic" | "create_topic";
  method: "POST";
  endpointUrl: string;
  body: Record<string, string | number>;
  identityRef: string;
  targetUrl: string;
  snapshotHash: string;
  termsPolicyHash: string;
  dedupeKey: string;
  externalWriteCreated: false;
}

export type ForumDispatchPlan =
  | { supported: true; adapterKey: ForumDispatchEnvelope["adapterKey"]; envelope: ForumDispatchEnvelope }
  | { supported: false; adapterKey: null; reason: string; envelope: null };

/**
 * Builds an immutable adapter envelope only. It intentionally has no HTTP,
 * queue, credential-resolution or browser dependency.
 */
export function planForumDispatch(input: ForumDispatchPlanInput): ForumDispatchPlan {
  if ((input.engine ?? "").trim().toLowerCase() !== "discourse") {
    return { supported: false, adapterKey: null, reason: "adapter_not_available", envelope: null };
  }
  try {
    const envelope = buildDiscourseEnvelope(input);
    return { supported: true, adapterKey: envelope.adapterKey, envelope };
  } catch (error) {
    return {
      supported: false,
      adapterKey: null,
      reason: error instanceof Error && /^[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "adapter_payload_invalid",
      envelope: null
    };
  }
}

export function buildDiscourseEnvelope(input: ForumDispatchPlanInput): ForumDispatchEnvelope {
  const contextUrl = new URL(normalizeForumUrl(input.contextUrl));
  const endpointUrl = new URL("/posts.json", contextUrl.origin).toString();
  const raw = input.body.trim();
  if (!raw) throw new Error("adapter_body_missing");

  let operation: ForumDispatchEnvelope["operation"];
  let body: ForumDispatchEnvelope["body"];
  if (input.action === CrowdOpportunityAction.reply_existing) {
    const topicId = discourseContextId(contextUrl.pathname, "t");
    if (!topicId) throw new Error("discourse_topic_id_missing");
    operation = "reply_topic";
    body = { raw, topic_id: topicId };
  } else if (input.action === CrowdOpportunityAction.create_topic) {
    const categoryId = discourseContextId(contextUrl.pathname, "c");
    const title = input.title?.trim() ?? "";
    if (!categoryId) throw new Error("discourse_category_id_missing");
    if (!title) throw new Error("discourse_topic_title_missing");
    operation = "create_topic";
    body = { raw, title, category: categoryId };
  } else {
    throw new Error("adapter_action_not_supported");
  }

  const frozen = {
    adapterKey: "discourse-posts-v1" as const,
    operation,
    method: "POST" as const,
    endpointUrl,
    body,
    identityRef: input.identityRef,
    targetUrl: input.targetUrl,
    snapshotHash: input.snapshotHash,
    termsPolicyHash: input.termsPolicyHash
  };
  return {
    ...frozen,
    dedupeKey: stableHash(frozen),
    externalWriteCreated: false
  };
}

function discourseContextId(pathname: string, marker: "t" | "c") {
  const match = pathname.match(new RegExp(`/${marker}/(?:[^/]+/)?(\\d+)(?:/|$)`, "u"));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
