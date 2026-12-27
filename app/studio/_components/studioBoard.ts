import { z } from "zod"
import { Board, BoardAuthor, BoardDetail, Frame, Note } from "../../../lib/generated/contracts/workspace-routes/page-owner-replies.ts"

export type Size = {width:number;height:number}
export type Point = {x:number;y:number}
export type View = Point & {zoom:number}
export type StudioFrame = Size & Point & {pageId:string; version:number; name:string; locked:boolean; agentChanged?:boolean;previousVersion?:number}
export type BoardNote = Point & {id:string;kind:"note"|"heading";text:string}
export type StudioBoard = {
  boardId:string;title:string;version:number;frames:StudioFrame[];notes:BoardNote[];chosen?:string|null
  createdByRunId?:string;createdBy?:{agent:string;conversationId:string|null}
}
export const newBoard = (title:string):StudioBoard=>({boardId:"",title,version:0,frames:[],notes:[]})
const frame = Frame.loose().partial({ agentChanged: true }).extend({
  pageId: Frame.shape.pageId.min(1), width: Frame.shape.width.positive(), height: Frame.shape.height.positive(),
})
const note = Note.loose().extend({ kind: z.enum(["note", "heading"]) })
const boardRow = Board.loose().partial({ chosen: true, link: true }).extend({
  boardId: Board.shape.boardId.min(1), version: Board.shape.version.positive(),
  createdBy: BoardAuthor.loose().optional(), frames: z.array(frame), notes: z.array(note),
})
const detail = BoardDetail.loose().extend({ board: boardRow, versions: z.unknown().optional() })

export function readBoards(rows: unknown): StudioBoard[] {
  return Array.isArray(rows) ? rows.flatMap(raw => {
    const row = boardRow.safeParse(raw).data
    return row ? [row] : []
  }) : []
}

export function readBoardDetail(raw: unknown, workspace: string, id: string, status: number) {
  const data = detail.safeParse(raw).data
  if (status !== 200 || !data || data.workspaceId !== workspace || data.board.boardId !== id) return null
  const versions = Array.isArray(data.versions)
    ? data.versions.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v)) : []
  return { board: data.board, versions }
}
/** A board whose file could not be read: listed by the name it still has, never opened. */
export type DamagedBoard = {boardId:string;title:string|null}
export function readDamagedBoards(rows:unknown):DamagedBoard[] {
  return Array.isArray(rows)?rows.filter(row=>row?.damaged===true && typeof row.boardId==="string" && row.boardId)
    .map(row=>({boardId:row.boardId,title:typeof row.title==="string"&&row.title?row.title:null})):[]
}
export const stripFrame=({pageId,x,y,width,height,name,locked}:StudioFrame)=>({pageId,x,y,width,height,name,locked})
export function boardIndex({boardId,title,version,frames,notes,chosen}:StudioBoard) {
  return {boardId,title,version,frames:frames.map(stripFrame),notes,chosen:chosen??null}
}
export const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n))
export const right=(f:Point&Size)=>f.x+f.width
export const bottom=(f:Point&Size)=>f.y+f.height
export function fit(frames:(Point&Size)[], size:Size):View {
  if(!frames.length) return {x:40,y:64,zoom:1}
  const x=Math.min(...frames.map(f=>f.x)),y=Math.min(...frames.map(f=>f.y))
  const width=Math.max(...frames.map(right))-x,height=Math.max(...frames.map(bottom))-y
  const zoom=clamp(Math.min((size.width-72)/width,(size.height-112)/height),.005,1)
  return {x:(size.width-width*zoom)/2-x*zoom,y:(size.height-height*zoom)/2-y*zoom+10,zoom}
}
export function visible(frames:StudioFrame[],v:View,size:Size) {
  return frames.filter(f=>right(f)*v.zoom+v.x>0 && bottom(f)*v.zoom+v.y>0 &&
    f.x*v.zoom+v.x<size.width && f.y*v.zoom+v.y<size.height)
}
export function shiftFrames(frames:StudioFrame[],ids:string[],dx:number,dy:number,tolerance:number) {
  const active=frames.filter(f=>ids.includes(f.pageId)&&!f.locked)
  let guideX:number|undefined,guideY:number|undefined
  let sx=tolerance+1,sy=tolerance+1
  if (tolerance) for(const f of active) for(const g of frames) {
    if(ids.includes(g.pageId)) continue
    for(const a of [f.x,right(f)]) for(const b of [g.x,right(g)]) {
      const d=b-a-dx
      if(Math.abs(d)<=tolerance&&Math.abs(d)<Math.abs(sx)){sx=d;guideX=b}
    }
    for(const a of [f.y,bottom(f)]) for(const b of [g.y,bottom(g)]) {
      const d=b-a-dy
      if(Math.abs(d)<=tolerance&&Math.abs(d)<Math.abs(sy)){sy=d;guideY=b}
    }
  }
  return {guideX,guideY,frames:frames.map(f=>active.includes(f)?
    {...f,x:Math.round(f.x+dx+(guideX===undefined?0:sx)),y:Math.round(f.y+dy+(guideY===undefined?0:sy))}:f)}
}
export function tidy(frames:StudioFrame[],span:number) {
  const fixed=frames.filter(f=>f.locked)
  let x=0,y=0,row=0
  return frames.map(f=>{
    if(f.locked) return f
    for(;;) {
      if(x && x+f.width>span){y+=row+88;x=0;row=0}
      const hit=fixed.find(g=>right(g)>x&&bottom(g)>y&&g.x<x+f.width&&g.y<y+f.height)
      if(!hit)break
      if(right(hit)+48+f.width>span){y=Math.max(bottom(hit),y+row)+88;x=0;row=0}
      else x=right(hit)+48
    }
    const next={...f,x,y}
    x+=f.width+48
    row=Math.max(row,f.height)
    return next
  })
}

