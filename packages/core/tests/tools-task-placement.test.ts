import { describe, expect, it } from "vitest";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import {
  describePlacement,
  formatPlacement,
  placementDetails,
} from "../src/tools/task-placement.js";

const REVIEW: TaskTypeDefinition = {
  id: "review",
  label: "Review",
  folder: "pr-checkout",
  needs: "pull-request",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "reviewing", label: "Reviewing", phase: "in-progress" },
    {
      id: "waiting-on-author",
      label: "Waiting on author",
      phase: "waiting",
      behavior: "author-response",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

describe("describePlacement / formatPlacement", () => {
  it("labels the stage from the type and adds the phase", () => {
    const placement = describePlacement(
      { type: "review", phase: "waiting", stage: "waiting-on-author" },
      [REVIEW],
    );
    expect(placement).toMatchObject({
      type: "review",
      typeLabel: "Review",
      stage: "Waiting on author",
      stageId: "waiting-on-author",
      phase: "waiting",
    });
    expect(formatPlacement(placement)).toBe(
      "Review · Waiting on author (Waiting)",
    );
  });

  it("leaves the phase out when the stage is named like it", () => {
    expect(
      formatPlacement(
        describePlacement(
          { type: "review", phase: "backlog", stage: "backlog" },
          [REVIEW],
        ),
      ),
    ).toBe("Review · Backlog");
  });

  it("completed endings are in the details but not the text; dropped ones are in both", () => {
    const completed = describePlacement(
      { type: "review", phase: "done", stage: "done", outcome: "completed" },
      [REVIEW],
    );
    expect(placementDetails(completed).ending).toBe("completed");
    expect(formatPlacement(completed)).toBe("Review · Done");
    const dropped = describePlacement(
      { type: "review", phase: "done", stage: "done", outcome: "dropped" },
      [REVIEW],
    );
    expect(placementDetails(dropped).ending).toBe("dropped");
    expect(formatPlacement(dropped)).toBe("Review · Done (dropped)");
  });

  it("a Done task without a stored ending reads as completed (migration default)", () => {
    expect(
      describePlacement({ type: "review", phase: "done", stage: "done" }, [
        REVIEW,
      ]).ending,
    ).toBe("completed");
  });

  it("keeps stored ids when the type no longer loads, with the stage id as label", () => {
    const placement = describePlacement(
      { type: "triage", phase: "waiting", stage: "qa" },
      [REVIEW],
    );
    expect(placement).toMatchObject({
      type: "triage",
      typeLabel: "triage",
      stage: "qa",
      phase: "waiting",
    });
    expect(formatPlacement(placement)).toBe("triage · qa (Waiting)");
  });

  it("an unmigrated task reads as a Development task in its phase", () => {
    expect(formatPlacement(describePlacement({ phase: "in-progress" }))).toBe(
      "Development · In progress",
    );
  });

  it("names the deploy environment", () => {
    expect(
      formatPlacement(
        describePlacement({
          type: "development",
          phase: "waiting",
          stage: "deploying",
          environment: { id: "staging", label: "staging" },
        }),
      ),
    ).toBe("Development · deploying: staging (Waiting)");
  });
});
