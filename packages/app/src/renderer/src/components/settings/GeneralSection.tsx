// Settings → General (docs/settings.md "Settings in v1"): code folder (with
// the same folder picker the wizard's code step uses), branch prefix,
// terminal font size, desktop notifications (S11), the confirmation questions
// hidden with "Don't ask again", and the automation state read-only with a link to
// the Automations page, where its switch lives (S13).

import { FolderOpen } from "lucide-react";
import type { JSX } from "react";
import { useState } from "react";
import type { SettingsSnapshot } from "../../../../preload/api";
import { openImportDialog } from "../../lib/import-dialog";
import { automationLine, findSetting } from "../../lib/settings-form";
import {
  clearSkippedConfirms,
  skippedConfirmCount,
} from "../../lib/skipped-confirms";
import type { SettingsModel } from "../../lib/use-settings";
import { Button } from "../ui/button";
import { DescribedSetting, SettingRow, SettingsCard } from "./SettingRow";

export function GeneralSection({
  model,
  snapshot,
  onOpenAutomations,
}: {
  model: Pick<SettingsModel, "update">;
  snapshot: SettingsSnapshot;
  onOpenAutomations(): void;
}): JSX.Element {
  const automation = findSetting(snapshot, "automation");
  return (
    <SettingsCard>
      <DescribedSetting
        model={model}
        snapshot={snapshot}
        settingKey="codeRoot"
        accessory={({ write, onProblem }) => (
          <Button
            variant="secondary"
            size="sm"
            className="ml-1"
            data-testid="settings-choose-code-root"
            onClick={async () => {
              const picked = await window.harbormaster.app.pickFolder();
              if (picked) onProblem(await write(picked));
            }}
          >
            <FolderOpen />
            Choose…
          </Button>
        )}
      />
      <DescribedSetting
        model={model}
        snapshot={snapshot}
        settingKey="branchPrefix"
      />
      <DescribedSetting
        model={model}
        snapshot={snapshot}
        settingKey="terminal.fontSize"
      />
      <DescribedSetting
        model={model}
        snapshot={snapshot}
        settingKey="terminal.screenReader"
      />
      <DescribedSetting
        model={model}
        snapshot={snapshot}
        settingKey="notifications.enabled"
      />
      <DescribedSetting
        model={model}
        snapshot={snapshot}
        settingKey="catchUp.enabled"
      />
      {snapshot.values["catchUp.enabled"] !== false && (
        <DescribedSetting
          model={model}
          snapshot={snapshot}
          settingKey="catchUp.afterMinutes"
        />
      )}
      <SettingRow
        testId="setting-row-import"
        title="Import existing work"
        help="Bring sessions from Claude Code, Codex, Pi, Cursor and herdr onto the board as tasks. Nothing is copied or changed."
      >
        <Button
          variant="secondary"
          size="sm"
          data-testid="settings-import"
          onClick={openImportDialog}
        >
          Import existing work…
        </Button>
      </SettingRow>
      <SkippedConfirmsRow />
      <SettingRow
        testId="setting-row-automation"
        title={automation?.title ?? "Automations"}
        help="Whether automations run. The switch is on the Automations page."
      >
        <span
          data-testid="settings-automation-state"
          className="text-[13px] text-muted-foreground"
        >
          {automationLine(snapshot.values.automation !== false)}
        </span>
        <Button
          variant="ghost"
          size="sm"
          data-testid="settings-manage-automations"
          onClick={onOpenAutomations}
        >
          Manage automations →
        </Button>
      </SettingRow>
    </SettingsCard>
  );
}

function SkippedConfirmsRow(): JSX.Element {
  const [count, setCount] = useState(() =>
    skippedConfirmCount(window.localStorage),
  );
  return (
    <SettingRow
      testId="setting-row-skipped-confirms"
      title="Confirmation questions"
      help={`Questions you ticked "Don't ask again" on are answered the way you answered them then. Hiding one never hides its version that would lose uncommitted changes, an unmerged branch or unsent review comments.`}
    >
      <span
        data-testid="settings-skipped-confirms-count"
        className="text-[13px] text-muted-foreground"
      >
        {count === 0
          ? "None hidden"
          : `${count} hidden question${count === 1 ? "" : "s"}`}
      </span>
      <Button
        variant="secondary"
        size="sm"
        disabled={count === 0}
        data-testid="settings-skipped-confirms-reset"
        onClick={() => {
          clearSkippedConfirms(window.localStorage);
          setCount(skippedConfirmCount(window.localStorage));
        }}
      >
        Ask again
      </Button>
    </SettingRow>
  );
}