export function appendPage(board:StudioBoard,page:{pageId:string;latestVersion:number;title:string}):StudioBoard{
  if(board.frames.some(f=>f.pageId===page.pageId))return board
  if(board.frames.length>=50)throw Error()
  return {...board,frames:[...board.frames,{
    pageId:page.pageId,version:page.latestVersion,name:page.title.slice(0,160),locked:false,
    width:1100,height:800,x:board.frames.length?Math.max(...board.frames.map(right))+48:0,y:0
  }]}
}

type Edge = import("@/lib/desktop/codevalanchePageLayout").FrameEdge

export function resizeBoardFrame(frame: StudioFrame, edge: Edge, dx: number, dy: number) {
  if (frame.locked) return frame
  const west = edge.includes("w"), north = edge.includes("n")
  const width = clamp(frame.width + (west ? -dx : edge.includes("e") ? dx : 0), 96, 16384)
  const height = clamp(frame.height + (north ? -dy : edge.includes("s") ? dy : 0), 96, 16384)
  return { ...frame, width, height, x: west ? right(frame) - width : frame.x, y: north ? bottom(frame) - height : frame.y }
}

// Notes stay legible at every zoom. Look for an empty slot in screen pixels,
// including the frame captions, then pan only as far as the new note requires.
export function placeBoardNote(board: StudioBoard, view: View, size: Size) {
  const width = 208, height = 112, gap = 16
  const screen = (p: Point) => ({ x: view.x + p.x * view.zoom, y: view.y + p.y * view.zoom })
  const boxes = [
    ...board.frames.map(f => ({ ...screen(f), y: screen(f).y - 30, width: f.width * view.zoom, height: f.height * view.zoom + 30 })),
    ...board.notes.map(n => ({ ...screen(n), width, height })),
  ]
  const center = { x: (size.width - width) / 2, y: (size.height - height) / 2 }
  const slots = [center]
  for (const box of boxes) {
    const x = clamp(center.x, box.x - width, right(box))
    const y = clamp(center.y, box.y - height, bottom(box))
    slots.push({ x: right(box) + gap, y }, { x: box.x - width - gap, y },
      { x, y: bottom(box) + gap }, { x, y: box.y - height - gap })
  }
  const pan = (p: Point) => ({
    x: clamp(p.x, gap, Math.max(gap, size.width - width - gap)) - p.x,
    y: clamp(p.y, gap, Math.max(gap, size.height - height - gap)) - p.y,
  })
  const cost = (p: Point) => Math.hypot(p.x - center.x, p.y - center.y) + 10 * Math.hypot(pan(p).x, pan(p).y)
  const slot = slots.filter(p => boxes.every(b => p.x >= right(b) + 8 || p.x + width + 8 <= b.x ||
    p.y >= bottom(b) + 8 || p.y + height + 8 <= b.y)).sort((a,b) => cost(a) - cost(b))[0]
  const delta = pan(slot)
  return { x: Math.round((slot.x - view.x) / view.zoom), y: Math.round((slot.y - view.y) / view.zoom),
    view: { ...view, x: view.x + delta.x, y: view.y + delta.y } }
}
