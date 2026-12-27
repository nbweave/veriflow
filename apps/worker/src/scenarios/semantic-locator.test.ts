import { describe, expect, it, vi } from "vitest";
import { describePlaywrightLocator, resolvePlaywrightLocator } from "./semantic-locator";

describe("semantic Playwright locator resolution", () => {
  it("keeps selector strings and explicit CSS locators backward compatible", () => {
    const cssLocator = { id: "css" };
    const locator = vi.fn(() => cssLocator);
    const page = { locator };

    expect(resolvePlaywrightLocator(page as never, "form#profile")).toBe(cssLocator);
    expect(resolvePlaywrightLocator(page as never, { kind: "css", value: "form#profile" })).toBe(cssLocator);
    expect(locator).toHaveBeenNthCalledWith(1, "form#profile");
    expect(locator).toHaveBeenNthCalledWith(2, "form#profile");
  });

  it("maps role, label, placeholder, text and testId locators to Playwright APIs", () => {
    const results = {
      role: { id: "role" },
      label: { id: "label" },
      placeholder: { id: "placeholder" },
      text: { id: "text" },
      testId: { id: "testId" }
    };
    const page = {
      getByRole: vi.fn(() => results.role),
      getByLabel: vi.fn(() => results.label),
      getByPlaceholder: vi.fn(() => results.placeholder),
      getByText: vi.fn(() => results.text),
      getByTestId: vi.fn(() => results.testId)
    };

    expect(resolvePlaywrightLocator(page as never, { kind: "role", role: "button", name: "Save", exact: true })).toBe(results.role);
    expect(resolvePlaywrightLocator(page as never, { kind: "label", value: "E-mail", exact: true })).toBe(results.label);
    expect(resolvePlaywrightLocator(page as never, { kind: "placeholder", value: "Website" })).toBe(results.placeholder);
    expect(resolvePlaywrightLocator(page as never, { kind: "text", value: "Profile saved" })).toBe(results.text);
    expect(resolvePlaywrightLocator(page as never, { kind: "testId", value: "profile-submit" })).toBe(results.testId);

    expect(page.getByRole).toHaveBeenCalledWith("button", { name: "Save", exact: true });
    expect(page.getByLabel).toHaveBeenCalledWith("E-mail", { exact: true });
    expect(page.getByPlaceholder).toHaveBeenCalledWith("Website", undefined);
    expect(page.getByText).toHaveBeenCalledWith("Profile saved", undefined);
    expect(page.getByTestId).toHaveBeenCalledWith("profile-submit");
  });

  it("resolves a typed target inside a frame owner locator", () => {
    const target = { id: "framed-target" };
    const frameRoot = { getByRole: vi.fn(() => target) };
    const frameOwner = { contentFrame: vi.fn(() => frameRoot) };
    const page = { locator: vi.fn(() => frameOwner) };

    expect(resolvePlaywrightLocator(page as never, {
      kind: "frame",
      frame: { kind: "css", value: "iframe.editor" },
      target: { kind: "role", role: "textbox", name: "Content" }
    })).toBe(target);
    expect(page.locator).toHaveBeenCalledWith("iframe.editor");
    expect(frameOwner.contentFrame).toHaveBeenCalledOnce();
    expect(frameRoot.getByRole).toHaveBeenCalledWith("textbox", { name: "Content" });
  });

  it("fails closed for malformed runtime locators and produces bounded diagnostics", () => {
    expect(() => resolvePlaywrightLocator({} as never, { kind: "role", role: "invalid" } as never)).toThrow("Unsupported ARIA role");
    expect(describePlaywrightLocator({ kind: "label", value: "Biography" })).toBe('{"kind":"label","value":"Biography"}');
  });
});
