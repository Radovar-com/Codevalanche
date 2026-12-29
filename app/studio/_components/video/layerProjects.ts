import { identity } from "./desktopProjects.ts"
import { projectStore,type MixLibrary,type MixRecent } from "./storage.ts"
import { pack } from "./layerState.ts"
import { originals } from "./media/originals.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"

// The native store owns only single-source projects. Never send extra handles or
// alter a native project in place. A layered copy is local to this workspace.
const prefix="layers/"
export const localId=(id:string)=>id.startsWith(prefix)
const tag=<T extends MixRecent>(item:T):T=>({...item,id:prefix+item.id})
const plain=(id:string)=>id.slice(prefix.length)
/** One of the two lists could not be read. The projects of the other one are still good. */
export class PartialList extends MixError {
  readonly items:MixRecent[]
  constructor(items:MixRecent[]){super("mix_project_partial");this.items=items}
}
export function withLayers(scope:string,desktop:MixLibrary|null):MixLibrary|null{
  if(!desktop)return null
  let bound:Promise<MixLibrary>|undefined
  const local=()=>bound??=identity(scope).then(({key})=>projectStore("mix-layers/"+key))
  return {
    async list(signal){
      const [base,extra]=await Promise.allSettled([desktop.list(signal),local().then(store=>store.list(signal))])
      signal?.throwIfAborted()
      const items=[...base.status==="fulfilled"?base.value:[],...extra.status==="fulfilled"?extra.value.map(tag):[]]
        .sort((a,b)=>b.updatedAt-a.updatedAt)
      if(base.status==="rejected"||extra.status==="rejected")throw new PartialList(items)
      return items
    },
    async open(id,signal){
      return localId(id)?tag(await (await local()).open(plain(id),signal)):desktop.open(id,signal)
    },
    async save(input,signal){
      if(input.id&&localId(input.id))return tag(await (await local()).save({...input,id:plain(input.id)},signal))
      if(!originals(input.file)&&!pack(input.history))return desktop.save(input,signal)
      const {file,history,marker,activePlatform,name}=input
      return tag(await (await local()).save({file,history,marker,activePlatform,name},signal))
    },
    async remove(id,revision,signal){
      if(localId(id))return (await local()).remove(plain(id),revision,signal)
      return desktop.remove(id,revision,signal)
    },
    async rename(id,revision,name,signal){
      if(localId(id))return tag(await (await local()).rename(plain(id),revision,name,signal))
      return desktop.rename(id,revision,name,signal)
    }
  }
}
