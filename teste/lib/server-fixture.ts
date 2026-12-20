import fs from "node:fs/promises"
import path from "node:path"
import { isTestProfileName } from "./playlist.mjs"
import { assertPlainPath } from "./report-files.mjs"

const codes = new Set(["T006", "T007", "T031", "T033", "T040"])
const VITE_VERSION = "8.3.6"

/** Only reads trusted repository inputs. Preparing data never launches the dev script. */
export async function loadServerFixture(code: string) {
  if (!codes.has(code)) throw Error("Proba nu are un proiect Vite declarat.")
  const marker = `PLAYLIST_SERVER_${code}`
  const directory = new URL("../date/vite-server/", import.meta.url)
  const manifest = await fs.readFile(new URL("package.json", directory), "utf8")
  const html = (await fs.readFile(new URL("index.html", directory), "utf8")).replace("__MARKER__", marker)
  return { marker, files: [{ path: "package.json", content: manifest }, { path: "index.html", content: html }] }
}

async function inspectPlainTree(target: string): Promise<number> {
  const stat = await fs.lstat(target)
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) throw Error("Dependențele de probă trebuie să fie fișiere fizice, fără legături.")
  if (stat.isFile()) return 1
  if (!stat.isDirectory()) throw Error("Tip de fișier neașteptat în cache-ul probei.")
  let count = 0
  for (const entry of await fs.readdir(target)) count += await inspectPlainTree(path.join(target, entry))
  return count
}

/** Copy only the preinstalled physical test cache. No install, links, shell or server launch. */
export async function copyViteFixtureDependencies(profileRoot: string, workspaceRoot: string) {
  const root = path.resolve(profileRoot)
  if (!isTestProfileName(path.basename(root))) throw Error("Cache-ul Vite trebuie să aparțină profilului separat de test.")
  const projects = path.join(root, "live", "projects")
  const workspace = path.resolve(workspaceRoot)
  const relative = path.relative(projects, workspace)
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw Error("Dependențele pot fi copiate numai într-un proiect al probei.")
  const source = await assertPlainPath(path.join(root, "fixture-cache", "vite", "node_modules"))
  const destination = await assertPlainPath(path.join(workspace, "node_modules"))
  const fileCount = await inspectPlainTree(source)
  const manifest = JSON.parse(await fs.readFile(path.join(source, "vite", "package.json"), "utf8"))
  if (manifest.name !== "vite" || manifest.version !== VITE_VERSION
    || !(await fs.stat(path.join(source, "vite", "bin", "vite.js"))).isFile()) throw Error("Cache-ul Vite nu corespunde versiunii înghețate.")
  try { await fs.lstat(destination); throw Error("Proiectul probei are deja dependențe; pregătirea refuză suprascrierea.") }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause }
  await fs.mkdir(workspace, { recursive: true })
  await assertPlainPath(destination)
  await fs.cp(source, destination, { recursive: true, errorOnExist: true, force: false })
  if (await inspectPlainTree(destination) !== fileCount) throw Error("Copierea dependențelor Vite nu este completă.")
  return { version: VITE_VERSION, fileCount }
}
