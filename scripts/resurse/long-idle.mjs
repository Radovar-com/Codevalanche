// Read-only counters. No contents from events, model answers, or auth.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'
const dir=process.argv[2]
const read=file=>readFileSync(join(dir,file),'utf8').trim()
const records=file=>read(file).split(/\r?\n/).map(line=>JSON.parse(line))
const rows=records('raw.jsonl')
const run=records('run.jsonl')
const start=run[0].started
const log=read(existsSync(join(dir,'run-main.log'))?'run-main.log':'roaming/creator-desktop-test/live/logs/main.log').split(/\r?\n/).filter(l=>Date.parse(l.slice(0,24))>=start)
const events=log.filter(l=>l.includes('Journal archive')||l.includes('Journal size measurement')||l.includes('journal.compaction-')).map(line=>{
 const timestamp=Date.parse(line.slice(0,24))
 const raw=line.slice(line.indexOf('{'))
 let record, truncated=false
 try{ record=JSON.parse(raw) }catch(err){
  const known = line.includes('Journal archive compaction done') ||
    line.includes('Journal archive compaction deferred: archive_checkpoint_saved.')
  if(!known || !raw.includes(',"cost":{') || raw.length < 3300)throw err
  record=JSON.parse(raw.slice(0,raw.indexOf(',"cost":{'))+'}')
  if(record.reason === 'archive_checkpoint_saved' && record.outcome !== 'deferred')throw err
  truncated=true
 }
 const {outcome,reason,durationMs,totalBeforeBytes,totalAfterBytes,cost}=record
 return {at:(timestamp-start)/1000,outcome,reason,durationMs,totalBeforeBytes,totalAfterBytes,truncated,archivedEvents:record.archivedEvents,maskedEvents:record.maskedEvents,afterBytes:record.afterBytes,io:cost?.io?.total,recovery:cost?.io?.recoveryJob}
})
const routes=records('routes.jsonl')
const errors80=log.filter(l=>/os error 80/i.test(l)).length
const counts=values=>values.reduce((a,v)=>(a[v]=(a[v]??0)+1,a),{})
const live=counts(routes.filter(row=>row.route.endsWith('/agent/live/stream')).map(r=>r.status))
const updates=counts(routes.filter(row=>row.route.endsWith('/update/download')).map(r=>r.method))
const data=[]
for(let i=1;i<rows.length;i++){
 const a=rows[i-1],b=rows[i]
 if(a.at<120)continue
 const dt=b.s-a.s
 const main=(b.cpuMs-a.cpuMs)/10/dt
 let tree=main
 for(const [id,[,ms,birth]] of Object.entries(b.children)){
  const prev=a.children[id]
  tree+=(ms-(prev?.[2]===birth?prev[1]:0))/10/dt
 }
 data.push({at:b.at,dt,main,tree,ops:(b.other-a.other)/dt,mb:b.privateMb})
}
function summarize(list) {
 const duration=list.reduce((sum,w)=>sum+w.dt,0)
 const avg=k=>+(list.reduce((sum,w)=>sum+w[k]*w.dt,0)/duration).toFixed(3)
 const peak=k=>+Math.max(...list.map(w=>w[k])).toFixed(3)
 const top=k=>list.reduce((a,b)=>a[k]<b[k]?b:a).at
 return {start:list[0].at-5,end:list.at(-1).at,s:+duration.toFixed(2),tree:avg('tree'),max:peak('tree'),cpuAt:top('tree'),main:avg('main'),ops:avg('ops'),maxOps:peak('ops'),ioAt:top('ops'),maxMb:peak('mb'),invalid:list.filter(w=>Math.abs(w.dt-5)>=0.5).length}
}
const periods=[]
for(let i=0;i+60<=data.length;i+=60)periods.push(summarize(data.slice(i,i+60)))
const last=rows.at(-1)
const result={seconds:last.s,at:last.at,mb:last.privateMb,errors80,events,live,updates,overall:data.length?summarize(data):null,periods}
if(process.argv[3]==='complete'){
 assert.ok(last.s>=7200)
 assert.equal(errors80,0)
 assert.ok(events.some(e=>e.reason==='archive_generation_recovered'))
 assert.equal(live[409]??0,0)
 assert.ok(live[200]>0)
}
writeFileSync(join(dir,'extended.json'),JSON.stringify(result,null,2))
console.log(JSON.stringify({...result,periods:periods.length>2?[periods[0],periods.at(-1)]:periods}))
