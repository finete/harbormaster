# Catch me up: what was this task about?

Status: implemented. Decided 2026-12-22 on `main` at v0.13.0 (`caa79e9`).
Amend this file when a decision changes.

## Problem

With many tasks running, returning to one after a long break means re-reading
its terminal to remember what it is about. The sidebar's unread dot says *that*
a turn ended, the header's audit line says what an automation last did, and
neither restores the context you lost.

Goal: opening a task you have not looked at for a while tells you, without
reading the terminal, what it is about, what is next, and whether it is waiting
for you.

![The catch-up card over a task's terminal](images/catch-up-card.png)

- **Needs you**: the agent is stopped on a question or a permission prompt.
- **About** and **Next**: the agent's own words.
- **PR**: where the pull request stands now.
- Lines with nothing to say are left out; with no lines there is no card.

![The two settings under General](images/catch-up-settings.png)

## What was checked

Measured on 2026-12-22 over 101 Claude Code sessions in Harbormaster worktrees
on one Mac.

| Fact | Evidence |
|---|---|
| Claude Code writes recaps into its transcript: `{"type":"system","subtype":"away_summary","content":"…","timestamp":"…"}` | 265 recaps; 89 of 101 sessions have at least one |
| They are written about 3 minutes after the last message | p10 / p50 / p90 = 3.0 / 3.0 / 3.1 minutes |
| They say what the task is about and what is next | `splitRecap` tells the two apart in 246 of 265 (93%) |
| They cover long breaks | After a break of 2 hours or more, 80% had a recap newer than the user's last message |
| Many end with `(turn off recaps in /config)` | Stripped. The user can turn recaps off |
| No recap was found for Codex and Pi | 18 Codex and 4 Pi session files searched. Cursor was not checked: this Mac has no Cursor chats |
| The user's last message is a poor reminder | Half are under 20 characters ("review again") |
| So is the task's first prompt | Often a link or one word |
| How often a card would show | About 9 per active day at 30 minutes away, 4 at 2 hours, 3 at 4 hours (from gaps between messages, so an upper bound) |

## Decisions

| # | Decision |
|---|---|
| D1 | **Restore context; do not report changes.** The card says where things stand now. Core stores one time per task, when it was last looked at, and nothing about how the task looked then. Commits and changed files were dropped: they say how much happened, not what it was about. |
| D2 | **"Looked at" means looking.** The task is on screen, the window has focus, and there was input in the window in the last 2 minutes. After 10 s the time is stored, then every 60 s, on leaving, and at once when the card is closed. Without the input rule, a window left in front overnight would never earn a card, a timer firing after sleep would count as a look, and so would a task that came on screen by itself while nobody was there. The 60 s beat matters because the app can be killed with no exit hook. |
| D3 | **Read before writing.** On arrival the renderer asks for the catch-up first; only then does the 10 s timer start. Input after 2 quiet minutes counts as arriving again. |
| D4 | **Time away is the only trigger**, even when nothing happened: the context is lost either way. Settings → General: `catchUp.enabled` (default on) and `catchUp.afterMinutes` (default 120, 5 minutes to 7 days). Turning it off or on in the running app forgets every stored time, so it never claims "away 3 weeks" for weeks it was not watching. A task never looked at gets no card. |
| D5 | **The recap is adopted, never requested**, like session titles (`docs/task-titles.md` T3): no model call from core, no prompt text. `HarnessAdapter.readSessionRecap`, capability `sessionRecap: "generated" \| "none"`. Without a recap, About is the agent's last `report_status` note, if it left one. The newer of the two wins when the recap is out of date. |
| D6 | **It is read when the card opens**, not at turn end: it is written about 3 minutes later. The card names its source and time, and says "before the latest turn" when the agent did more afterwards. |
| D7 | **"Needs you" uses the Inbox's rule and words** (`presenceItem` in `lib/inbox-items.ts`), for an open question or a blocked report only. A finished turn is not a question. Claude Code reports that it asks, not what, so its line reads "Waiting for your answer". |
| D8 | **An overlay over the middle of the panes; the keyboard stays with the terminal.** Changing the terminal's height would make a fullscreen agent redraw twice. When the card opens and no text field has focus, the terminal gets it: a task opened from the sidebar otherwise leaves focus on its row, where typing goes nowhere. Esc and Enter only close the card: passed on, Esc would interrupt the agent and Enter could accept a prompt the card covers. Any other key, or a paste, closes it and still reaches the terminal, except while the agent is asking: then the first key only closes the card, because prompts take single-key answers ("1", "y"). |
| D9 | **It never interrupts typing.** If you were typing before it was ready, only the header's **Catch up** button appears. The same button brings a closed card back until you leave the task. A card left open survives 10 minutes elsewhere (the Settings page, another task); after that its text is old and it goes. |
| D10 | **Checks are part of the task's PR record** (`TaskPullRequest.checks`), from the status the refresh already fetches. The card mentions them only once they passed or failed, on a PR that is still open. |

## Layering

- **Engine** `engines/catch-up.ts`: the time rule, splitting a recap, recap or
  report. Pure.
- **Access** `access/json-catch-up-access.ts`: `<stateDir>/catch-up/<taskId>.json`.
  Not a field on `Task`: a write every minute would take `tasks.lock`, change
  `updatedAt` and push the board.
- **Access** `access/session-title-access.ts`: Claude Code's title scanner also
  keeps the last recap, so a transcript is scanned once for both and each read
  costs only its new lines.
- **Manager** `manager/catch-up-runtime.ts`, behind `getCatchUp` and
  `markTaskViewed`.
- **App**: `lib/task-view-tracker.ts` and `lib/window-input.ts` (D2, D3), `lib/use-catch-up.ts`,
  `lib/catch-up-lines.ts` (wording, keys), `components/CatchUpCard.tsx`.

## Known limits

- A question asked before an app restart is not on the card: its presence
  record goes away with the session.
- Time spent only inside a Review or preview tab counts as time away: the page
  is a separate frame, so its input is not seen.
- A Done task showing the Resume screen has no card.
- Codex, Pi and Cursor tasks without a report show only "Needs you" and the PR.

## Not in scope

- A tool agents call to write a recap, for the agents that have none. Consider
  it only if the missing lines are felt in daily use.
- Any model call from core (rejected in `docs/task-titles.md`, "Not done").
- The same view for the whole board at the top of the Inbox. It needs its own
  design, after a few days of using the card.

## Naming

Say **catch-up** for the feature and **recap** for the agent's text. Avoid
"brief": prompts and `docs/task-messaging.md` use it for a task's instructions.
