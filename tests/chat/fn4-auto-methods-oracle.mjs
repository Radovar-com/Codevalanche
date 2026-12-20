import { createRequire } from 'node:module'
const require=createRequire(import.meta.url)
const { autoImplementMethods }=require('next/dist/server/route-modules/app-route/helpers/auto-implement-methods.js')
const rows=JSON.parse(process.argv[2])
const output=[]
for(const row of rows){
 const handlers=Object.fromEntries(row.methods.map(method=>[method,()=>new Response('fixture')]))
 const answer=await autoImplementMethods(handlers).OPTIONS()
 output.push({path:row.path,status:answer.status,allow:answer.headers.get('allow'),body:await answer.text()})
}
process.stdout.write(JSON.stringify(output))
