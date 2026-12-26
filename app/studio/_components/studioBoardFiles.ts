import {fileName,htmlArchive,pdfSheet} from "@/lib/desktop/codevalancheBoardExport.ts"
import {exportCodevalanchePageHtml} from "@/lib/desktop/codevalanchePageTheme.ts"
import { pageResult } from "./codevalancheStudioPageFailures.ts"
import { readStudioPage } from "./codevalancheStudioPageRequests.ts"
import {capturePageBitmap} from "./usePageCommentImages"
import {readPageDocument} from "./codevalancheStudioPublishedPages"
import {bottom,right,type StudioBoard,type StudioFrame} from "./studioBoard"
import {PAINTED_COLORS} from "@/lib/ui/painted-colors.ts"

export function download(file:Blob,name:string){
  const a=document.createElement("a")
  a.download=name;a.href=URL.createObjectURL(file)
  a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
const blob=(canvas:HTMLCanvasElement,type:string)=>new Promise<Blob>((resolve,reject)=>
  canvas.toBlob(b=>b?resolve(b):reject(Error()),type,.96))

const noteLines=(text:string)=>text.split("\n").flatMap(s=>s.match(/.{1,24}/gu)??[""])
// On the board a long note scrolls; on paper it grows, so all of its text is there.
const noteHeight=(text:string)=>Math.max(112,noteLines(text).length*20+12)

export async function exportBoard(workspaceId:string,board:StudioBoard,kind:"zip"|"pdf"|"png",single?:StudioFrame){
  if(kind==="zip"){
    const pages=[]
    for(const f of board.frames){
      const params=new URLSearchParams({expectedWorkspaceId:workspaceId,pageId:f.pageId,version:String(f.version)})
      const res=await readStudioPage(workspaceId, params)
      const doc=readPageDocument(await pageResult(res),workspaceId,f.pageId,f.version)
      if(!doc)throw Error()
      pages.push({name:f.name,text:exportCodevalanchePageHtml(doc.source)})
    }
    download(htmlArchive(pages,board),fileName(board.title)+".zip")
    return
  }
  const png=kind==="png",frames=png&&single?[single]:board.frames
  if(!frames.length)throw Error()
  const areas=[...frames,...(png?[]:board.notes.map(n=>({...n,width:210,height:noteHeight(n.text)})))]
  const left=Math.min(...areas.map(f=>f.x))-(png?0:30),top=Math.min(...areas.map(f=>f.y))-(png?0:64)
  const width=Math.max(...areas.map(right))-left+(png?0:30),height=Math.max(...areas.map(bottom))-top+(png?0:30)
  const scale=Math.min(1,6000/width,6000/height,Math.sqrt(16_000_000/width/height))
  const canvas=document.createElement("canvas")
  canvas.width=Math.ceil(width*scale);canvas.height=Math.ceil(height*scale)
  const ctx=canvas.getContext("2d")
  if(!ctx)throw Error()
  ctx.scale(scale,scale);ctx.translate(-left,-top)
  ctx.fillStyle=PAINTED_COLORS.boardPaper;ctx.fillRect(left,top,width,height)
  for(const frame of frames){
    const ratio=Math.min(1,2400/frame.width,2400/frame.height)
    const bitmap=await capturePageBitmap({workspaceId,pageId:frame.pageId,version:frame.version},{
      width:Math.max(32,Math.round(frame.width*ratio)),height:Math.max(32,Math.round(frame.height*ratio)),scrollX:0,scrollY:0
    },new AbortController().signal)
    if(!bitmap)throw Error()
    ctx.drawImage(bitmap,frame.x,frame.y,frame.width,frame.height);bitmap.close()
    if(!png){ctx.fillStyle=PAINTED_COLORS.boardFrameTitle;ctx.font="600 16px system-ui";ctx.fillText(frame.name,frame.x,frame.y-12,frame.width)}
  }
  if(png&&single){download(await blob(canvas,"image/png"),fileName(single.name)+".png");return}
  for(const n of board.notes){
    if(n.kind==="note"){ctx.fillStyle=PAINTED_COLORS.boardNote;ctx.fillRect(n.x,n.y,210,noteHeight(n.text))}
    ctx.fillStyle=PAINTED_COLORS.boardNoteInk;ctx.font=n.kind==="note"?"15px system-ui":"bold 18px system-ui"
    noteLines(n.text).forEach((line,i)=>ctx.fillText(line,n.x+8,n.y+22+i*20,195))
  }
  const bytes=new Uint8Array(await (await blob(canvas,"image/jpeg")).arrayBuffer())
  download(pdfSheet(bytes,canvas.width,canvas.height),fileName(board.title)+".pdf")
}
