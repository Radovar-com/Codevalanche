import { readFile } from "node:fs/promises"
import path from "node:path"
import { notFound } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"

export const dynamic = "force-dynamic"

export default async function DesignTokensPage() {
  if (process.env.NODE_ENV !== "development") notFound()
  const css = await readFile(path.join(process.cwd(), "app/design-tokens.css"), "utf8")
  const tokens = [...css.slice(0, css.indexOf("@theme")).matchAll(/(--cv-[\w-]+):\s*([^;]+);/g)]
  return (
    <main className="min-h-screen bg-[var(--cv-bg)] p-8 text-[var(--cv-fg)]">
      <h1 className="text-2xl font-semibold">Design tokens</h1>
      <p className="my-4 text-[var(--cv-fg-secondary)]">Shared presentation values and common components</p>
      <section aria-label="Common components" className="mb-8 flex flex-wrap items-center gap-4">
        <Button>Continue</Button><Button variant="secondary">Cancel</Button><Button disabled>Unavailable</Button>
        <Input aria-label="Search" placeholder="Search" className="w-48" />
        <Switch aria-label="Enabled switch" defaultChecked /><Switch aria-label="Disabled switch" disabled />
        <Skeleton className="w-24" />
      </section>
      <table className="w-full text-start text-sm">
        <caption className="mb-4 text-start">CSS authority — inherited by light and dark themes</caption>
        <thead><tr><th className="text-start">Role</th><th className="text-start">Value</th><th className="text-start">Sample</th></tr></thead>
        <tbody>{tokens.map(([, name, value]) => (
          <tr key={name} className="border-b border-[var(--cv-border-subtle)]">
            <td className="py-2 font-mono">{name}</td><td className="py-2 font-mono">{value}</td>
            <td>{name.startsWith("--cv-color-") ? <span aria-label={name} className={`cv-token-swatch cv-token-swatch-${name.slice("--cv-color-".length)}`} /> : null}</td>
          </tr>
        ))}</tbody>
      </table>
    </main>
  )
}
