"use client"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { getCodevalancheLocaleDefinition } from "@/lib/localization/codevalancheLocaleCatalog"
import { vitrinaLifecycleCopy } from "@/lib/localization/codevalancheVitrinaLifecycleCopy"

export function CodevalancheVitrinaInstallerInventory({ screenshot }: { screenshot?: string }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaLifecycleCopy(translator.locale)
  const screenshotLabel = `${copy.installer} · ${getCodevalancheLocaleDefinition("ro").endonym}`

  return <section id="windows-installation" aria-labelledby="vitrina-installer-title" className="grid min-w-0 gap-4">
    <h2 id="vitrina-installer-title" className="text-platform-title font-semibold">{copy.installer}</h2>
    <Card className="grid gap-3 p-4">
      <p className="text-platform-body text-[var(--cv-fg-muted)]">{copy.nativeEvidence}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" asChild><a href="/vitrina?source=installer-template.nsi#coverage">{copy.installer}</a></Button>
        <Button variant="outline" size="sm" asChild><a href="/vitrina?source=update_handoff#coverage">{copy.updates}</a></Button>
        <Button variant="outline" size="sm" asChild><a href="/vitrina?source=shell-assets#coverage">{t("studio.onboarding.welcome.rail")}</a></Button>
      </div>
      {screenshot && <figure className="grid justify-items-start gap-2">
        {/* Native screenshot from the NSIS rehearsal in Windows Sandbox. */}
        <img src={screenshot} alt={screenshotLabel} width={2004} height={1543} loading="lazy"
          className="h-auto max-w-full rounded-[var(--ui-radius-lg)] border border-[var(--cv-border-subtle)]" />
        <figcaption className="text-platform-caption text-[var(--cv-fg-muted)]">{screenshotLabel} · Windows Sandbox</figcaption>
      </figure>}
    </Card>
  </section>
}
