// A build-only safety adapter around Node's own filesystem cleanup. Existing
// build/Next/NSIS tools remain in use. Never remove a checkout junction itself.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncBuiltinESMExports } from 'node:module'
import { resolveTestProfile } from './playlist.mjs'

const original={rmSync:fs.rmSync,unlinkSync:fs.unlinkSync,rmdirSync:fs.rmdirSync,mkdirSync:fs.mkdirSync,
  rm:fsp.rm,unlink:fsp.unlink,rmdir:fsp.rmdir,mkdir:fsp.mkdir}

export function createBuildDeletionGuard(profileRoot) {
  const root=fs.realpathSync.native(profileRoot).toLowerCase().replace(/[\\/]$/u,'')
  const decide=value=>{
    const input=value instanceof URL?fileURLToPath(value):String(value)
    let info
    try{info=fs.lstatSync(input)}catch(error){if(error.code==='ENOENT')return{input,missing:true};throw error}
    const physical=fs.realpathSync.native(input)
    if(!physical.toLowerCase().startsWith(root+path.sep))throw new Error('Buildul refuză ștergerea în afara profilului de test.')
    return{input,physical,junction:info.isSymbolicLink()&&!path.resolve(input).toLowerCase().startsWith(root+path.sep)}
  }
  const sync=(operation,value,options)=>{
    const target=decide(value)
    if(target.missing)return
    if(target.junction){
      if(operation!=='rm'||!fs.statSync(target.physical).isDirectory())throw new Error('Buildul refuză eliminarea legăturii din afara profilului.')
      original.rmSync(target.physical,options);original.mkdirSync(target.physical,{recursive:true});return
    }
    original[operation+'Sync'](target.input,options)
  }
  const asyncRemove=async(operation,value,options)=>{
    const target=decide(value)
    if(target.missing)return
    if(target.junction){
      if(operation!=='rm'||!fs.statSync(target.physical).isDirectory())throw new Error('Buildul refuză eliminarea legăturii din afara profilului.')
      await original.rm(target.physical,options);await original.mkdir(target.physical,{recursive:true});return
    }
    await original[operation](target.input,options)
  }
  return {
    rmSync:(p,o)=>sync('rm',p,o),unlinkSync:p=>sync('unlink',p),rmdirSync:(p,o)=>sync('rmdir',p,o),
    rm:(p,o)=>asyncRemove('rm',p,o),unlink:p=>asyncRemove('unlink',p),rmdir:(p,o)=>asyncRemove('rmdir',p,o),
  }
}

if(process.env.CODEVALANCHE_PLAYLIST_BUILD==='1'){
  const guard=createBuildDeletionGuard(resolveTestProfile(process.env.APPDATA??''))
  for(const name of ['rm','unlink','rmdir']){
    fs[name+'Sync']=guard[name+'Sync']
    fsp[name]=guard[name]
    fs[name]=(...args)=>{
      const callback=args.pop()
      if(typeof callback!=='function')throw new TypeError('Callback required for filesystem cleanup.')
      guard[name](...args).then(()=>callback(null),error=>callback(error))
    }
  }
  syncBuiltinESMExports()
}
