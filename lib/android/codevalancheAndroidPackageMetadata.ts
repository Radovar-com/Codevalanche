import { AndroidDeviceError } from "./codevalancheAndroidContracts.ts"

const escapeXml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[character]!,
  )

export function androidLocalPackageXml(input: {
  repository: string
  body: string
  id: string
  name: string
  licence: string
  licenceId: string
}): string {
  const details = input.body.match(/<type-details\b[^>]*(?:\/>|>[\s\S]*?<\/type-details>)/)?.[0]
  const revision = input.body.match(/<revision\b[^>]*>[\s\S]*?<\/revision>/)?.[0]
  if (!details || !revision || !/<major>\d+<\/major>/.test(revision)) throw new AndroidDeviceError("catalogue")
  const namespaces = new Map<string, string>()
  const root = input.repository.match(/<(?!\?)[\w:-]+\b[^>]*>/)?.[0] ?? ""
  for (const match of root.matchAll(/xmlns:([\w.-]+)="([^"]+)"/g)) {
    if (
      !match[2].startsWith("http://schemas.android.com/") &&
      match[2] !== "http://www.w3.org/2001/XMLSchema-instance"
    ) {
      throw new AndroidDeviceError("catalogue")
    }
    namespaces.set(match[1], match[2])
  }
  let prefix = "localrepo"
  while (namespaces.has(prefix)) prefix += "_"
  namespaces.set(prefix, "http://schemas.android.com/repository/android/common/02")
  const declarations = [...namespaces].map(([name, uri]) => `xmlns:${name}="${escapeXml(uri)}"`).join(" ")
  const dependencies = input.body.match(/<dependencies\b[^>]*>[\s\S]*?<\/dependencies>/)?.[0] ?? ""
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<${prefix}:repository ${declarations}>
<license id="${escapeXml(input.licenceId)}" type="text">${escapeXml(input.licence)}</license>
<localPackage path="${escapeXml(input.id)}" obsolete="false">
${details}${revision}<display-name>${escapeXml(input.name)}</display-name>
<uses-license ref="${escapeXml(input.licenceId)}"/>${dependencies}
</localPackage></${prefix}:repository>
`
}
