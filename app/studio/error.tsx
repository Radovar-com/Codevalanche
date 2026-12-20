"use client";

import { Button } from "@/components/ui/button"
import { useEffect, useMemo, useRef, useState } from "react";

import { redactCodevalancheDiagnosticText } from "@/lib/desktop/diagnostics/index.ts";
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts";
import { formatCodevalancheVisibleFailureSentence } from "@/lib/agent/codevalancheUserFacingFailure";
import { recordCodevalancheError } from "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts";

type StudioErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

function buildStudioErrorDiagnostics(error: StudioErrorProps["error"]): string {
  const { message, stack } = error;
  const lines = [
    "Codevalanche Studio render failure",
    `name: ${error.name || "Error"}`,
  ];

  if (message) {
    lines.push(`message: ${message}`);
  }

  if (error.digest) {
    lines.push(`digest: ${error.digest}`);
  }

  if (stack) {
    lines.push("stack:");
    lines.push(stack);
  }

  // A stack in a packaged Electron app is full of absolute paths, and this
  // button sits beside a Diagnose link that promises redaction. Same pipeline,
  // same promise.
  return redactCodevalancheDiagnosticText(lines.join("\n")).text;
}

export const CODEVALANCHE_STUDIO_PENDING_SETTINGS_SECTION_KEY = "codevalanche-studio-pending-settings-section"
export const CODEVALANCHE_STUDIO_PENDING_FEEDBACK_DIAGNOSTICS_KEY = "codevalanche-studio-pending-feedback-diagnostics"

export default function StudioError({ error, reset }: StudioErrorProps) {
  const { t: studioT } = useCodevalancheStudioLocalization();
  const [copied, setCopied] = useState(false);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const diagnostics = useMemo(() => buildStudioErrorDiagnostics(error), [error]);

  useEffect(() => {
    setCopied(false);
    titleRef.current?.focus();
    // Opt-in error report (no-op unless "Help improve the app" is on): that a screen crashed, nothing of the error itself.
    recordCodevalancheError({ code: "SCREEN_CRASHED", step: "load_screen" });
  }, [error]);

  // Hands the diagnostics to the feedback screen. The shell is not mounted
  // while this boundary is showing, so the request is parked for the shell to
  // pick up on its next mount, and the page is re-rendered to get there.
  function sendFeedback() {
    try {
      window.sessionStorage.setItem(CODEVALANCHE_STUDIO_PENDING_SETTINGS_SECTION_KEY, "feedback")
      window.sessionStorage.setItem(CODEVALANCHE_STUDIO_PENDING_FEEDBACK_DIAGNOSTICS_KEY, diagnostics)
    } catch {
      // Without storage the user still lands on the studio and can open feedback by hand.
    }
    reset()
  }

  async function copyDiagnostics() {
    try {
      await navigator.clipboard?.writeText(diagnostics);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--cv-bg)] px-6 py-8 text-[var(--cv-fg)]">
      <section
        role="alert"
        aria-labelledby="codevalanche-studio-recovery-title"
        aria-describedby="codevalanche-studio-recovery-description"
        className="w-full max-w-xl rounded-lg border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-6 shadow-sm"
      >
        <p className="text-xs font-semibold uppercase text-[var(--cv-fg-muted)]">
          {studioT("studio.recovery.studio.eyebrow")}
        </p>
        <h1
          ref={titleRef}
          id="codevalanche-studio-recovery-title"
          tabIndex={-1}
          className="mt-3 text-2xl font-semibold text-[var(--cv-fg)] outline-none"
        >
          {formatCodevalancheVisibleFailureSentence(studioT("studio.recovery.studio.title"), studioT("studio.recovery.studio.title"))}
        </h1>
        <p id="codevalanche-studio-recovery-description" className="mt-3 text-sm text-[var(--cv-fg-secondary)]">
          {formatCodevalancheVisibleFailureSentence(studioT("studio.recovery.studio.description"), studioT("studio.recovery.studio.description"))}
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Button variant="native" size="unstyled"
            type="button"
            onClick={reset}
            className="rounded-md bg-[var(--cv-fg)] px-4 py-2 text-sm font-medium text-[var(--cv-surface)] transition hover:opacity-90"
          >
            {studioT("studio.core.tryAgain")}
          </Button>
          <Button variant="native" size="unstyled"
            type="button"
            onClick={copyDiagnostics}
            className="rounded-md border border-[var(--cv-border-subtle)] px-4 py-2 text-sm font-medium text-[var(--cv-fg)] transition ui-hover-surface"
          >
            {copied ? studioT("studio.recovery.copied") : studioT("studio.recovery.copyDiagnostics")}
          </Button>
          <Button variant="native" size="unstyled"
            type="button"
            onClick={sendFeedback}
            className="rounded-md border border-[var(--cv-border-subtle)] px-4 py-2 text-sm font-medium text-[var(--cv-fg)] transition ui-hover-surface"
          >
            {studioT("studio.recovery.sendFeedback")}
          </Button>
        </div>
        <span role="status" aria-live="polite" className="sr-only">
          {copied ? studioT("studio.recovery.copied") : ""}
        </span>
      </section>
    </main>
  );
}
