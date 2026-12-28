import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Files keeps byte values beside B and the file count beside its label in English and Arabic", async t => {
  const script = await bundleGitPanel(`
    import { useState } from "react"
    import { createRoot } from "react-dom/client"
    import { CodeWorkspace } from "@/app/studio/_components/CodevalancheStudioCodeWorkspace"
    import { TooltipProvider } from "@/components/ui/tooltip"
    import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
    const tree = [["README.md", 21], ["report.csv", 35], ["cover.bin", 0]]
      .map(([name,size]) => ({ name, path:name, kind:"file", size }))
    const nothing = () => {}
    function Files() {
      const [search, setSearch] = useState("")
      return <TooltipProvider><CodeWorkspace workspaceId="demo" tree={tree} treeTruncated={false} selectedPath={null} codeContent="" conflict={null} onResolveConflict={nothing}
        draftRestored={false} draftPersistenceFailed={false} onDismissDraftNotice={nothing} selectedFileUnsupported={null} isDirty={false} isSaving={false} isCreatingFile={false}
        fileSearch={search} onChangeFileSearch={setSearch} fileOperationTargetPath="" deleteConfirmation="" isRunningFileOperation={false} newFilePath="" newFileTemplate="component" newFileTitle=""
        onSelectPath={nothing} onChangeContent={nothing} onSave={nothing} onCreateFile={async () => false} onChangeFileOperationTargetPath={nothing} onChangeDeleteConfirmation={nothing}
        onRunFileOperation={async () => false} onDeleteSelectedFile={async () => false} onChangeNewFilePath={nothing} onChangeNewFileTemplate={nothing} onChangeNewFileTitle={nothing}/></TooltipProvider>
    }
    window.showFiles = async (uiLocale, mirror) => {
      installCodevalancheLocalizationSource(async () => ({ settings:{ uiLocale, timeFormat:"system" }, writable:false }))
      await refreshCodevalancheLocalization({invalidate:true})
      const container = document.getElementById("root")
      container.style.height = "100vh"
      if (mirror) container.dir = "rtl"
      createRoot(container).render(<Files/>)
    }
  `)
  const browser = await launchGitPanelBrowser(t)
  const css = await onboardingBrowserCss()
  const reversed: string[] = []
  for (const mode of ["en-ltr", "en-rtl", "ar-rtl"]) {
    const { page, errors } = await mountGitPanel(browser, script, () => ({ status:404, body:{ok:false} }))
    await page.setViewportSize({ width:688, height:360 })
    await page.addStyleTag({ content:css })
    const language = mode === "ar-rtl" ? "ar" : "en"
    await page.evaluate(({ language, mirror }) => (window as typeof window & {
      showFiles(locale:string, mirror:boolean): Promise<void>
    }).showFiles(language, mirror), { language, mirror:mode === "en-rtl" })
    const tree = page.locator('[data-codevalanche-pane-scroll="file-tree"]')
    await tree.getByText("README.md", {exact:true}).waitFor()
    assert.equal(await page.locator("html").getAttribute("lang"), language)
    assert.equal(await tree.evaluate(el => getComputedStyle(el).direction), mode.slice(-3))
    const search = page.locator("aside input").first()
    assert.match(await search.getAttribute("placeholder") ?? "", language === "ar" ? /ملفات/ : /Filter files/)
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    // DOM text order is unchanged by bidi. Compare glyph boxes in the rendered panel.
    const metrics = await page.evaluate(() => {
      function measure(element: Element) {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        const range = document.createRange()
        let text = ""
        const xs: number[] = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const value = node.textContent ?? ""
          text += value
          for (let i = 0; i < value.length; i++) {
            range.setStart(node,i)
            range.setEnd(node,i+1)
            xs.push(range.getBoundingClientRect().left)
          }
        }
        const amount = /\p{Nd}+\s*B/u.exec(text)
        if (!amount) throw Error("missing byte quantity in " + text)
        const unit = text.lastIndexOf("B")
        return { text, amount:xs[amount.index]!, unit:xs[unit]!, count:xs[text.search(/\p{Nd}/u)]!, label:xs[text.indexOf("files")] }
      }
      const rows = [...document.querySelectorAll('[data-codevalanche-pane-scroll="file-tree"] button')]
      return [measure(document.querySelector("aside p")!), ...rows.map(row => measure(row.lastElementChild!))]
    })
    t.diagnostic(JSON.stringify({mode, metrics}))
    assert.equal(metrics.length, 4)
    if (language === "en") {
      assert.deepEqual(metrics.map(m => m.text), ["3 files - 56 B", "21 B", "35 B", "0 B"])
      if (!(metrics[0]!.count < metrics[0]!.label!)) reversed.push(mode + " file count")
    } else assert.match(metrics[0]!.text, /ملفات/)
    for (const m of metrics) if (!(m.amount < m.unit)) reversed.push(mode + " " + m.text)
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/file-units-" + mode + "-1.png"})
    await search.fill("report")
    await tree.getByText("README.md", {exact:true}).waitFor({state:"detached"})
    assert.equal(await tree.getByRole("button").count(), 1)
    assert.equal(await tree.getByText("report.csv", {exact:true}).count(), 1)
    assert.equal(await page.locator("aside p").first().textContent(), metrics[0]!.text)
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/file-units-" + mode + "-2.png"})
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.deepEqual(reversed, [], "numbers must stay with their own label or byte unit")
})
