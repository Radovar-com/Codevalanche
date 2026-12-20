import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { batchRows, topDays } from './validation.mjs';

// Opt-in error reports from the desktop app. Deploy with verify_jwt=false:
// POST without a user token takes a batch (the shell sends the publishable
// key only); POST {action:'admin-top'} with an administrator's token answers
// the internal "Erori principale" view. Nothing here stores an IP, a user id
// or any text a person wrote.
const url = Deno.env.get('SUPABASE_URL')!;
const service = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {auth:{persistSession:false,autoRefreshToken:false}});
const MAX_BODY = 16384;
const GLOBAL_PER_MINUTE = 600;
function checked<T>(result: {data:T,error:unknown}):T { if(result.error) throw new Error('Storage operation failed'); return result.data; }
Deno.serve(async (req) => {
 const headers: Record<string,string> = {'Content-Type':'application/json','Cache-Control':'no-store'};
 const respond=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
 // No browser calls this function: no CORS headers, so a web page cannot read or post to it.
 if(req.method!=='POST') return respond({error:'Method not allowed'},405);
 if(!req.headers.get('content-type')?.startsWith('application/json')) return respond({error:'JSON required'},415);
 try {
  const reader=req.body?.getReader(); let size=0; const chunks:Uint8Array[]=[];
  if(reader) { while(true) {const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>MAX_BODY){await reader.cancel();return respond({error:'Request too large'},413);} chunks.push(value);} }
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  let body:any;
  try{body=JSON.parse(new TextDecoder().decode(bytes));}catch{return respond({error:'Invalid JSON'},400);}
  if(body && typeof body==='object' && !Array.isArray(body) && body.action==='admin-top') {
   const token=req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
   if(!token || token.length>12000) return respond({error:'Authentication required'},401);
   const {data:{user},error}=await service.auth.getUser(token);
   if(error || !user) return respond({error:'Invalid authentication'},401);
   // Server-owned app metadata only, as the account service's admin actions.
   if(user.app_metadata?.codevalanche_admin!==true) return respond({error:'Administrator required'},403);
   const days=topDays(body.days);
   return respond({days,errors:checked(await service.rpc('codevalanche_error_top',{p_days:days}))});
  }
  const rows=batchRows(body);
  if(!rows) return respond({error:'Invalid reports'},400);
  if(!checked(await service.rpc('codevalanche_rate_limit',{p_bucket:'error-reports:all',p_limit:GLOBAL_PER_MINUTE}))) return respond({error:'Too many requests'},429);
  checked(await service.from('codevalanche_error_reports').insert(rows));
  // Retention without a scheduler: about one request in a hundred also purges rows past 90 days.
  if(Math.random()<0.01) await service.rpc('codevalanche_error_reports_purge');
  return respond({ok:true,accepted:rows.length},201);
 } catch { return respond({error:'Service unavailable'},503); }
});
