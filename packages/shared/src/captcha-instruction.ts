const NON_TARGET_WORDS = new Set([
  "a", "all", "an", "and", "are", "box", "boxes", "cell", "cells", "choose", "click", "contain", "containing",
  "contains", "depict", "depicting", "each", "every", "feature", "featuring", "image", "images", "is", "mark",
  "item", "items", "matching", "object", "objects", "of", "or", "photo", "photos", "picture", "pictures", "please", "select", "show", "showing", "shows", "square",
  "squares", "tap", "that", "the", "there", "tile", "tiles", "where", "which", "with",
]);

/** Accepts only instructions that name a concrete visual target. */
export function hasCompleteCaptchaInstructionTarget(instruction: string) {
  const words = instruction.normalize("NFKC").toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.some((word) => !NON_TARGET_WORDS.has(word));
}
