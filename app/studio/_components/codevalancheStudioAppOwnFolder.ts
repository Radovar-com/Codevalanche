/**
 * A folder the app made for itself, where tasks outside any project work. Its
 * name is an internal id and its branch is nobody's choice, so neither is shown.
 */
export function isCodevalancheAppOwnFolder(path: string): boolean {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? ""
  return /^cws_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(name)
}
