import type { WorkerJobPayload } from "../api-client";
import type { WorkerConfig } from "../config";

type TargetLanguageCode = "auto" | "az" | "en" | "pt" | "ru" | "tr";

interface TargetLanguageHint {
  code: TargetLanguageCode;
  name: string;
}

const TARGET_LANGUAGE_BY_TLD = new Map<string, TargetLanguageHint>([
  ["az", { code: "az", name: "Azerbaijani" }],
  ["pt", { code: "pt", name: "Portuguese" }],
  ["ru", { code: "ru", name: "Russian" }],
  ["su", { code: "ru", name: "Russian" }],
  ["рф", { code: "ru", name: "Russian" }],
  ["by", { code: "ru", name: "Russian" }],
  ["tr", { code: "tr", name: "Turkish" }]
]);
const TARGET_LANGUAGE_BY_PATH = new Map<string, TargetLanguageHint>([
  ["az", { code: "az", name: "Azerbaijani" }],
  ["en", { code: "en", name: "English" }],
  ["pt", { code: "pt", name: "Portuguese" }],
  ["ru", { code: "ru", name: "Russian" }],
  ["tr", { code: "tr", name: "Turkish" }]
]);
const AUTO_LANGUAGE: TargetLanguageHint = {
  code: "auto",
  name: "the target link's primary language, inferred from its URL, domain, path, and anchor text"
};
const PERSONAS = [
  "Maya Bennett",
  "Daniel Harper",
  "Nora Hayes",
  "Ethan Brooks",
  "Clara Reed",
  "Jonah Pierce",
  "Iris Coleman",
  "Miles Foster",
  "Sophie Grant",
  "Caleb Morgan"
];

export async function resolveDescription(config: WorkerConfig, job: WorkerJobPayload): Promise<string> {
  if (!job.site.supportsDescription) return "";
  const existing = job.targetLink?.description?.trim();
  if (existing) return existing;

  return fallbackDescription(job);
}

export function resolveProfileName(job: WorkerJobPayload): string {
  return PERSONAS[hashString(`${job.project.id}:${job.id}:${job.site.domain}`) % PERSONAS.length];
}

export function resolveProfileSlug(job: WorkerJobPayload): string {
  return slugify(resolveProfileName(job)) || `profile-${job.id.slice(0, 8)}`;
}

export function resolvePlacementTitle(job: WorkerJobPayload): string {
  const anchor = job.targetLink?.anchor?.trim();
  const targetDomain = domainFromUrl(job.targetLink?.url ?? job.project.targetUrl);
  const subject = anchor || targetDomain || "Web notes";
  const language = inferTargetLanguage(job).code;
  if (language === "az") return `${subject} haqqinda qeydlər`;
  if (language === "pt") return `Notas sobre ${subject}`;
  if (language === "ru") return `Заметки о ${subject}`;
  if (language === "tr") return `${subject} notları`;
  return `Notes on ${subject}`;
}

export function resolveSourceReferenceLabel(job: WorkerJobPayload): string {
  const language = inferTargetLanguage(job).code;
  if (language === "az") return "Mənbə URL-i ictimai istinad üçün saxlanıldı";
  if (language === "pt") return "URL de origem salvo para referencia publica";
  if (language === "ru") return "Исходный URL сохранен для публичной справки";
  if (language === "tr") return "Kaynak URL herkese açık referans için kaydedildi";
  return "Source URL saved for public reference";
}

export function sanitizeVeriFlowLabel(value: string, job: WorkerJobPayload): string {
  const cleaned = value.replace(/\bVeriFlow(?:\s+AUTO[-\w]*)?/gi, resolveProfileName(job)).trim();
  return cleaned || resolveProfileName(job);
}

