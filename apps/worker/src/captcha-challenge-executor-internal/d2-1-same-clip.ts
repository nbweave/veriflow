import type { Frame, Page } from "playwright";
import { isOfficialRecaptchaFrame, recaptchaClickProofs } from "./d1-0-image-captcha-topology-reason";
import type { CustomImageGrid, RecaptchaGrid } from "./d1-0-image-captcha-topology-reason";
import { recaptchaClickNavigationHandlers } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaLocator } from "./d0-0-fulfillment-captcha-contract-status";

export function sameClip(left: CustomImageGrid["clip"], right: CustomImageGrid["clip"]) {
  return ["x", "y", "width", "height"].every((key) => Math.abs(left[key as keyof typeof left] - right[key as keyof typeof right]) < 1);
}


export async function findRecaptchaGridOnce(scope: Frame): Promise<RecaptchaGrid | null> {
  const image = scope.locator("img.rc-image-tile-33, img.rc-image-tile-44");
  const verify = scope.locator("#recaptcha-verify-button");
  const tileSet = scope.locator(".rc-imageselect-tile");
  if (await image.count() !== 1 || await verify.count() !== 1) return null;
  const tiles: CaptchaLocator[] = [];
  for (let index = 0; index < await tileSet.count(); index += 1) {
    const tile = tileSet.nth(index);
    if (await tile.isVisible()) tiles.push(tile);
  }
  const size = tiles.length === 9 ? "3x3" as const : tiles.length === 16 ? "4x4" as const : null;
  if (!size) return null;
  const description = scope.locator(".rc-imageselect-desc-no-canonical strong, .rc-imageselect-desc strong");
  if (await description.count() !== 1) return null;
  const subject = (await description.textContent() ?? "").replace(/\s+/gu, " ").trim();
  if (!subject || subject.length > 128 || /[\r\n\u0000]/u.test(subject)) return null;
  return { image, tiles, verify, instruction: description, size, task: `Click on ${subject}` };
}


export function isOfficialRecaptchaAnchorFrame(frame: Frame) {
  return isOfficialRecaptchaFrame(frame, "/anchor");
}


export function isOfficialRecaptchaChallengeFrame(frame: Frame) {
  return isOfficialRecaptchaFrame(frame, "/bframe");
}


export function setRecaptchaClickProof(page: Page, responseHash: string) {
  const previous = recaptchaClickNavigationHandlers.get(page);
  if (previous) page.off("framenavigated", previous);
  const invalidate = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    recaptchaClickProofs.delete(page);
    recaptchaClickNavigationHandlers.delete(page);
    page.off("framenavigated", invalidate);
  };
  recaptchaClickProofs.set(page, Object.freeze({ pageUrl: page.url(), responseHash }));
  recaptchaClickNavigationHandlers.set(page, invalidate);
  page.on("framenavigated", invalidate);
  page.once("close", () => {
    recaptchaClickProofs.delete(page);
    recaptchaClickNavigationHandlers.delete(page);
  });
}
