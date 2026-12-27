import { CrowdOpportunityAction } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { buildDiscourseEnvelope, planForumDispatch } from "./discourse-dispatch-adapter";

const base = {
  engine: "discourse",
  body: "Полезный ответ с контекстом и ссылкой https://target.example/guide",
  identityRef: "site-account:forum-1",
  targetUrl: "https://target.example/guide",
  snapshotHash: "a".repeat(64),
  termsPolicyHash: "b".repeat(64)
};

describe("Discourse shadow dispatch adapter", () => {
  it("builds a deterministic reply envelope without executing a request", () => {
    const envelope = buildDiscourseEnvelope({
      ...base,
      action: CrowdOpportunityAction.reply_existing,
      contextUrl: "https://forum.example/t/link-automation/42/7"
    });

    expect(envelope).toMatchObject({
      adapterKey: "discourse-posts-v1",
      operation: "reply_topic",
      method: "POST",
      endpointUrl: "https://forum.example/posts.json",
      body: { raw: base.body, topic_id: 42 },
      identityRef: "site-account:forum-1",
      externalWriteCreated: false
    });
    expect(envelope.dedupeKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(envelope).not.toHaveProperty("headers");
    expect(envelope).not.toHaveProperty("credential");
  });

  it("builds a create-topic envelope only with an exact category and title", () => {
    const envelope = buildDiscourseEnvelope({
      ...base,
      action: CrowdOpportunityAction.create_topic,
      contextUrl: "https://forum.example/c/marketing/9",
      title: "Автоматизация работы с форумами"
    });

    expect(envelope).toMatchObject({
      operation: "create_topic",
      body: { raw: base.body, title: "Автоматизация работы с форумами", category: 9 }
    });
  });

  it("fails closed for unsupported engines or incomplete Discourse context", () => {
    expect(planForumDispatch({
      ...base,
      engine: "phpbb",
      action: CrowdOpportunityAction.reply_existing,
      contextUrl: "https://forum.example/viewtopic.php?t=42"
    })).toEqual({ supported: false, adapterKey: null, reason: "adapter_not_available", envelope: null });
    expect(planForumDispatch({
      ...base,
      action: CrowdOpportunityAction.reply_existing,
      contextUrl: "https://forum.example/latest"
    })).toEqual({ supported: false, adapterKey: null, reason: "discourse_topic_id_missing", envelope: null });
  });
});
