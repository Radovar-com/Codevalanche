import {stripFrame,type BoardNote,type StudioBoard} from "./studioBoard.ts"

const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)
/** The fields this edit touched, over the project's own values for the rest. */
function fields<T extends object>(from:T,mine:T,theirs:T):T {
  const next={...theirs}
  for(const key of Object.keys(mine) as Array<keyof T>)if(!same(from[key],mine[key]))next[key]=mine[key]
  return next
}

/**
 * One edit, made from `from`, put on the board the project has now.
 *
 * What the edit left alone stays as the project has it. A place, size or name
 * both sides changed takes this edit's. Written text is never dropped: a note
 * reworded on both sides stays twice, and one reworded here or there outlives
 * its removal on the other side. A frame the project no longer has does not
 * return, because its page may be gone; the page itself is not part of a board.
 */
export function mergeBoard(from:StudioBoard,mine:StudioBoard,theirs:StudioBoard,newId:()=>string):StudioBoard {
  const frames=mine.frames.flatMap(f=>{
    const old=from.frames.find(row=>row.pageId===f.pageId),now=theirs.frames.find(row=>row.pageId===f.pageId)
    if(!old)return now?[now]:[f]
    return now?[{...now,...fields(stripFrame(old),stripFrame(f),stripFrame(now))}]:[]
  })
  const added=theirs.frames.filter(f=>!from.frames.some(row=>row.pageId===f.pageId)&&!frames.some(row=>row.pageId===f.pageId))
  // The caller finds its new, still unnamed frame at the end.
  frames.splice(frames.at(-1)?.pageId===""?-1:frames.length,0,...added)

  const copies:BoardNote[]=[]
  const notes=mine.notes.flatMap(n=>{
    const old=from.notes.find(row=>row.id===n.id),now=theirs.notes.find(row=>row.id===n.id)
    if(!old)return [n]
    if(!now)return n.text!==old.text?[n]:[]
    const next=fields(old,n,now)
    if(n.text!==old.text&&now.text!==old.text&&n.text!==now.text){
      copies.push({...next,id:newId(),x:next.x+24,y:next.y+24,text:n.text})
      next.text=now.text
    }
    return [next]
  })
  for(const n of theirs.notes){
    if(mine.notes.some(row=>row.id===n.id))continue
    const old=from.notes.find(row=>row.id===n.id)
    if(!old||old.text!==n.text)notes.push(n)
  }
  const {title,chosen}=fields({title:from.title,chosen:from.chosen??null},{title:mine.title,chosen:mine.chosen??null},
    {title:theirs.title,chosen:theirs.chosen??null})
  return {...theirs,title,frames,notes:[...notes,...copies],chosen:frames.some(f=>f.pageId===chosen)?chosen:null}
}
