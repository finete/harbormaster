/** What a returning user needs to pick a task up again (docs/catch-me-up.md). */
export interface CatchUp {
  /** When the task was last looked at (ISO). */
  since: string;
  about?: CatchUpAbout;
}

export interface CatchUpAbout {
  /** `recap`: the agent's own session recap; `report`: its last `report_status` note. */
  source: "recap" | "report";
  text: string;
  /** The recap's next step, when it could be told apart from the rest. */
  next?: string;
  at: string;
  /** The agent did more after this was written. */
  stale: boolean;
}
