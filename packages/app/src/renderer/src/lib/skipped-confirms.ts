// "Don't ask again" on a confirm question: the answer given then (always a
// confirm, plus the question's own checkbox) is remembered per question key,
// and the question is answered that way from then on without showing.
// Settings → General shows how many are remembered and forgets them all.

/** localStorage key of the remembered answers, keyed by question key. */
export const SKIPPED_CONFIRMS_KEY = "harbormaster.confirm.skipped";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface SkippedAnswer {
  /** The question's own checkbox as it was ticked (false when it has none). */
  checked: boolean;
}

function readAll(storage: StorageLike): Record<string, SkippedAnswer> {
  try {
    const raw = storage.getItem(SKIPPED_CONFIRMS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const answers: Record<string, SkippedAnswer> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value === "object" && "checked" in value) {
        answers[key] = { checked: value.checked === true };
      }
    }
    return answers;
  } catch {
    return {};
  }
}

/** The remembered answer to the question `key`, if the user said not to ask again. */
export function skippedAnswer(
  storage: StorageLike,
  key: string,
): SkippedAnswer | undefined {
  return readAll(storage)[key];
}

export function rememberSkippedAnswer(
  storage: StorageLike,
  key: string,
  answer: SkippedAnswer,
): void {
  try {
    storage.setItem(
      SKIPPED_CONFIRMS_KEY,
      JSON.stringify({ ...readAll(storage), [key]: answer }),
    );
  } catch {
    // Storage blocked: the question just keeps asking.
  }
}

export function skippedConfirmCount(storage: StorageLike): number {
  return Object.keys(readAll(storage)).length;
}

export function clearSkippedConfirms(storage: StorageLike): void {
  try {
    storage.removeItem(SKIPPED_CONFIRMS_KEY);
  } catch {
    // Storage blocked: nothing was remembered either.
  }
}
