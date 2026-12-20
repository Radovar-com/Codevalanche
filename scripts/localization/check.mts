import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { gzipSync } from "node:zlib"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CODEVALANCHE_UI_LOCALE_TAGS as tags } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { TERMINAL_ENTRY, inspectResources, inspectUsage, inspectRustCopy, compareExceptions, type Finding } from "./audit.mts"
import { scanUiCopy } from "./ui-copy.mts"
import type { CodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleContract.ts"

const stems: Record<string,string> = {"pt-BR":"ptBR","zh-Hans":"zhHans","zh-Hant":"zhHant"}
export function listAuditFiles(root: string) {
  return execFileSync("git",["ls-files","-z","--cached","--others","--exclude-standard"],{cwd:root,encoding:"utf8",maxBuffer:256*1024*1024}).split("\0").filter(file=>file && fs.existsSync(path.join(root,file)))
}

// The required gate only needs visible copy. Share its exact file selection
// with the full report without computing compression, duplicates or Rust data.
export function collectUiFindings(root: string, files = listAuditFiles(root), sources: Record<string, string> = {}): Finding[] {
  return files.filter(file => {
    if (file.includes("/__tests__/") || !/\.[cm]?[jt]sx?$/.test(file)) return false
    return /^(?:desktop\/studio-static\/)?(?:app\/(?!api\/)|components\/)/.test(file)
      || /^lib\/.*\.[jt]sx$/.test(file)
  }).flatMap(file => {
    const text = sources[file] ?? fs.readFileSync(path.join(root, file), "utf8")
    const calls: Finding[] = []
    const rendered = new Set<string>()
    const direct = scanUiCopy(file, text, (key, line, reason) => {
      calls.push({ kind: "ui-call", id: `ui-call:${file}:${line}:${key}`, key, file, line, message: `${file}:${line} · ${key} · ${reason}` })
    }, rendered).map(copy => {
      // Templates are normalized by Astra 25; find their first literal segment.
      const fragment=copy.split("{…}")[0]!.trim()
      const index=fragment?text.indexOf(fragment):-1
      return {id:`ui:${file}:${copy}`,kind:"ui",key:copy,rendered:rendered.has(copy),file,line:index<0?1:text.slice(0,index).split("\n").length,message:`${file}: text direct ${JSON.stringify(copy)} într-un posibil loc de afișare; folosește o cheie tradusă dacă ajunge la om.`}
    })
    return [...calls, ...direct]
  })
}

export async function collectAudit(root: string) {
  const { CODEVALANCHE_LOCALE_KEY_DEFINITIONS: definitions } = await import(pathToFileURL(path.join(root,"lib/localization/codevalancheLocaleKeys.ts")).href) as typeof import("../../lib/localization/codevalancheLocaleKeys.ts")
  const files = listAuditFiles(root)
  const sources = Object.fromEntries(files.filter(file=>/^(?:app|components|lib|desktop)\//.test(file)&&/\.[cm]?[jt]sx?$/.test(file)&&!file.includes("/__tests__/")&&!/^lib\/localization\/(?:bundles\/|.*(?:Keys|Metadata)\.ts)/.test(file)).map(file=>[file,fs.readFileSync(path.join(root,file),"utf8")]))
  const localeSources = Object.fromEntries(files.filter(file=>file.startsWith("lib/localization/")&&file.endsWith(".ts")).map(file=>[file,fs.readFileSync(path.join(root,file),"utf8")]))
  function location(key: string, locale?: string) {
    const candidates = Object.entries(localeSources).filter(([file])=>locale?file.startsWith(`lib/localization/bundles/${stems[locale]??locale}`):!file.includes("/bundles/"))
    for (const [file,text] of candidates) { const index=text.indexOf(JSON.stringify(key)); if(index>=0)return {file,line:text.slice(0,index).split("\n").length} }
    return {file:"lib/localization/codevalancheLocaleKeys.ts",line:1}
  }
  const bundles: CodevalancheLocaleBundle[] = []
  const sizes: Record<string,{sourceBytes:number;jsonBytes:number;gzipJsonBytes:number}> = {}
  for (const tag of tags) {
    const stem=stems[tag]??tag
    const module=await import(pathToFileURL(path.join(root,`lib/localization/bundles/${stem}.ts`)).href)
    const bundle=Object.values(module).find((value): value is CodevalancheLocaleBundle=>!!value&&typeof value==="object"&&"locale" in value&&value.locale===tag)!
    bundles.push(bundle)
    const json=JSON.stringify(bundle.messages)
    sizes[tag]={sourceBytes:["","Settings","Studio"].reduce((sum,suffix)=>sum+fs.statSync(path.join(root,`lib/localization/bundles/${stem}${suffix}.ts`)).size,0),jsonBytes:Buffer.byteLength(json),gzipJsonBytes:gzipSync(json,{level:9}).length}
  }
  const terminalKeys = sources[TERMINAL_ENTRY]
    ? Object.keys(JSON.parse(fs.readFileSync(path.join(root, "lib/desktop/terminal/messages.json"), "utf8")).en)
    : undefined
  const findings: Finding[] = [...inspectResources(definitions,bundles),...inspectUsage(definitions,sources,terminalKeys)].map(f=>({...f,...(f.file?{}:location(f.key,f.locale))}))
  const ui = collectUiFindings(root, files, sources)
  findings.push(...ui, ...inspectRustCopy(root))
  const en=bundles.find(b=>b.locale==="en")!
  const groups=new Map<string,string[]>()
  for (const [key,value] of Object.entries(en.messages)) {const serialized=JSON.stringify(value);groups.set(serialized,[...(groups.get(serialized)??[]),key])}
  const duplicates=[...groups].filter(([,keys])=>keys.length>1).map(([text,keys])=>({text:JSON.parse(text),keys,locations:keys.map(key=>({key,...location(key,"en")}))}))
  const identical=bundles.filter(b=>b.locale!=="en").flatMap(b=>Object.entries(b.messages).filter(([key,value])=>JSON.stringify(value)===JSON.stringify(en.messages[key])).map(([key,text])=>({locale:b.locale,key,text,...location(key,b.locale)})))
  const plurals = definitions.filter(d => d.plural)
  const rawPluralGaps = bundles.flatMap(b => {
    const categories = new Intl.PluralRules(b.locale).resolvedOptions().pluralCategories
    return plurals.flatMap(d => {
      const value = b.messages[d.key]
      const absent = categories.filter(category => typeof value !== "object" || !Object.hasOwn(value, category))
      return absent.length ? [{ locale: b.locale, key: d.key, absent, ...location(d.key, b.locale) }] : []
    })
  })
  return {definitions:definitions.length,locales:tags.length,sourceFiles:Object.keys(sources).length,findings,duplicates,identical,rawPluralGaps,sizes}
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const root=path.resolve(import.meta.dirname,"../..")
  const started=performance.now()
  const audit=await collectAudit(root)
  const write=process.argv.indexOf("--write")
  if(write>=0) {
    const target=process.argv[write+1]
    if(!target)throw new Error("--write cere un fișier de raport")
    fs.writeFileSync(target,JSON.stringify(audit,null,2)+"\n")
  } else {
    const exceptions: Record<string,string>=JSON.parse(fs.readFileSync(path.join(root,"scripts/localization/exceptions.json"),"utf8"))
    const context=JSON.parse(fs.readFileSync(path.join(root,"audit/ASTRA-112-context.json"),"utf8"))
    const rustWarnings=audit.findings.filter(f=>f.kind==="rust-ui")
    // Keep every finding in --write. In the console avoid asking for translations
    // of reviewed names and internal galleries already classified by the UI gate.
    const { citesteLista, motivDinTipar } = await import("../i18n/fara-text-netradus.mjs")
    const { permise } = citesteLista()
    const reviewedUi = (id: string) => motivDinTipar(id)?.nume === "doar-dezvoltare"
      || (Object.hasOwn(permise, id) && Boolean(permise[id]?.trim()))
    const warnings=compareExceptions(audit.findings.filter(f=>f.kind!=="rust-ui"),exceptions,context.exceptionCeiling,reviewedUi)
    for(const warning of warnings) {
      const finding=audit.findings.find(f=>warning.startsWith(f.id+":"))
      console.warn(`AVERTISMENT ${finding?.message??warning}`)
    }
    for(const finding of rustWarnings) console.warn(`AVERTISMENT ${finding.message}`)
    console.log(`Localizare: ${audit.definitions} chei, ${audit.locales} limbi, ${warnings.length+rustWarnings.length} avertismente noi/de curățat, ${Object.keys(exceptions).length} excepții vechi, ${((performance.now()-started)/1000).toFixed(2)} s; doar Maintainer decide blocarea.`)
  }
}
