import React from "react"
import { createRoot } from "react-dom/client"
import { AssistantMessageBody, UserMessageAttachments, ProducedMessageAttachments } from "../../../app/studio/_components/CodevalancheStudioChatMessageBody"
import { CodevalancheStudioChatAttachmentPreviewDialog } from "../../../app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog"
import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "../../../lib/localization/codevalancheLocalizationRuntime"
import { setCodevalancheAppearancePreference } from "../../../lib/ui/codevalancheAppearanceRuntime"
const query = new URLSearchParams(location.search)
const locale = query.get("locale") || "en"
installCodevalancheLocalizationSource(async () => ({ ok: true, settings: { uiLocale: locale } } as never))

setCodevalancheAppearancePreference(query.get("theme") === "dark" ? "dark" : "light")
Reflect.set(window,"setFixtureTheme",setCodevalancheAppearancePreference)
const scenario = query.get("scenario") || "valid"
const samples:Record<string,string> = {
  sequence:"sequenceDiagram\nAlice->>Bob: Hello",
  state:"stateDiagram-v2\n[*] --> Ready\nReady --> Done",
  pie:'pie title Results\n"Pass" : 8\n"Review" : 2',
  class:"classDiagram\nAnimal <|-- Duck\nAnimal : +run()",
  er:"erDiagram\nUSER ||--o{ MESSAGE : sends",
  gantt:"gantt\ntitle Work\ndateFormat YYYY-MM-DD\nsection Plan\nReview :a1, 2026-10-26, 1d",
}
const code = samples[scenario] ?? (scenario === "invalid" ? "flowchart TD\nA[broken" : scenario === "large" ? "flowchart TD\n" + "A-->B\n".repeat(5000) : scenario === "semicolon-resource" ? 'sequenceDiagram\nparticipant A;properties A: {"icon":"/diagram-beacon.svg"};A->>A: Hi' : scenario === "sequence-resource" ? 'sequenceDiagram\nparticipant A\nproperties A: {"icon":"/diagram-beacon.svg"}\nA->>A: Hi' : scenario === "resource" ? 'flowchart TD\nA@{ img: "/diagram-beacon.svg", label: "Image", h: 60 }' : scenario === "dense" ? "flowchart TD\n" + Array.from({length: 110},(_,i)=>`A${i}-->A${i+1}`).join("\n") : scenario === "sized" ? "flowchart TD\n" + Array.from({length: 70},(_,i)=>`A${i}-->A${i+1}`).join("\n") : scenario === "unsafe" ? 'flowchart TD\nA["<img src=x onerror=alert(1)>"] --> B\nclick B "javascript:alert(1)"' : "flowchart LR\nA[Plan] --> B[Build] --> C[Review]")
function App() {
  const [selected, setSelected] = React.useState<null | {fileName:string;mimeType:string;kind:"document";sizeBytes:number;previewUrl:string}>(null)
  if (["pdf","svg","pdf-invalid","pdf-limit","pdf-jpx","pdf-5mp"].includes(scenario)) {
    const attachment = {fileName: scenario === "svg" ? "preview.svg" : "preview.pdf", mimeType: scenario === "svg" ? "image/svg+xml" : "application/pdf", kind: "document" as const, sizeBytes: 256, previewUrl: scenario === "svg" ? "/sample.svg" : scenario === "pdf-5mp" ? "/green-5mp.pdf" : scenario === "pdf-jpx" ? "/green-jpx.pdf" : scenario === "pdf-invalid" ? "/invalid.pdf" : scenario === "pdf-limit" ? "/large.pdf" : "/sample.pdf"}
    return <main style={{padding:24}}>
      <UserMessageAttachments attachments={[attachment]} onPreviewAttachment={() => setSelected(attachment)} />
      <ProducedMessageAttachments attachments={[attachment]} onPreviewAttachment={() => setSelected(attachment)} />
      {selected ? <CodevalancheStudioChatAttachmentPreviewDialog attachment={selected} zoom={1} zoomPercent={100} onClose={() => setSelected(null)} onAdjustZoom={() => {}} /> : null}
    </main>
  }
  return <main style={{maxWidth: 760, margin: "24px auto"}} className="cv-agent-response">
    {Array.from({length: scenario === "twenty" ? 20 : 1}, (_, i) => <section key={i} style={{marginBottom: 32}}>
      <AssistantMessageBody messageId={`diagram-${i}`} workspaceId="fixture" conversationId="fixture" body={"```mermaid\n"+(scenario === "twenty" ? `flowchart LR\nA[Step ${i+1}] --> B[Review]` : code)+(scenario === "streaming" ? "" : "\n```" )} isStreaming={scenario === "streaming"} statusPresentation={{ status: "done" } as never} />
    </section>)}
  </main>
}
void refreshCodevalancheLocalization().then(() => createRoot(document.getElementById("root")!).render(<App />))
