// Decides between the first-run wizard and the normal UI
// (docs/release-plan.md "Onboarding (five screens)"). On first run the
// wizard is the whole window and the app is not mounted yet (nothing
// restores or spawns behind it); Settings → "Run setup again" shows it
// over the running app instead, so open panes stay alive. "Start" enters
// the app with the New task composer open on the picked repository; "Write
// your first rule with your agent" opens it prefilled for the rules folder.

import type { JSX } from "react";
import { useEffect, useState } from "react";
import { App, type ComposerRequest } from "../App";
import { hasPendingImported } from "../lib/import-dialog";
import { Onboarding, type OnboardingResult } from "./Onboarding";

type Phase = "checking" | "wizard" | "app";

export function OnboardingGate(): JSX.Element {
  const [phase, setPhase] = useState<Phase>("checking");
  const [overlay, setOverlay] = useState(false);
  const [composerRequest, setComposerRequest] = useState<
    ComposerRequest | undefined
  >(undefined);

  useEffect(() => {
    let cancelled = false;
    window.harbormaster.onboarding
      .shouldShow()
      .then((show) => {
        if (!cancelled) setPhase(show ? "wizard" : "app");
      })
      .catch(() => {
        // Never lock the user out of the app over a failed check.
        if (!cancelled) setPhase("app");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const finish = (result: OnboardingResult): void => {
    // Work just came in: the app opens on the board showing it, not on an
    // empty New task composer.
    if (!hasPendingImported()) {
      setComposerRequest((previous) => ({
        id: (previous?.id ?? 0) + 1,
        ...result,
      }));
    }
    setOverlay(false);
    setPhase("app");
  };

  if (phase === "checking") {
    return <div className="h-screen w-screen bg-background" />;
  }
  return (
    <>
      {phase === "app" && (
        <App
          composerRequest={composerRequest}
          onRunSetup={() => setOverlay(true)}
        />
      )}
      {(phase === "wizard" || overlay) && (
        <Onboarding
          closable={phase === "app"}
          onFinish={finish}
          onClose={() => setOverlay(false)}
        />
      )}
    </>
  );
}
