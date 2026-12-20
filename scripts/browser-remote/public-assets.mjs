import { copyFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

export const browserRemoteCompanionPaths = Object.freeze([
  '/companions/companions-open.png', '/companions/companions-closed.png',
  '/companions/originals-open.png', '/companions/originals-closed.png',
]);
export async function stageBrowserRemotePublicAssets({sourceRoot,output}) {
  const sources=[];
  const stage=async relative=>{
    const source=path.join(sourceRoot,'public',relative);
    const destination=path.join(output,relative);
    await mkdir(path.dirname(destination),{recursive:true});
    await copyFile(source,destination);
    sources.push({path:`public/${relative}`,sha256:createHash('sha256').update(await readFile(source)).digest('hex')});
  };
  for(const name of await readdir(path.join(sourceRoot,'public'))){
    if(/^codevalanche-[a-z0-9-]+\.(svg|png)$/.test(name)||name==='codevalanche-voice-capture-worklet.js')await stage(name);
  }
  // Full Studio source requires these canonical atlas bytes. Minimal tooling
  // sources without the sprite caller do not manufacture replacement atlases.
  let caller=false;
  try{caller=(await stat(path.join(sourceRoot,'app/studio/_components/CodevalancheStudioCompanionSprite.tsx'))).isFile();}catch(error){if(error.code!=='ENOENT')throw error;}
  if(caller)for(const pathname of browserRemoteCompanionPaths)await stage(pathname.slice(1));
  return sources;
}
