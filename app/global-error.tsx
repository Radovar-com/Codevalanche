"use client";

import { useEffect, useRef } from "react";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";

import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts";
import { formatCodevalancheVisibleFailureSentence } from "@/lib/agent/codevalancheUserFacingFailure";

type GlobalErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const { translator, resolution } = useCodevalancheLocalization();
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  // Preserve the bounded diagnostic identity as data, outside visible advice.
  const marker = typeof error.digest === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(error.digest)
    ? error.digest
    : "render_failed";

  useEffect(() => {
    titleRef.current?.focus();
  }, [error]);

  return (
    <html lang={translator.locale} dir={resolution.direction}>
      <body>
        <main className="flex min-h-screen items-center justify-center bg-[var(--cv-bg)] px-6 py-8 text-[var(--cv-fg)]">
          <Card asChild padding="lg"><section
            data-diagnostic-marker={marker}
            role="alert"
            aria-labelledby="codevalanche-global-recovery-title"
            aria-describedby="codevalanche-global-recovery-description"
            className="w-full max-w-xl"
          >
            <p className="text-xs font-semibold uppercase text-[var(--cv-fg-muted)]">
              {translator.t("studio.recovery.global.eyebrow")}
            </p>
            <h1
              ref={titleRef}
              id="codevalanche-global-recovery-title"
              tabIndex={-1}
              className="mt-3 text-2xl font-semibold text-[var(--cv-fg)] outline-none"
            >
              {formatCodevalancheVisibleFailureSentence(translator.t("studio.recovery.global.title"), translator.t("studio.recovery.global.title"))}
            </h1>
            <p id="codevalanche-global-recovery-description" className="mt-3 text-sm text-[var(--cv-fg-secondary)]">
              {formatCodevalancheVisibleFailureSentence(translator.t("studio.recovery.global.description"), translator.t("studio.recovery.global.description"))}
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Button
                type="button"
                onClick={reset}
              >
                {translator.t("common.tryAgain")}
              </Button>
              {/* A whole-app failure still has one working destination: the
                  studio, where Settings has Export logs. */}
              <Button variant="outline" asChild><a
                href="/studio"
              >
                {translator.t("studio.recovery.diagnose")}
              </a></Button>
            </div>
          </section></Card>
        </main>
      </body>
    </html>
  );
}
