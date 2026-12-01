// Engine: the pre-rename default `rules.yaml` (v0.2.3 .. v0.9.0), kept so the
// one-time folder migration can tell an untouched shipped file from an edited
// one (docs/automations.md A10), plus the SHA-256 of every `rules.yaml` any
// released version wrote (the full list, and the `movers` variants a
// pre-rules config produced). Never used to write new files.

import { createHash } from "node:crypto";

/** One default rule block of the pre-rename `rules.yaml` and the retired mover it replaced. */
interface LegacyDefaultRuleBlock {
  mover: "github-review" | "deployment-pipeline";
  yaml: string;
}

const LEGACY_HEADER = `# Harbormaster rules: event → condition → action.
# Docs: docs/release-plan.md "Rules engine". Schema: packages/core/schemas/rules.schema.json
# Language reference (for you and your agents): AGENTS.md in this folder.
#
# This global list applies to every repository; a file at
# repos/<repository id>.yaml (e.g. repos/github.com/acme/api.yaml) replaces
# it for that repository. Rules run in order; per refresh tick a task makes
# at most one move (the first matching rule wins), every matching inbox /
# createTask / message action runs.
#
# Every rule needs a \`label\`: its name on the Rules page and the short tag
# the task's audit line and History show for its actions.
#
# CEL variables: event, task, facts (facts.github, facts["version-endpoint"],
# facts.harbormaster), repo. JS escape hatch: if: js:./checks.mjs#fn
`;

