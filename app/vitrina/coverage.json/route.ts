import path from "node:path"
import { readCodevalancheBackgroundProcess } from "../../../lib/desktop/platform/codevalancheBackgroundProcess.ts"

export const dynamic = "force-dynamic"

export async function GET() {
  if (process.env.NODE_ENV !== "development") return new Response(null, { status: 404 })
  try {
    const stdout = await readCodevalancheBackgroundProcess(process.execPath, [
      path.join(process.cwd(), "scripts/generate-vitrina-coverage.mjs"),
    ], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 20_000 }, false)
    return new Response(stdout, {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}
