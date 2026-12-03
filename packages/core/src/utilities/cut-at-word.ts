// Utility: one-line titles cut to a length (the composer's prompt-derived
// title, an agent's title; docs/task-titles.md). Pure, renderer-safe.

/** Shortest cut kept at a word boundary; a shorter one cuts mid-word instead. */
const MIN_WORD_CUT = 20;

/**
 * `text` when it fits in `max` characters; else its first `max` characters
 * cut back to the last word past `MIN_WORD_CUT`, trailing punctuation
 * dropped, and an ellipsis appended.
 */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const base = (
    lastSpace > MIN_WORD_CUT ? cut.slice(0, lastSpace) : cut
  ).replace(/[\s.,;:!?-]+$/, "");
  return `${base}\u2026`;
}