const LEGACY_BLOCKS: readonly LegacyDefaultRuleBlock[] = [
  {
    mover: "deployment-pipeline",
    yaml: `  # A merged PR enters the first deployment stage (or the stage-less
  # "Production deploy" wait when the repository has no pipeline).
  - id: pr-merged-enter-deploy
    label: PR merged
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      task.pr != null && task.pr.role == "author" &&
      "state" in facts.github && facts.github.state == "merged" &&
      (task.state == "working" || (task.state == "awaiting" && task.awaiting.kind == "review"))
    do:
      - action: move
        with: { to: awaiting, kind: deploy }
`,
  },
  {
    mover: "github-review",
    yaml: `  # Changes requested (or human feedback) on the current head, or the PR
  # went back to draft: the work returns to Working.
  - id: review-changes-requested
    label: Needs changes
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      task.state == "awaiting" && task.awaiting.kind == "review" &&
      task.pr != null && task.pr.role == "author" &&
      "state" in facts.github && facts.github.state != "merged" &&
      (facts.github.state == "draft" ||
       (facts.github.reviewDecision == "changes_requested" && facts.github.changesRequestedOnHead != false) ||
       facts.github.humanFeedbackOnHead == true)
    do:
      - action: move
        with: { to: working }
`,
  },
  {
    mover: "github-review",
    yaml: `  # A requested or submitted review moves Working tasks into Awaiting review
  # (unless that review asked for changes on the current head).
  - id: review-requested-enter-review
    label: Review requested
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      task.state == "working" && task.pr != null && task.pr.role == "author" &&
      "state" in facts.github &&
      facts.github.state != "merged" && facts.github.state != "draft" &&
      !(facts.github.reviewDecision == "changes_requested" && facts.github.changesRequestedOnHead != false) &&
      facts.github.humanFeedbackOnHead != true &&
      (facts.github.reviewRequested == true || facts.github.reviewSubmitted == true)
    do:
      - action: move
        with: { to: awaiting, kind: review }
`,
  },
  {
    mover: "deployment-pipeline",
    yaml: `  # A stage-less production wait in a repository that has since gained a
  # pipeline adopts its first stage.
  - id: deploy-adopt-first-stage
    label: Pipeline added
    on: [harbormaster.task.*]
    if: >-
      task.state == "awaiting" && task.awaiting.kind == "deploy" &&
      task.awaiting.stageId == "__production" &&
      repo != null && size(repo.deployment.stages) > 0
    do:
      - action: move
        with: { to: awaiting, kind: deploy }
`,
  },
  {
    mover: "deployment-pipeline",
    yaml: `  # The version endpoint shows the merge commit deployed: enter the next
  # stage (scanning past consecutive hooked stages that already have it).
  - id: deploy-advance-stage
    label: Stage deployed
    on: [version-endpoint.deployment.*]
    if: >-
      task.state == "awaiting" && task.awaiting.kind == "deploy" &&
      facts["version-endpoint"].?stageId.orValue("") == task.awaiting.stageId &&
      facts["version-endpoint"].?next.orValue(null) != null
    do:
      - action: move
        with:
          to: awaiting
          kind: deploy
          input: { stage: '\${facts["version-endpoint"].next}' }
`,
  },
  {
    mover: "deployment-pipeline",
    yaml: `  # Deployed past the last stage: land the task. Never force-deletes: a
  # dirty worktree or a live pane keeps it in Awaiting with a
  # "deployed and ready to land" warning until you mark it Done.
  - id: deploy-land
    label: Fully deployed
    on: [version-endpoint.deployment.*]
    if: >-
      task.state == "awaiting" && task.awaiting.kind == "deploy" &&
      facts["version-endpoint"].?stageId.orValue("") == task.awaiting.stageId &&
      facts["version-endpoint"].?land.orValue(false) == true
    do:
      - action: move
        with: { to: done }
`,
  },
  {
    mover: "github-review",
    yaml: `  # Reviewer tasks (someone else's PR): the author pushed or replied.
  - id: reviewer-author-activity
    label: Author activity
    on: github.pr.lastAuthorActivityAtChanged
    if: task.pr != null && task.pr.role == "reviewer" && task.state == "awaiting"
    do: [{ action: move, with: { to: working } }]
`,
  },
  {
    mover: "github-review",
    yaml: `  # Reviewer tasks: the PR closed (or merged), the review is over.
  - id: reviewer-pr-closed
    label: PR closed
    on: github.pr.closedChanged
    if: task.pr != null && task.pr.role == "reviewer" && event.data.to == true
    do: [{ action: move, with: { to: done } }]
`,
  },
  {
    mover: "github-review",
    yaml: `  # Someone asked you for a review (needs config sources.github.settings
  # .watchReviewRequests: true): an inbox item that can open a reviewer task.
  - id: review-requested-inbox
    label: Review request
    on: github.reviewRequest.appeared
    do:
      - action: inbox
        with:
          title: 'Review requested: \${event.data.title}'
          body: '\${event.data.repository}#\${event.data.number} by \${event.data.author}'
          buttons:
            - label: Create review task
              action: createTask
              with:
                title: 'Review: \${event.data.title}'
                pr: '\${event.data.url}'
                role: reviewer
                start: true
            - { label: Dismiss, action: dismiss }
`,
  },
];

/**
 * The pre-rename default `rules.yaml`. `legacyMovers` (a pre-rules config's `movers`
 * list) keeps only the rules that replace the listed movers, so a config
 * that disabled automatic moves (`movers: []`) gets an empty list.
 */
export function legacyDefaultRulesYaml(
  legacyMovers?: readonly string[],
): string {
  const blocks = legacyMovers
    ? LEGACY_BLOCKS.filter((block) => legacyMovers.includes(block.mover))
    : LEGACY_BLOCKS;
  if (blocks.length === 0) {
    return `${LEGACY_HEADER}#\n# Migrated from config.json "movers": [] (automatic moves were off).\nrules: []\n`;
  }
  return `${LEGACY_HEADER}\nrules:\n${blocks.map((block) => block.yaml).join("\n")}`;
}

/** The default `rules.yaml` as the last release before the rename wrote it. */
export const LEGACY_DEFAULT_RULES_YAML = legacyDefaultRulesYaml();

/** Which retired movers a released default file kept (a pre-rules config could turn movers off). */
type MoverVariant = "all" | "none" | "review" | "deploy";

/** SHA-256 of every `rules.yaml` a release wrote by default, with its movers variant. */
const RELEASED_DEFAULT_RULES_SHA256: ReadonlyArray<
  readonly [string, MoverVariant]
