"use client"

import { useState } from "react"

import { SegmentedControl } from "@/components/ui/segmented-control"
import type { WebRemoteTranslator } from "@/web-remote/localization"
import { WebRemoteAuthFields } from "@/web-remote/ui/WebRemoteAuthView"

export function CodevalancheVitrinaWebRemoteAuthExample({ t }: { t: WebRemoteTranslator }) {
  const [mode, setMode] = useState<"sign-in" | "mfa">("sign-in")

  return <div className="grid w-full max-w-sm gap-3" data-vitrina-example="WebRemoteAuthFields">
    <SegmentedControl
      ariaLabel={t("webRemote.title")}
      role="radiogroup"
      className="justify-self-start"
      value={mode}
      onValueChange={setMode}
      options={[
        { value: "sign-in", label: t("webRemote.signIn") },
        { value: "mfa", label: t("webRemote.mfa") },
      ]}
    />
    <div className="space-y-2 text-start">
      <WebRemoteAuthFields mfa={mode === "mfa"} t={t} />
    </div>
  </div>
}
