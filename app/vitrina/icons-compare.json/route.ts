import { readFile } from "node:fs/promises"
import path from "node:path"

export const dynamic = "force-dynamic"

export async function GET() {
  if (process.env.NODE_ENV !== "development") return new Response(null, { status: 404 })
  try {
    const filePath = path.join(process.cwd(), "app/studio/vitrina/_fixtures/icon-comparison-catalog.json")
    const contents = await readFile(filePath, "utf8")
    return new Response(contents, {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}
