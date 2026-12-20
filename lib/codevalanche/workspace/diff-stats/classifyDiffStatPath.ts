import { isCodevalancheWorkspaceGeneratedDirectoryName } from "../workspaceGeneratedArtifactPolicy.ts"
import type { CodevalancheDiffStatCategory } from "./diffStatTypes.ts"

const LOCKFILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "cargo.lock", "poetry.lock", "uv.lock", "composer.lock", "gemfile.lock", "go.sum",
])
const MOCK_DIRECTORIES = new Set(["mocks", "__mocks__", "fixtures", "__fixtures__"])
const EVAL_DIRECTORIES = new Set(["eval", "evals", "evaluations"])
const TEST_DIRECTORIES = new Set(["test", "tests", "__tests__", "e2e", "cypress", "playwright"])
const CONFIG_DIRECTORIES = new Set([".github", ".vscode", ".idea"])
const CONFIG_BASENAMES = new Set([
  ".gitignore", ".gitattributes", ".editorconfig", ".npmrc", "dockerfile", "makefile", "cmakelists.txt",
])
const CONFIG_EXTENSIONS = new Set([
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".xml", ".properties", ".config",
])
const DOC_EXTENSIONS = new Set([".md", ".mdx", ".rst", ".adoc"])
const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".go", ".rs", ".java",
  ".kt", ".kts", ".swift", ".m", ".mm", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".fs", ".fsx",
  ".vb", ".php", ".rb", ".r", ".jl", ".scala", ".sc", ".dart", ".ex", ".exs", ".erl", ".hrl",
  ".clj", ".cljs", ".vue", ".svelte", ".astro", ".html", ".css", ".scss", ".sass", ".less", ".sql",
  ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".lua", ".pl", ".pm", ".graphql",
  ".gql", ".proto", ".tf", ".hcl",
])

/** Git paths use `/`; a literal backslash or whitespace remains part of a name. */
export function classifyCodevalancheDiffStatPath(path: string): CodevalancheDiffStatCategory {
  const segments = path.toLowerCase().split("/")
  const basename = segments[segments.length - 1]
  const directories = segments.slice(0, -1)
  const extensionIndex = basename.lastIndexOf(".")
  const extension = extensionIndex < 0 ? "" : basename.slice(extensionIndex)

  for (let index = 0; index < directories.length; index += 1) {
    const segment = directories[index]
    // The shared policy only distinguishes root from nested directories.
    const parentRelativePath = index === 0 ? "" : segments[0]
    if (isCodevalancheWorkspaceGeneratedDirectoryName(segment, parentRelativePath)
      || segment === "generated" || segment === "__generated__") return "generated"
  }
  if (basename.includes(".generated.") || basename.endsWith(".map")
    || basename.endsWith(".min.js") || basename.endsWith(".min.css") || LOCKFILES.has(basename)) return "generated"
  if (directories.some((segment) => MOCK_DIRECTORIES.has(segment))
    || basename.includes(".mock.") || basename.includes(".fixture.")) return "mocks"
  if (directories.some((segment) => EVAL_DIRECTORIES.has(segment)) || basename.includes(".eval.")) return "evals"
  if (directories.some((segment) => TEST_DIRECTORIES.has(segment)) || basename.startsWith("test_")
    || basename.includes(".test.") || basename.includes(".spec.")
    || basename.endsWith("_test.go") || basename.endsWith("_test.py")) return "tests"
  if (directories.some((segment) => segment === "doc" || segment === "docs")
    || /^(readme|changelog|contributing|license)(?:\..*)?$/u.test(basename) || DOC_EXTENSIONS.has(extension)) return "docs"
  if (directories.some((segment) => CONFIG_DIRECTORIES.has(segment)) || CONFIG_BASENAMES.has(basename)
    || basename.startsWith(".env") || basename.startsWith("tsconfig") || basename.startsWith("jsconfig")
    || basename.includes(".config.") || CONFIG_EXTENSIONS.has(extension)) return "config"
  return CODE_EXTENSIONS.has(extension) ? "code" : "other"
}
