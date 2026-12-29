"use client"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { readPageActionReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import type { PublishedPage } from "./codevalancheStudioPublishedPages.ts"

type PageDeletionStep = "idle" | "confirm" | "deleting" | { failure: ReturnType<typeof pageFailureKey> }

/** Deletes a page that cannot be shown, so it has no toolbar to delete it from. */
export function PageDeletion({ workspaceId, page, onDeleted }: { workspaceId: string; page: PublishedPage; onDeleted: () => void }) {
  const [step, setStep] = useState<PageDeletionStep>("idle")
  async function remove() {
    if (step === "deleting") return
    setStep("deleting")
    try {
      const response = await postStudioPage({ action: "deletePage", expectedWorkspaceId: workspaceId, pageId: page.pageId })
      if (!readPageActionReceipt(await pageResult(response), workspaceId, page.pageId, response.status)) throw Error()
      onDeleted()
    } catch (cause) { setStep({ failure: pageFailureKey(cause, "studio.artifacts.error") }) }
  }
  return <>
    <Button variant="outline" size="sm" data-testid="page-unverified-delete" onClick={() => setStep("confirm")}>{t("studio.core.delete")}</Button>
    <ConfirmDialog open={step !== "idle"} onOpenChange={open => { if (!open && step !== "deleting") setStep("idle") }} title={t("studio.artifacts.deletePage")} objectName={page.title}
      confirmLabel={t("studio.core.delete")} isPending={step === "deleting"} error={typeof step === "object" ? t(step.failure) : null} onConfirm={() => void remove()} />
  </>
}