function fallbackDescription(job: WorkerJobPayload): string {
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const anchor = job.targetLink?.anchor || targetUrl;
  const targetDomain = domainFromUrl(targetUrl);
  const language = inferTargetLanguage(job).code;
  if (language === "az") {
    return [
      `Bu qisa qeyd ${targetDomain} sehifesinin movzusuna fokuslanir.`,
      `${anchor} haqqinda davam etmək istəyən oxucular üçün neytral kontekst təqdim edir.`,
      "Mətn əlavə linklər artırmadan təbii dərc dili saxlayır."
    ].join(" ");
  }
  if (language === "pt") {
    return [
      `Esta breve nota foca no tema da pagina ${targetDomain}.`,
      `Ela oferece contexto neutro para leitores que querem continuar pelo material sobre ${anchor}.`,
      "O texto evita promessas promocionais e mantem a publicacao natural sem links extras."
    ].join(" ");
  }
  if (language === "ru") {
    return [
      `Краткая заметка посвящена теме страницы ${targetDomain}.`,
      `В тексте собран нейтральный контекст, который помогает перейти к материалу по запросу ${anchor}.`,
      "Формулировка без рекламных обещаний и лишних ссылок сохраняет описание естественным для публикации."
    ].join(" ");
  }
  if (language === "tr") {
    return [
      `Bu kısa not ${targetDomain} sayfasının konusuna odaklanır.`,
      `${anchor} hakkında devam etmek isteyen okuyucular için tarafsız bir bağlam sunar.`,
      "Metin, ek bağlantılar eklemeden doğal bir yayın dili kullanır."
    ].join(" ");
  }

  return [
    `This short note focuses on the topic behind ${targetDomain}.`,
    `It gives neutral context for readers who want to continue to the referenced material about ${anchor}.`,
    "The wording avoids promotional claims and keeps the placement natural without adding extra links."
  ].join(" ");
}

function inferTargetLanguage(job: WorkerJobPayload): TargetLanguageHint {
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const text = [targetUrl, job.targetLink?.anchor, job.targetLink?.description].filter(Boolean).join(" ");
  const scriptLanguage = inferLanguageFromScript(text);
  if (scriptLanguage) return scriptLanguage;

  const pathLanguage = inferLanguageFromUrlPath(targetUrl);
  if (pathLanguage) return pathLanguage;

  const domain = domainFromUrl(targetUrl);
  const tld = domain.split(".").pop()?.toLowerCase();
  if (tld && TARGET_LANGUAGE_BY_TLD.has(tld)) return TARGET_LANGUAGE_BY_TLD.get(tld)!;

  const domainLanguage = inferLanguageFromDomain(domain);
  if (domainLanguage) return domainLanguage;

  return AUTO_LANGUAGE;
}

function inferLanguageFromScript(text: string): TargetLanguageHint | undefined {
  if (/[а-яё]/i.test(text)) return { code: "ru", name: "Russian" };
  if (/[çğıİöşüÇĞÖŞÜ]/.test(text)) return { code: "tr", name: "Turkish" };
  return undefined;
}

function inferLanguageFromUrlPath(input: string): TargetLanguageHint | undefined {
  try {
    const url = new URL(input);
    const firstSegment = url.pathname.split("/").find(Boolean)?.toLowerCase();
    const languageCode = firstSegment?.match(/^([a-z]{2})(?:[-_][a-z]{2})?$/)?.[1];
    return languageCode ? TARGET_LANGUAGE_BY_PATH.get(languageCode) : undefined;
  } catch {
    return undefined;
  }
}

function inferLanguageFromDomain(domain: string): TargetLanguageHint | undefined {
  const normalized = stripDiacritics(domain.toLowerCase());
  if (/\btr\b/.test(normalized.replace(/[^a-z0-9]+/g, " ")) || /giris|giriss|guncel|turkiye|bahis/.test(normalized)) {
    return { code: "tr", name: "Turkish" };
  }
  return undefined;
}

function domainFromUrl(input: string): string {
  try {
    return new URL(input).hostname.replace(/^www\./, "");
  } catch {
    return input.replace(/^https?:\/\//, "").split("/")[0]?.replace(/^www\./, "") ?? input;
  }
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

function stripDiacritics(input: string): string {
  return input.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function hashString(input: string): number {
  let hash = 0;
  for (const char of input) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return hash;
}
