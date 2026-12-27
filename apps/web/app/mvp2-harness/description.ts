import { createElement } from "react";

interface HarnessDescriptionProps {
  text: string;
}

export function HarnessDescription({ text }: HarnessDescriptionProps) {
  return createElement("div", null, text);
}

export function safeHarnessTargetHref(value: string | null | undefined) {
  if (!value) return "https://example.com/";
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : "https://example.com/";
  } catch {
    return "https://example.com/";
  }
}