> = [
  ["0689281bab9963a30cf6164e9300ca1b8ba29038fa944e336df50c13287b4dac", "all"], // ca578c1
  ["921b7ffbf78f657d207cd3e447dff973abdfe971fa21a56910accdcf4ad08612", "none"], // ca578c1
  [
    "bef9cc0fe9575c1d46e60fba598afb3f0132183a0114fd5e9f411af7e56d7eaf",
    "review",
  ], // ca578c1
  [
    "950029c511f2d77a740832a7be23028b40c8e824c772c96b0c47136602733a63",
    "deploy",
  ], // ca578c1
  ["99595efac3cbb9cb383d7ce26927d316886627bbc31d77efe9d540137e6a935b", "all"], // a3253f4
  [
    "a8cc72b83d783d777bb19758704cd72d432d20534883e123e137603082bdce06",
    "review",
  ], // a3253f4
  ["0bc8e10fc4e3e4a698d8004149f9a9fc9013fcc3dd815107c3f4224bc31db94c", "all"], // 0b8dd93
  ["54d0e215a7abf658ee5c55df2c7efeb77d1e5d9566af093e596329682dc8585e", "none"], // 0b8dd93
  [
    "ebe779d09b60cac73748ccd3e17c106d30ae857952a07ac57c1a236116d4f7e0",
    "review",
  ], // 0b8dd93
  [
    "bf34c001e83483f49a71e6e9d54f576367330c5afdff597995f39e9290518417",
    "deploy",
  ], // 0b8dd93
  ["982347b3b2b5cf383d793e9d70c0f81c02226c303b8a08e8021d9308eec1e336", "all"], // 4ea36ab
  ["8106a4a36934dc4f4e9dbd9b3d4aff3d017c86bc2d162ff40e1c180385d5c5cc", "none"], // 4ea36ab
  [
    "45d9dd7714a66b29991a0cf9f6522881857c0edaa61cc351ffb32ce0260450e5",
    "review",
  ], // 4ea36ab
  [
    "47fe6226560aa08da2ec6cdcdd0ef054724b41a19a359b2b0f005be44c3738cf",
    "deploy",
  ], // 4ea36ab
  ["b38d8f039cd02843a278dd8f567c5f22c482cddb9ddf154d791716f05ebf2486", "all"], // 1be578e
  ["eb8d49d5b57cdc859635762196ade38d16565a722289e4e5b26b5bc1e295d1a1", "none"], // 1be578e
  [
    "73875e4fd58851add4c184bd73ed09cfe7c6031d81b0dd966938b21b62170a9a",
    "review",
  ], // 1be578e
  [
    "aaaac9f1390e9baa21005f921d3e0736ecd26e70c25c07a1f324f6a23020cae0",
    "deploy",
  ], // 1be578e
  ["9e75f88c66cf079fcb019e4eeb283a5d6d6515a163fbd168b1a78d48b1e6cf14", "all"], // b764f16
  [
    "f66249fa8926e5d9a1f9f158fac711d3d0bb4870830bcd8067ea3fb919d07d74",
    "review",
  ], // b764f16
  [
    "a75d3e852c313a7ecd2e5fe85918c58df237421da0c327f8e5eb657d06654282",
    "deploy",
  ], // b764f16
];

/**
 * The retired movers a shipped default `rules.yaml` kept, or `undefined`
 * when `text` is not byte-equal to any default any release wrote.
 */
export function shippedDefaultMovers(
  text: string,
): Array<"github-review" | "deployment-pipeline"> | undefined {
  const hash = createHash("sha256").update(text).digest("hex");
  const variant = RELEASED_DEFAULT_RULES_SHA256.find(
    ([candidate]) => candidate === hash,
  )?.[1];
  switch (variant) {
    case "all":
      return ["github-review", "deployment-pipeline"];
    case "review":
      return ["github-review"];
    case "deploy":
      return ["deployment-pipeline"];
    case "none":
      return [];
    default:
      return undefined;
  }
}

/** The default rule blocks (id, mover, YAML text) of the last pre-rename release. */
export function legacyDefaultRuleBlocks(): ReadonlyArray<{
  mover: "github-review" | "deployment-pipeline";
  yaml: string;
}> {
  return LEGACY_BLOCKS;
}
