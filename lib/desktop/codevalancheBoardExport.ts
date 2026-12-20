// The page registry bounds each HTML file to 2 MiB and a board to 50 entries.
// UTF-8 STORE archives keep exported scripts byte-identical.
const encode=(s:string)=>new TextEncoder().encode(s)
export function fileName(name:string){
  const safe = Array.from(name, char => char.charCodeAt(0) < 32 ? "-" : char).join("")
  return safe.replace(/[<>:"/\\|?*]/gu,"-").replace(/^\.+|[. ]+$/gu,"").slice(0,120)||"board"
}
const table=Uint32Array.from({length:256},(_,i)=>{
  let n=i
  for(let b=0;b<8;b++)n=(n>>>1)^((n&1)?0xedb88320:0)
  return n
})
function checksum(data:Uint8Array){
  let crc=-1
  for(const b of data)crc=table[(crc^b)&255]^(crc>>>8)
  return (crc^-1)>>>0
}
export function htmlArchive(pages:{name:string;text:string}[],board:unknown){
  const files=pages.map(({name,text},i)=>({name:(i+1)+"-"+fileName(name)+".html",text}))
  files.push({name:"board.json",text:JSON.stringify({board,files:files.map(f=>f.name)},null,2)})
  return storeArchive(files.map(f=>({name:f.name,data:encode(f.text)})))
}

/** A STORE (uncompressed) ZIP of the given files, names in UTF-8. */
export function storeArchive(files:{name:string;data:Uint8Array}[]){
  const bodies:BlobPart[]=[],headers:BlobPart[]=[]
  let offset=0,length=0
  for(const entry of files){
    const data=entry.data,name=encode(entry.name),crc=checksum(data)
    const head=new DataView(new ArrayBuffer(30)),central=new DataView(new ArrayBuffer(46))
    head.setUint32(0,0x04034b50,true)
    central.setUint32(0,0x02014b50,true)
    central.setUint16(4,20,true)
    for(const v of [head,central]){
      const x=v===head?4:6
      v.setUint16(x,20,true);v.setUint16(x+2,0x0800,true);v.setUint16(x+8,33,true)
      v.setUint32(x+10,crc,true);v.setUint32(x+14,data.length,true);v.setUint32(x+18,data.length,true)
      v.setUint16(x+22,name.length,true)
    }
    central.setUint32(42,offset,true)
    bodies.push(head.buffer,name,data as Uint8Array<ArrayBuffer>);headers.push(central.buffer,name)
    offset+=30+name.length+data.length;length+=46+name.length
  }
  const end=new DataView(new ArrayBuffer(22))
  end.setUint32(0,0x06054b50,true);end.setUint16(8,files.length,true);end.setUint16(10,files.length,true)
  end.setUint32(12,length,true);end.setUint32(16,offset,true)
  return new Blob([...bodies,...headers,end.buffer],{type:"application/zip"})
}

export function pdfSheet(jpeg:Uint8Array,width:number,height:number){
  const parts:BlobPart[]=[],offsets:number[]=[]
  let offset=0
  const push=(chunk:string|Uint8Array)=>{
    const bytes=typeof chunk==="string"?encode(chunk):new Uint8Array(chunk)
    parts.push(bytes);offset+=bytes.length
  }
  const object=(body:string,binary?:Uint8Array)=>{
    offsets.push(offset)
    push(offsets.length+" 0 obj\n<< "+body+" >>\n")
    if(binary){push("stream\n");push(binary);push("\nendstream\n")}
    push("endobj\n")
  }
  push("%PDF-1.4\n")
  object("/Type /Catalog /Pages 2 0 R")
  object("/Type /Pages /Count 1 /Kids [3 0 R]")
  object(`/Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Board 4 0 R >> >> /Contents 5 0 R`)
  object(`/Type /XObject /Subtype /Image /ColorSpace /DeviceRGB /BitsPerComponent 8 /Width ${width} /Height ${height} /Filter /DCTDecode /Length ${jpeg.length}`,jpeg)
  const commands=encode(`q ${width} 0 0 ${height} 0 0 cm /Board Do Q`)
  object("/Length "+commands.length,commands)
  const start=offset
  push("xref\n0 6\n0000000000 65535 f \n")
  for(const n of offsets)push(String(n).padStart(10,"0")+" 00000 n \n")
  push("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n"+start+"\n%%EOF\n")
  return new Blob(parts,{type:"application/pdf"})
}
