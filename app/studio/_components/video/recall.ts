import { redo, type MixHistory, type Montage } from "../../../../lib/desktop/video/model.ts"
import { maxSteps } from "../../../../lib/desktop/video/timeline.ts"
import { inherit, reviewSteps } from "./layerState.ts"

// Applying or removing a batch describes an edit, not every copy of its result.
// The original edit may later fall outside the retained history.
function snapshot(m: Montage): Montage {
  if (!reviewSteps.has(m)) return m
  const copy = { ...m }
  inherit(m, copy)
  return copy
}

// Restore an earlier edit as a new step. With a redo stack, preserve the
// later edits as well as the version that Undo must return to.
export function recall(h:MixHistory, index:number, label:string):MixHistory {
  const versions=[...h.past,h.present,...h.future.slice().reverse()]
  if(index===h.past.length || !versions[index])return h
  if(index>h.past.length) {
    let next=h
    while(next.past.length<index)next=redo(next)
    return next
  }
  const labels=[...h.pastLabels,...h.futureLabels.slice().reverse()]
  if(h.future.length){
    versions.push(snapshot(h.present))
    labels.push(label)
  }
  return {...h, revision:h.revision+1+(h.future.length?1:0), present:snapshot(versions[index]),
    past:versions.slice(-maxSteps),pastLabels:[...labels,label].slice(-maxSteps),future:[],futureLabels:[]}
}
