import { performance } from 'node:perf_hooks';
import { AccountActivityQueue } from '../../lib/codevalanche/session/codevalancheAccountActivityQueue.ts';

const uuid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const event=(n,actor,now)=>({eventId:uuid(n),installationId:uuid(actor+1),eventName:'app_opened',occurredAt:new Date(now).toISOString(),appVersion:'0.0.0-fixture'});
function distribution(values) {
  const sorted=[...values].sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.max(0,Math.ceil(sorted.length*p)-1)]??0;
  return {samples:sorted.length,p50:percentile(.5),p95:percentile(.95),p99:percentile(.99),max:sorted.at(-1)??0};
}

// No sockets, providers, server credentials, endpoint options or real profiles.
// This qualifies one existing client queue component, never central capacity.
export async function runAccountQueueQualification(options={}) {
  const identities=options.identities??1200,concurrency=options.concurrency??64;
  if(Object.keys(options).some(k=>!['identities','concurrency'].includes(k))||!Number.isInteger(identities)||identities<1||identities>10000||!Number.isInteger(concurrency)||concurrency<1||concurrency>256)throw Error('fixture_profile_invalid');
  const started=performance.now(),memoryBefore=process.memoryUsage();let peakRssBytes=memoryBefore.rss,peakHeapUsedBytes=memoryBefore.heapUsed;
  const sample=()=>{const m=process.memoryUsage();peakRssBytes=Math.max(peakRssBytes,m.rss);peakHeapUsedBytes=Math.max(peakHeapUsedBytes,m.heapUsed);};
  const counts={distinctActors:identities,distinctInstallations:identities,acceptedEvents:0,deliveredEvents:0,duplicateRefusals:0,queueLimitRefusals:0,crossActorDeliveries:0,expiredDeliveries:0,oldActorAcknowledgements:0,sendsBeforeRetryWindow:0,offlineAttempts:0,retryAttemptsAtFirstWindow:0,maxQueueDepth:0,maxFlushBatch:0};
  let now=Date.parse('2026-10-15T00:00:00Z');
  const actors=Array.from({length:identities},(_,actor)=>{
    const queue=new AccountActivityQueue(()=>now),scope=`fixture-actor-${actor}/session/consent1/profile`;
    for(let j=0;j<100;j++)if(queue.enqueue(scope,event(actor*1000+j+1,actor,now)))counts.acceptedEvents++;
    if(!queue.enqueue(scope,event(actor*1000+1,actor,now)))counts.duplicateRefusals++;
    if(!queue.enqueue(scope,event(actor*1000+101,actor,now)))counts.queueLimitRefusals++;
    counts.maxQueueDepth=Math.max(counts.maxQueueDepth,queue.size);
    return {queue,scope,actor};
  });sample();
  const flushLatencies=[],actorLatencies=[];let cursor=0;
  await Promise.all(Array.from({length:Math.min(concurrency,identities)},async()=>{
    for(;;){const index=cursor++;if(index>=actors.length)break;const {queue,scope,actor}=actors[index];const actorStart=performance.now();
      const received=new Set();
      while(queue.size){const at=performance.now();const ack=await queue.flush(scope,async item=>{
        if(item.installationId!==uuid(actor+1))counts.crossActorDeliveries++;
        if(received.has(item.eventId))throw Error('fixture_duplicate_effect');received.add(item.eventId);counts.deliveredEvents++;return true;
      },()=>true);flushLatencies.push(performance.now()-at);counts.maxFlushBatch=Math.max(counts.maxFlushBatch,ack.size);if(!ack.size)throw Error('fixture_flush_no_progress');}
      actorLatencies.push(performance.now()-actorStart);sample();
    }
  }));
  const deliveryDurationMs=performance.now()-started;
  // Outage on every actor: measure the actual retry contract; no fake jitter.
  for(const {queue,scope,actor} of actors)queue.enqueue(scope,event(actor*1000+102,actor,now));
  await Promise.all(actors.map(({queue,scope})=>queue.flush(scope,async()=>{counts.offlineAttempts++;throw Error('fixture_offline');},()=>true)));
  await Promise.all(actors.map(({queue,scope})=>queue.flush(scope,async()=>{counts.sendsBeforeRetryWindow++;return true;},()=>true)));
  now+=1000;
  await Promise.all(actors.map(({queue,scope})=>queue.flush(scope,async()=>{counts.retryAttemptsAtFirstWindow++;return true;},()=>true)));
  for(const {queue,scope,actor} of actors)queue.enqueue(scope,event(actor*1000+103,actor,now));
  now+=86_400_001;
  await Promise.all(actors.map(({queue,scope})=>queue.flush(scope,async()=>{counts.expiredDeliveries++;return true;},()=>true)));
  // A late ACK cannot project actor A into actor B after a scope change.
  for(const {queue,scope,actor} of actors){
    queue.enqueue(scope,event(actor*1000+104,actor,now));let release;
    const held=new Promise(resolve=>{release=resolve;});
    const pending=queue.flush(scope,()=>held,()=>true);await Promise.resolve();
    const next=scope+'/different-actor';queue.enqueue(next,event(actor*1000+105,actor,now));release(true);
    counts.oldActorAcknowledgements+=(await pending).size;
    queue.clear();
  }sample();
  const durationMs=performance.now()-started;
  return {schema:'codevalanche.account-queue-capacity.v1',capturedAt:new Date().toISOString(),evidenceLevel:'local-product-queue-fixture',productionCapacityQualified:false,
    profile:{identities,concurrency,accountsPerInstallation:1,eventsPerIdentity:100,networkRequests:0,clock:'synthetic for backoff/retention; real monotonic for latency',limits:{queue:100,flushBatch:8,retentionMs:86_400_000,deliveredDedupEntries:1000},proposedTargets:{flushP95Ms:250,rssGrowthBytes:268435456},targetStatus:'local acceptance objectives, not a production SLO'},
    counts,durationMs,deliveryDurationMs,eventThroughputPerSecond:counts.deliveredEvents/(deliveryDurationMs/1000),latencyMs:{flush:distribution(flushLatencies),actorDrain:distribution(actorLatencies)},
    memory:{before:memoryBefore,after:process.memoryUsage(),peakRssBytes,peakHeapUsedBytes,peakRssGrowthBytes:peakRssBytes-memoryBefore.rss,sampling:'at allocation and actor completion; not an OS continuous peak'},
    findings:[{code:'SYNCHRONIZED_RETRY_WINDOW',measuredAttempts:counts.retryAttemptsAtFirstWindow,windowMs:1000,scope:'Existing client queue uses deterministic backoff. Scheduler/network jitter and server rate limits remain unqualified.'}],
    unqualified:['server authentication/refresh','tenant authorization in deployed backend','server rate limiting','relay connections/revocation','persistent queue crash recovery','central DB/storage/retention','distribution download surge','soak duration','provider quotas/cost','backup/restore of production state'],
    networkOrProductionEffects:false};
}
