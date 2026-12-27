import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HarnessDescription, safeHarnessTargetHref } from "./description";

describe("MVP2 harness description", () => {
  it("renders query-controlled markup as text instead of executable HTML", () => {
    const payload = '<img src=x onerror="globalThis.compromised=true"><script>alert(1)</script>';
    const html = renderToStaticMarkup(createElement(HarnessDescription, { text: payload }));

    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
  });

  it.each(["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "not-a-url"])(
    "does not publish an unsafe target URL: %s",
    (target) => {
      expect(safeHarnessTargetHref(target)).toBe("https://example.com/");
    }
  );

  it("keeps absolute HTTP(S) placement targets", () => {
    expect(safeHarnessTargetHref("https://target.example/path?q=1")).toBe("https://target.example/path?q=1");
    expect(safeHarnessTargetHref("http://target.example/path")).toBe("http://target.example/path");
  });
});
