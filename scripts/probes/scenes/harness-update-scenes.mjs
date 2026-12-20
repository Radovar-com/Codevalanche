import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"
const repo=fileURLToPath(new URL("../../..",import.meta.url))
const floor=JSON.parse(fs.readFileSync(path.join(repo,"desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json"),"utf8"))

function beforeBoot(expired) {
 return async ctx=>{
  const pair=crypto.generateKeyPairSync("ed25519"),resources=path.join(ctx.profile.root,"manifest-resources"),packs=path.join(resources,"runtime-packs")
  fs.mkdirSync(packs,{recursive:true});fs.writeFileSync(path.join(packs,"codevalanche-harness-manifest-trusted-keys.json"),JSON.stringify({schema:"codevalanche.harness-manifest.trusted-keys@1",keys:[{id:"scene-owner",role:"owner",publicKeyPem:pair.publicKey.export({type:"spki",format:"pem"})}]}))
  ctx.extraEnv.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH=resources
  if(!expired)return
  const bytes=JSON.stringify({schema:"codevalanche.harness-manifest@1",revision:1,generatedAt:"2020-01-01T00:00:00Z",expiresAt:"2020-03-01T00:00:00Z",channel:"recommended",npmPins:floor})+"\n"
  const signature=crypto.sign(null,Buffer.from("codevalanche.harness-manifest@1\n"+bytes),pair.privateKey).toString("base64"),root=path.join(ctx.profile.userData,"harness-manifest")
  fs.mkdirSync(root,{recursive:true})
  fs.writeFileSync(path.join(root,"high-water.json"),JSON.stringify({schema:"codevalanche.harness-manifest.high-water@1",bytes,signature}))
  fs.writeFileSync(path.join(root,"accepted.json"),bytes);fs.writeFileSync(path.join(root,"accepted.sig"),signature+"\n")
 }
}
async function observe(ctx,expired) {
 const response=await ctx.host.fetchJson("/api/codevalanche-desktop/providers/inventory?fresh=1",{timeoutMs:60000})
 const report=response.body?.inventory,clis=(report?.providers??[]).flatMap(provider=>provider.cli?[provider.cli]:[]),npm=clis.filter(cli=>["claude","gemini","kimi"].includes(cli.cliId)),row=npm.find(cli=>cli.cliId==="kimi")
 // CV-020 (audit 17 Oct 2026): the trust anchors are compiled in and the resources key file can
 // only narrow them, so a manifest signed by a key that only the planted file names is NOT honoured:
 // nothing is accepted or shown as a signed recommendation, nothing activates, the compiled floor stands.
 const status=row?.recommendation?.status
 const checks=expired?{plantedKeyRefused:status!=="accepted"&&status!=="expired",updatesDisabled:npm.length>0&&npm.every(cli=>cli.installableNewer===false&&cli.recommendation?.canActivate!==true),compiledFloor:row?.qualifiedTarget===floor.packages.find(pin=>pin.packageName==="@moonshot-ai/kimi-code").version}:{compiledFloor:row?.qualifiedTarget===floor.packages.find(pin=>pin.packageName==="@moonshot-ai/kimi-code").version,missingStatus:row?.recommendation?.status==="missing",compiledSource:row?.recommendation?.source==="bundled"}
 const pass=Boolean(report)&&Object.values(checks).every(Boolean)
 return {flow:"harness",verdict:pass?"PASS":"FAIL",assertion:expired?"a recommendation signed by a key only the resources file names is refused; the compiled floor stands":"without an accepted manifest the application retains its compiled recommendation floor",checks,runIds:[],observed:JSON.stringify(checks),metadata:clis.map(cli=>({cliId:cli.cliId,qualifiedTarget:cli.qualifiedTarget,installableNewer:cli.installableNewer,recommendation:cli.recommendation}))}
}
export const HARNESS_UPDATE_SCENES={
 "harness-manifest-absent":{beforeBoot:beforeBoot(false),run:ctx=>observe(ctx,false)},
 "harness-manifest-planted-key":{beforeBoot:beforeBoot(true),run:ctx=>observe(ctx,true)},
}
