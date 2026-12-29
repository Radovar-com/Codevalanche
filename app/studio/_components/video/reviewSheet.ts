// An ordinary project answer remains readable both in chat and in the inspector.
// Only a complete, explicitly requested list is interpreted as edit suggestions.
export function readSheet(input:string):string|null{
  const parts=input.trim().split(/\r?\n/).filter(s=>s.trim())
  if(parts.length>12||!parts.length)return null
  const edits:unknown[]=[]
  for(const entry of parts){
    const row=entry.trim().replace(/^[-*•]\s+/,"")
    const transition=/^(A\d+)\s*(?:↔|->|→|\+)\s*(A\d+)\s*(?:·|:|\|)\s*crossfade\.?$/i.exec(row)
    if(transition){
      edits.push({type:"crossfade",first:transition[1],second:transition[2],reason:"Crossfade"})
      continue
    }
    const match=/^(\d+(?:\.\d{1,3})?)s?\s*[-–—]\s*(\d+(?:\.\d{1,3})?)s?\s*[·:|]\s*(A\d+|V\d+|Title|Effect)\s*[·:|]\s*(.+)$/i.exec(row)
    if(!match)return null
    const [,start,end,who,value]=match
    const t={from:Math.round(Number(start)*1000),to:Math.round(Number(end)*1000)}
    if(/^title$/i.test(who))edits.push({...t,type:"title",text:value,reason:"Title"})
    else if(/^effect$/i.test(who))edits.push({...t,type:"fx",style:value.trim().toLowerCase(),reason:"Effect"})
    else if(/^\d{1,3}%$/.test(value))edits.push({...t,type:"level",track:who,volume:Number(value.slice(0,-1)),reason:"Volume"})
    else return null
  }
  return JSON.stringify({edits})
}

// This only recognizes the envelope. The corresponding editor still checks
// the exact prompt, history, target tracks, duration and every proposed value.
export function isReviewDraft(body: string) {
  const raw = body.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, "$1")
  if (readSheet(raw)) return true
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== "object") return false
    const keys = Object.keys(data)
    return keys.length === 1 && ["edits", "reviews", "operations"].includes(keys[0]) && Array.isArray(data[keys[0]])
  } catch { return false }
}
