import fs from "node:fs/promises"
import path from "node:path"

type SeedableWorkspace = {
  rootDir: string
}

export async function seedNeutralWebWorkspace(workspace: SeedableWorkspace) {
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({
      name: "codevalanche-neutral-web-test-fixture",
      private: true,
      version: "0.0.0",
      scripts: {
        build: "next build",
        typecheck: "tsc --noEmit -p tsconfig.json",
      },
      dependencies: {
        next: "16.0.10",
        react: "19.2.0",
        "react-dom": "19.2.0",
      },
      devDependencies: {
        typescript: "^5.9.3",
        "@types/node": "^24.0.0",
        "@types/react": "^19.0.0",
        "@types/react-dom": "^19.0.0",
      },
    }, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        target: "ES2017",
        lib: ["dom", "dom.iterable", "esnext"],
        strict: true,
        noEmit: true,
        module: "esnext",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        paths: { "@/*": ["./*"] },
      },
      include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
      exclude: ["node_modules"],
    }, null, 2)}\n`,
    "next-env.d.ts": '/// <reference types="next" />\n/// <reference types="next/image-types/global" />\n',
    "next.config.ts": "const nextConfig = { reactStrictMode: true }\nexport default nextConfig\n",
    "app/layout.tsx": [
      'import type { ReactNode } from "react"',
      'import "./globals.css"',
      "",
      "export default function RootLayout({ children }: { children: ReactNode }) {",
      '  return <html lang="en"><body>{children}</body></html>',
      "}",
      "",
    ].join("\n"),
    "app/globals.css": [
      ":root {",
      "  --fixture-accent: #2563eb;",
      "}",
      "* { box-sizing: border-box; }",
      "body { margin: 0; font-family: Arial, sans-serif; }",
      "button { color: white; background: var(--fixture-accent); }",
      "",
    ].join("\n"),
    "components/ui/Button.tsx": [
      'import type { ButtonHTMLAttributes, ReactNode } from "react"',
      "",
      "export function Button({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { children: ReactNode }) {",
      "  return <button {...props}>{children}</button>",
      "}",
      "",
    ].join("\n"),
    "components/ui/index.ts": 'export { Button } from "./Button"\n',
    "app/page.tsx": [
      'import { Button } from "@/components/ui"',
      "",
      "export default function HomePage() {",
      "  return <main><h1>Home</h1><Button type=\"button\">Open workspace</Button></main>",
      "}",
      "",
    ].join("\n"),
    "app/generated-flow/page.tsx": [
      'import { Button } from "@/components/ui"',
      "",
      "export default function GeneratedFlowPage() {",
      "  return (",
      "    <main>",
      "      <h1>Generated Flow</h1>",
      '      <p className="lede">A neutral page for explicit web-edit tests.</p>',
      "      <Button type=\"submit\">Continue</Button>",
      "    </main>",
      "  )",
      "}",
      "",
    ].join("\n"),
  }

  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(workspace.rootDir, ...relativePath.split("/"))
    await fs.mkdir(path.dirname(absolutePath), { recursive: true })
    await fs.writeFile(absolutePath, content, "utf8")
  }
}
