/**
 * JZ's per-meaning art direction, keyed by `meaningGloss` of the English translation (first sense, lowercase, no register notes).
 * The scene designer must follow a hint; add one whenever a reviewed picture misses.
 */
export const IMAGE_HINTS: Record<string, string> = {
  please: "Keep it plain: no pop-culture reference.",
  "how are you?": "Keep it plain: no pop-culture reference.",
  work: "A worker on a construction site (hard hat, tools), not an office.",
};
