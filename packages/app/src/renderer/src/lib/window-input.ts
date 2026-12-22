let lastInputAt = 0;

/** When the user last touched this window (ms); 0 before the first input. */
export function lastWindowInputAt(): number {
  return lastInputAt;
}

const INPUT_EVENTS = ["pointermove", "pointerdown", "wheel", "keydown"];

export function trackWindowInput(): () => void {
  const note = (): void => {
    lastInputAt = Date.now();
  };
  for (const type of INPUT_EVENTS) window.addEventListener(type, note, true);
  // Not capturing: that would also count every element the app itself focuses.
  window.addEventListener("focus", note);
  return () => {
    for (const type of INPUT_EVENTS) {
      window.removeEventListener(type, note, true);
    }
    window.removeEventListener("focus", note);
  };
}
