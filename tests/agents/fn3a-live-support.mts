import {accessSync,constants,existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import path from 'node:path'

const names=(name:string,platform:NodeJS.Platform)=>platform==='win32'?[name+'.exe',name]:[name,name+'.exe']
export function nativeBinary(directory:string,name:string,platform:NodeJS.Platform=process.platform):string{
 for(const file of names(name,platform)){const candidate=path.join(directory,file);if(existsSync(candidate)&&statSync(candidate).isFile())return candidate}
 throw new Error(`Native test binary missing: ${path.join(directory,name)} (with or without .exe)`)
}
export function findExecutable(name:string,override?:string,env:NodeJS.ProcessEnv=process.env,platform:NodeJS.Platform=process.platform):string{
 const directories=String(env.PATH??env.Path??'').split(path.delimiter).filter(Boolean)
 const candidates=override?[override]:names(name,platform).flatMap(file=>directories.map(dir=>path.join(dir.replace(/^"|"$/g,''),file)))
 for(const candidate of candidates){try{if(!statSync(candidate).isFile())continue;if(platform!=='win32')accessSync(candidate,constants.X_OK);return path.resolve(candidate)}catch{}}
 throw new Error(`Executable missing: ${override??name}`)
}
export type ClaudeProfile={repo:string;root:string;home:string;config:string;workspace:string;receipt:string;env:Record<string,string>}
function guard(profile:ClaudeProfile):void{
 const tools=path.join(profile.repo,'.fn3a-tools'),relative=path.relative(tools,profile.root)
 if(!['claude-live-home','claude-permission-live-home'].includes(relative))throw new Error('Unexpected Claude profile cleanup target')
 for(const candidate of [tools,profile.root,profile.home,profile.config,profile.workspace,path.join(profile.root,'appdata'),path.join(profile.root,'localappdata'),path.join(profile.root,'tmp'),profile.receipt]){
  if(!existsSync(candidate))continue
  if(lstatSync(candidate).isSymbolicLink())throw new Error('Test profile must not be a link')
  const physical=realpathSync(candidate),base=realpathSync(profile.repo)+path.sep
  if(!(process.platform==='win32'?physical.toLowerCase().startsWith(base.toLowerCase()):physical.startsWith(base)))throw new Error('Test profile escaped workspace')
 }
}
export function prepareClaudeProfile(repo:string,name:string,env:NodeJS.ProcessEnv=process.env):ClaudeProfile{
 if(!['claude-live-home','claude-permission-live-home'].includes(name))throw new Error('Unknown Claude test profile')
 repo=path.resolve(repo)
 const root=path.join(repo,'.fn3a-tools',name),home=path.join(root,'home'),config=path.join(root,'profile'),workspace=path.join(root,'workspace')
 const profile:ClaudeProfile={repo,root,home,config,workspace,receipt:path.join(root,'human-login.json'),env:{}}
 guard(profile)
 for(const dir of [home,config,workspace,path.join(root,'appdata'),path.join(root,'localappdata'),path.join(root,'tmp')])mkdirSync(dir,{recursive:true,mode:0o700})
 const allowed=['PATH','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','SSL_CERT_FILE','SSL_CERT_DIR','LANG','LC_ALL']
 for(const [key,value]of Object.entries(env))if(value!==undefined&&allowed.includes(key.toUpperCase()))profile.env[key]=value
 Object.assign(profile.env,{HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:config,APPDATA:path.join(root,'appdata'),LOCALAPPDATA:path.join(root,'localappdata'),TEMP:path.join(root,'tmp'),TMP:path.join(root,'tmp'),TMPDIR:path.join(root,'tmp'),DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'})
 return profile
}
export function hasClaudeLogin(profile:ClaudeProfile):boolean{
 guard(profile)
 try{if(lstatSync(profile.receipt).isSymbolicLink())return false;const receipt=JSON.parse(readFileSync(profile.receipt,'utf8'));return receipt.v===1&&receipt.config===profile.config}catch{return false}
}
export function recordClaudeLogin(profile:ClaudeProfile):void{guard(profile);writeFileSync(profile.receipt,JSON.stringify({v:1,config:profile.config})+'\n',{mode:0o600})}
export function cleanupClaudeProfile(profile:ClaudeProfile):void{guard(profile);rmSync(profile.root,{recursive:true,force:true})}
/** Login is an explicit human-invoked mode. Prepare/probe never start authentication. */
export function requireClaudeProbeLogin(profile:ClaudeProfile,script:string):boolean{
 const mode=process.argv[2]??'--prepare',loginCommand=`node "${script}" --login`
 if(mode==='--login'){
  const cli=findExecutable('claude',process.env.FN3A_CLAUDE_EXE??process.env.FN3A_CLAUDE_EXECUTABLE)
  rmSync(profile.receipt,{force:true})
  const result=spawnSync(cli,['auth','login'],{cwd:profile.workspace,env:profile.env,stdio:'inherit',windowsHide:true})
  if(result.error)throw result.error
  if(result.status!==0){process.exitCode=result.status??1;return false}
  recordClaudeLogin(profile);return false
 }
 if(mode!=='--prepare'&&mode!=='--probe')throw new Error('Use --prepare, --login (Maintainer only), or --probe')
 if(mode==='--prepare'||!hasClaudeLogin(profile)){
  console.log(JSON.stringify({status:'NERULAT',configDir:profile.config,loginCommand,reason:mode==='--prepare'?'separate_human_login_required':'test_profile_not_authenticated'}))
  process.exitCode=mode==='--prepare'?0:2;return false
 }
 return true
}
