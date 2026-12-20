import { readFile } from "node:fs/promises"
import path from "node:path"
import { notFound } from "next/navigation"

export default async function CodevalancheUiGalleryPage() {
  if (process.env.NODE_ENV !== "development") notFound()
  const { CodevalancheUiGallery } = await import("../studio/vitrina/_components/CodevalancheUiGallery")
  const fixtures = path.join(process.cwd(), "app/studio/vitrina/_fixtures")
  const [video, before, after, installer] = await Promise.all([
    readFile(path.join(fixtures, "checkout.webm")),
    readFile(path.join(fixtures, "checkout-before.png")),
    readFile(path.join(fixtures, "checkout-after.png")),
    readFile(path.join(fixtures, "installer-ro-options.png")),
  ])
  return <CodevalancheUiGallery media={{
    video: `data:video/webm;base64,${video.toString("base64")}`,
    before: `data:image/png;base64,${before.toString("base64")}`,
    after: `data:image/png;base64,${after.toString("base64")}`,
  }} installerScreenshot={`data:image/png;base64,${installer.toString("base64")}`} />
}
