import { CrowdOpportunityAction } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { contentHash, evaluateForumDraft } from "./crowd-placement-policy";
import { buildForumDraft } from "./forum-draft-generator";

describe("deterministic forum draft generator", () => {
  it("builds a policy-valid reply without a title and with the exact target URL", () => {
    const draft = buildForumDraft({
      action: CrowdOpportunityAction.reply_existing,
      targetUrl: "https://target.example/guide",
      targetAnchor: "Автоматизация ссылок",
      targetDescription: "Нейтральное руководство по настройке",
      contextTitle: "Как организовать процесс",
      language: "ru",
      variant: 1
    });

    expect(draft.title).toBeUndefined();
    expect(draft.body).toContain("https://target.example/guide");
    expect(evaluateForumDraft({
      action: CrowdOpportunityAction.reply_existing,
      body: draft.body,
      targetUrl: "https://target.example/guide",
      expectedLanguage: "ru"
    })).toMatchObject({ passed: true });
  });

  it("builds a titled topic and gives every regeneration a new content hash", () => {
    const first = buildForumDraft({
      action: CrowdOpportunityAction.create_topic,
      targetUrl: "https://target.example/guide",
      targetAnchor: "Link automation guide",
      language: "en",
      variant: 1
    });
    const regenerated = buildForumDraft({
      action: CrowdOpportunityAction.create_topic,
      targetUrl: "https://target.example/guide",
      targetAnchor: "Link automation guide",
      language: "en",
      variant: 4
    });

    expect(first.title?.length).toBeGreaterThanOrEqual(10);
    expect(contentHash({
      action: CrowdOpportunityAction.create_topic,
      title: first.title,
      body: first.body,
      targetUrl: "https://target.example/guide"
    })).not.toBe(contentHash({
      action: CrowdOpportunityAction.create_topic,
      title: regenerated.title,
      body: regenerated.body,
      targetUrl: "https://target.example/guide"
    }));
  });
});
