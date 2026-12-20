"use client"

import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  buildCodevalancheDesktopPluginTransportDraft,
  type CodevalancheDesktopPluginMcpTransport,
} from "@/lib/desktop/codevalancheDesktopPluginContracts.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { InlineError } from "@/components/ui/screen-states"

/**
 * Settings ▸ Plugins ▸ Add: the dialog that takes an MCP server's name and its
 * address (or command), apart from the section only to keep that file under its
 * size ceiling.
 */
export function AddMcpDialog(input: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (definition: { name: string; description: string; transport: CodevalancheDesktopPluginMcpTransport }) => Promise<boolean>
  /** Why the last add was refused, shown here because the section's alert is behind this modal. */
  error?: string | null
}) {
  const [name, setName] = useState("")
  const [url, setUrl] = useState("")
  const [command, setCommand] = useState("")
  const [args, setArgs] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const transport = buildCodevalancheDesktopPluginTransportDraft({ url, command, args })
  const canSubmit = name.trim().length > 0 && transport !== null
  const submit = async () => {
    if (!transport) return
    setSubmitting(true)
    try {
      const ok = await input.onSubmit({ name: name.trim(), description: "", transport })
      if (ok) {
        setName("")
        setUrl("")
        setCommand("")
        setArgs("")
      }
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent closeLabel={settingsT("common.close")} className="sm:max-w-[var(--cv-size-dialog-standard)]">
        <DialogHeader>
          <DialogTitle>{settingsT("settings.plugins.addDialog.title")}</DialogTitle>
          <DialogDescription>{settingsT("settings.plugins.addDialog.hint")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block space-y-1 text-sm">
            <span className="text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.addDialog.name")}</span>
            <Input value={name} onChange={(event) => setName(event.target.value)} data-testid="codevalanche-plugins-add-name" />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.addDialog.url")}</span>
            <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" data-testid="codevalanche-plugins-add-url" />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.addDialog.command")}</span>
            <Input value={command} onChange={(event) => setCommand(event.target.value)} data-testid="codevalanche-plugins-add-command" />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.addDialog.args")}</span>
            <Input value={args} onChange={(event) => setArgs(event.target.value)} data-testid="codevalanche-plugins-add-args" />
          </label>
        </div>
        {input.error ? <InlineError testId="codevalanche-plugins-add-error">{input.error}</InlineError> : null}
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={() => input.onOpenChange(false)}>{settingsT("common.cancel")}</Button>
          <Button type="button" size="sm" disabled={!canSubmit || submitting} onClick={() => void submit()} data-testid="codevalanche-plugins-add-submit">
            {settingsT("settings.plugins.addDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
