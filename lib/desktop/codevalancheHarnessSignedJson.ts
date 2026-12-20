// Signed JSON must retain one meaning before either language consumes it.
// Unknown future package metadata is still allowed; only integer DTO fields
// require an integer token (Serde u64 does not accept 2.0 or 2e0).
export const harnessTextWellFormed = (text:string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
export const trimHarnessText = (text:string) => text.replace(/^[\s\u0085]+|[\s\u0085]+$/gu, "")
export function trimHarnessSignatureText(text:string):string {
 if(/[\u0085\ufeff]/u.test(text)) throw Error("harness_manifest_signature_invalid")
 return trimHarnessText(text)
}

export function parseHarnessSignedJson(text:string, profile:"manifest"|"descriptor" = "manifest", knownNpmPackages:ReadonlySet<string> = new Set()):unknown {
 if(!harnessTextWellFormed(text)) throw Error("signed_json_unicode")
 let index=0
 const whitespace=()=>{while(/[\x20\t\r\n]/u.test(text[index]??"x")) index++}
 const invalid=():never=>{throw Error("signed_json_invalid")}
 const string=():string=>{
  const start=index++
  while(index<text.length) {
   const char=text[index++]
   if(char==="\\") {index++;continue}
   if(char==='"') {
    const value=JSON.parse(text.slice(start,index)) as string
    if(!harnessTextWellFormed(value)) return invalid()
    return value
   }
  }
  return invalid()
 }
 const tokens:{parts:string[];literal:string}[]=[]
 const exact=(parts:string[],expected:string[])=>parts.length===expected.length&&parts.every((part,index)=>part===expected[index])
 const integerPath=(parts:string[],document:unknown):boolean=>{
  if(profile==="descriptor") return exact(parts,["packRevision"])
   || (parts.length===2&&parts[0]==="protocolVersions"&&/^\d+$/u.test(parts[1]))
   || (parts.length===3&&parts[0]==="payload"&&/^\d+$/u.test(parts[1])&&parts[2]==="sizeBytes")
  if(exact(parts,["revision"])||exact(parts,["codexPack","archive","sizeBytes"])) return true
  if(parts.length!==5||parts[0]!=="npmPins"||parts[1]!=="packages"||!/^\d+$/u.test(parts[2])||parts[3]!=="nativePackage"||parts[4]!=="executableSize") return false
  const packages=(document as {npmPins?:{packages?:{packageName?:unknown}[]}}|null)?.npmPins?.packages
  const name=Array.isArray(packages)?packages[Number(parts[2])]?.packageName:undefined
  return typeof name==="string"&&knownNpmPackages.has(name)
 }
 const value=(parts:string[],depth:number):unknown=>{
  whitespace()
  if(text[index]==='"') return string()
  if(text[index]==="{"||text[index]==="[") {
   // Serde's existing recursion budget starts at 128 and refuses the 128th
   // opened container. Scalar children of the 127th container remain valid.
   if(depth>=127) return invalid()
   const object=text[index++]==="{", end=object?"}":"]"
   const result:Record<string,unknown>|unknown[]=object?{}:[]
   const seen=new Set<string>()
   whitespace()
   if(text[index]===end) {index++;return result}
   let count=0
   while(index<text.length) {
    whitespace()
    const key=object?(text[index]==='"'?string():invalid()):String(count++)
    if(object) {if(seen.has(key)) return invalid();seen.add(key);whitespace();if(text[index++]!==":") return invalid()}
    const child=value([...parts,key],depth+1)
    if(object) Object.defineProperty(result,key,{value:child,enumerable:true,configurable:true,writable:true})
    else (result as unknown[]).push(child)
    whitespace()
    const separator=text[index++]
    if(separator===end) return result
    if(separator!==",") return invalid()
   }
   return invalid()
  }
  const literal=/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(text.slice(index))?.[0]
  if(!literal) return invalid()
  index+=literal.length
  tokens.push({parts,literal})
  const parsed:unknown=JSON.parse(literal)
  if(typeof parsed==="number"&&(!Number.isFinite(parsed)||Math.abs(parsed)>Number.MAX_SAFE_INTEGER)) return invalid()
  return parsed
 }
 const result=value([],0)
 whitespace()
 if(index!==text.length) return invalid()
 // A pin may name its package after nativePackage. Classify only after the
 // complete object is parsed, with exact key segments (dotted keys are data).
 for(const {parts,literal} of tokens) if(integerPath(parts,result)&&!/^(?:0|[1-9]\d*)$/u.test(literal)) return invalid()
 return result
}
