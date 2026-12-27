import { CrowdOpportunityAction } from "@prisma/client";

export const FORUM_DRAFT_GENERATOR_VERSION = "deterministic-context-v1";

export interface ForumDraftGeneratorInput {
  action: CrowdOpportunityAction;
  targetUrl: string;
  targetAnchor?: string | null;
  targetDescription?: string | null;
  contextTitle?: string | null;
  language?: string | null;
  variant: number;
}

export function buildForumDraft(input: ForumDraftGeneratorInput) {
  const russian = (input.language ?? "").toLowerCase().startsWith("ru");
  const targetName = safeText(input.targetAnchor, 90) || hostLabel(input.targetUrl);
  const targetDescription = safeText(input.targetDescription, 180);
  const contextTitle = safeText(input.contextTitle, 120);
  const variant = Math.max(1, input.variant);
  const lead = russian
    ? [
        "Для полноты обсуждения полезно сверить практические детали и ограничения.",
        "К теме можно добавить нейтральный справочный материал с конкретными деталями.",
        "В этом контексте уместно отдельно проверить условия и доступные варианты."
      ][(variant - 1) % 3]!
    : [
        "For completeness, it is useful to review the practical details and limitations.",
        "A neutral reference with concrete details may help this discussion.",
        "In this context, the available options and constraints are worth checking."
      ][(variant - 1) % 3]!;
  const context = contextTitle
    ? russian ? `Контекст ветки: «${contextTitle}».` : `Discussion context: “${contextTitle}”.`
    : "";
  const description = targetDescription
    ? russian ? `Краткое описание: ${targetDescription}.` : `Brief description: ${targetDescription}.`
    : "";
  const reference = russian
    ? `Справочный материал «${targetName}»: ${input.targetUrl}`
    : `Reference “${targetName}”: ${input.targetUrl}`;
  const revisionNote = russian ? `Редакция материала: ${variant}.` : `Reference revision: ${variant}.`;
  const body = [lead, context, description, reference, revisionNote].filter(Boolean).join(" ");

  if (input.action === CrowdOpportunityAction.reply_existing) {
    return { title: undefined, body };
  }
  if (input.action === CrowdOpportunityAction.create_topic) {
    const title = russian
      ? `Практические материалы: ${targetName}`
      : `Practical reference: ${targetName}`;
    return { title: title.slice(0, 200), body };
  }
  throw new Error("Draft generation supports only reply_existing or create_topic");
}

function safeText(value: string | null | undefined, maxLength: number) {
  if (!value) return "";
  return value
    .replace(/https?:\/\/\S+/giu, "")
    .replace(/[<>\[\]{}]/gu, " ")
    .replace(/(?:ignore|игнорируй|system prompt|системн(?:ый|ые) промпт)/giu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLength)
    .replace(/[.,;:!?]+$/u, "");
}

function hostLabel(targetUrl: string) {
  try {
    return new URL(targetUrl).hostname.replace(/^www\./u, "");
  } catch {
    return "материал";
  }
}
