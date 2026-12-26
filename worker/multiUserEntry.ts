import legacy from './structureEntry';
import {serveLosslessMap} from './losslessMapAssets';
import { ApiError,json,seconds,stamp,type IdentityEnv } from './multiUser/common';
import { authenticate,authRoute,verifyOrigin } from './multiUser/auth';
import { runBackups,type BackupEnv } from './backup';
import { socialRoute } from './multiUser/social';
import { adminRoute,observedAiCost } from './multiUser/admin';
import { aiRoute,creditRead,publicAiResponse,quote,reserve,saveOperationResponse,reconcileOperation,stopWaitingForWineResearch,wineTargets,settle,type CreditOperation } from './multiUser/credits';
import { withinLimits,type RequestLimitEnv } from './multiUser/requestLimits';
import { allowanceMessage,memberActionForRequest,memberAiAccess,memberAiActionAccess,reserveMemberAiAllowance } from './multiUser/memberAccess';
import { providerAuthorization } from './multiUser/provider';
import { claimDelivery,durableQueue,finishDelivery,flushOutbox,isQueueCleanup,maintainJobs,maintainOperation,markUncertain,type JobEnvelope } from './multiUser/jobs';
import { meteredBucket } from './multiUser/storage';
import { adoptFriendResearch,assembleDeepSearch,loadWineResearchCache,RESEARCH_EDITION_COLUMNS } from '../src/lib/research/cache';
import type { AiRateEnv } from '../src/lib/usage/rates';
import { processRolloutJob,recoverRollouts,rolloutRoute,type RolloutQueueJob } from './multiUser/rollout';
import { LWIN_AI_LEASE_SECONDS } from './multiUser/lwinRepair';
import { reusableProducer } from '../src/lib/research/sharedProducer';
import { getProducerCuveeCatalogState } from '../src/lib/cuvees/catalogLinks';
import type { CatalogPresentationLike } from '../src/lib/cuvees/catalogPresentation';
import { isDeepSearchComplete } from '../src/lib/research/completeness';
import { readVintageWindow,type VintageSubject } from '../src/lib/maturity/vintageWindow';
import { getWineResearchRun } from '../src/lib/research/backgroundJobs';
import { WINE_RESEARCH_RECOVERY_MS } from '../src/lib/research/recoveryPolicy';
import { batchSubmitRoute,champagneExtractionRoute } from '../src/lib/ai/reservedRoutes';

/** Minimum gap between two explicit Deep Search recovery checks of one operation. */
const RESEARCH_CHECK_COOLDOWN_SECONDS=15;
export type MultiUserEnv=Parameters<typeof legacy.fetch>[1]&IdentityEnv&AiRateEnv&RequestLimitEnv;
type Batch=Parameters<typeof legacy.queue>[0];
function revalidated(response:Response){const headers=new Headers(response.headers);headers.set('Cache-Control','private, no-store');headers.set('Vary','Cookie');headers.set('X-Content-Type-Options','nosniff');return new Response(response.body,{status:response.status,headers})}
// The member is already verified by `authenticate`. Their id travels to the inner
// routes on the environment object (VERIFIED_MEMBER_ID, set where `scoped` is
// built), so the forwarded request carries no credential of any kind: the
// browser's cookie and any Authorization header it sent are both dropped.
function internalRequest(request:Request){
 const headers=new Headers(request.headers);headers.delete('Authorization');headers.delete('Cookie');return new Request(request,{headers});
}
export default {
 async fetch(request:Request,env:MultiUserEnv,ctx:ExecutionContext):Promise<Response>{
  const path=new URL(request.url).pathname;
  if(path.startsWith('/maps/lossless/'))return serveLosslessMap(request,env.ASSETS);
  if(!path.startsWith('/api/'))return env.ASSETS.fetch(request);
  try{
   const auth=await authRoute(request,env);if(auth)return auth;
   const member=await authenticate(request,env);verifyOrigin(request,env);
   await withinLimits(request,env,member);
   if(member.role!=='owner'&&/^\/api\/wines\/[^/]+\/(reference-preview|reference-review|reference-suggestion|producer-name-review)$/.test(path))throw new ApiError(403,'Owner access required');
   if(request.headers.has('X-WineLog-Account')&&request.headers.get('X-WineLog-Account')!==member.id)throw new ApiError(409,'Account changed; reload this page');
   // Every provider request still carries an operation context for idempotency,
   // cost accounting and budget holds. During the pilot members are not charged
   // WineLog credits: each user-facing action is either included for everyone or
   // consumes a successful-run allowance configured by the owner.
   const unpriced=providerAuthorization(member.role,`${path} has no member AI policy, so it cannot reach a provider.`);
   const scoped={...env,VERIFIED_MEMBER_ID:member.id,CREDIT_CONTEXT:unpriced,WINE_IMAGES:meteredBucket(env.WINE_IMAGES,env.DB,member.id,{skipMemberLimit:member.role==='owner'}),RESEARCH_QUEUE:durableQueue(env.RESEARCH_QUEUE,env.DB)};
   if(path==='/api/credits'&&request.method==='GET'){
    const wallet=await env.DB.prepare('SELECT balance,reserved,balance-reserved AS available FROM credit_wallets WHERE user_id=?').bind(member.id).first()??{balance:0,reserved:0,available:0};
    if(member.role==='owner')return json({...wallet,actionAccess:null,sponsoredAi:true});
    return json({...wallet,actionAccess:await memberAiAccess(env.DB,member.id),sponsoredAi:true});
   }
   const direct=await creditRead(request,env,member)??await rolloutRoute(request,env,member)??await adminRoute(request,env,member)??await socialRoute(request,env,member,ctx);if(direct)return direct;
   // A batch asks for its run only when every photo is in. Without a run left, say so before any upload.
   if(path==='/api/batch-recognition/sessions'&&request.method==='POST'&&member.role==='member'){
    const access=await memberAiActionAccess(env.DB,member.id,'scan_batch');
    if(access.accessMode==='allowance'&&!access.remaining)throw new ApiError(429,allowanceMessage(access));
   }
   if(path==='/api/credits/quotes'&&request.method==='POST'){
    const url=new URL(request.url),target=url.searchParams.get('path')||'';if(!target.startsWith('/api/')||target.includes('?')||!aiRoute(target,'POST'))throw new ApiError(400,'Invalid quote target');
    const original=new Request(new URL(target,env.APP_URL),request),quoted=await quote(original,env,member);
    if(member.role==='member'&&quoted.units.length){
     const action=memberActionForRequest(original);if(!action)throw new ApiError(503,'This AI action has no member access policy');
     const access=await memberAiActionAccess(env.DB,member.id,action);
     if(access.accessMode==='allowance'&&!access.remaining)throw new ApiError(429,allowanceMessage(access));
     return json({...quoted,access:access.accessMode==='included'?'included':'action_allowance',actionAccess:access});
    }
    return json({...quoted,access:member.role==='owner'?'owner':'reused'});
   }
   if(aiRoute(path,request.method)){
    const observed=member.role==='owner'?undefined:await observedAiCost(env.DB,env);
    const {operation,existing,joined}=await reserve(request,env,member,observed),operationUnits=JSON.parse(operation.units_json) as Array<{action:string;targetId?:string;scope?:string;parentOperationId?:string}>;
    // A Batch Scan retry joins the submission still holding the batch's
    // reservation, and runs its recovery under that same operation: the retry
    // is not reserved, charged or counted against an allowance a second time.
    if(joined&&batchSubmitRoute(path)){
     const recovery=await legacy.fetch(internalRequest(request),{...scoped,CREDIT_CONTEXT:{db:env.DB,operationId:operation.id,namespace:'http'},RESEARCH_QUEUE:durableQueue(env.RESEARCH_QUEUE,env.DB,operation.id)},ctx);
     ctx.waitUntil(flushOutbox(env.DB,env.RESEARCH_QUEUE));
     return json(publicAiResponse(path,await recovery.json().catch(()=>({error:'Could not retry this batch'})) as Record<string,unknown>,operation),recovery.status);
    }
    // Replays observe the original operation. They cannot reserve a new slot
    // after its failure released the original allowance.
    if(existing)return operation.response_json?json(publicAiResponse(path,JSON.parse(operation.response_json) as Record<string,unknown>,operation),operation.response_status??202):json({accepted:true,creditOperationId:operation.id,status:operation.status},202);
    if(member.role==='member'&&operationUnits.length){
     const action=memberActionForRequest(request);if(!action){if(!existing)await settle(env.DB,operation,0,{body:{error:'This AI action has no member access policy'},status:503},false);throw new ApiError(503,'This AI action has no member access policy')}
     // A tasting-sheet continuation is part of the same successful user-facing
     // run as its parent page, just as it was zero-credit before this policy.
     const continuation=action==='scan_sheet'&&operationUnits.every(unit=>Boolean(unit.parentOperationId));
     if(!continuation){
      const claim=await reserveMemberAiAllowance(env.DB,member.id,operation.id,action);
      if(!claim.allowed){const message=allowanceMessage(claim.access);if(!existing)await settle(env.DB,operation,0,{body:{error:message},status:429},false);throw new ApiError(429,message)}
     }
    }
    const following=await env.DB.prepare('SELECT operation_id FROM research_followers WHERE operation_id=?').bind(operation.id).first();
    if(following){await env.DB.prepare("UPDATE credit_operations SET status='running',response_json=?,response_status=202,updated_at=? WHERE id=?").bind(JSON.stringify({accepted:true,waitingForFriend:true}),stamp(),operation.id).run();return json({accepted:true,waitingForFriend:true,creditOperationId:operation.id},202)}
    // Zero reserved credits no longer means "cached": included/allowed work is
    // deliberately zero-credit too. Only an operation with no units represents
    // work that became reusable/cached between quote and execution.
    if(operationUnits.length===0){
     if(path.endsWith('/deep-search')){await settle(env.DB,operation,0,{body:{cached:true},status:200});return json({cached:true,creditOperationId:operation.id})}
     const cachedProducer=path.match(/^\/api\/producers\/([^/]+)\/research$/);
     if(cachedProducer){const producer=await reusableProducer(env.DB,member.id,cachedProducer[1]);if(producer){const result={cached:true};await settle(env.DB,operation,0,{body:result,status:200});return json({...result,creditOperationId:operation.id})}}
     if(path==='/api/maturity/vintage'){const window=await readVintageWindow(env.DB,member.id,await request.clone().json() as VintageSubject,true);if(window){await settle(env.DB,operation,0,{body:{cached:true},status:200});return json({cached:true,window,creditOperationId:operation.id})}}
     if(cachedProducer||path==='/api/maturity/vintage'){await settle(env.DB,operation,0);throw new ApiError(409,'Research access changed; request a new quote')}
    }
    const executionEnv={...scoped,CREDIT_CONTEXT:{db:env.DB,operationId:operation.id,namespace:'http'},CREDIT_PRODUCER_IDS:operationUnits.flatMap(u=>(u.action==='producer_research'||u.action==='producer_profile')&&u.targetId?[u.targetId]:[]),CREDIT_RESEARCH_SCOPES:operationUnits.flatMap(u=>u.scope?[u.scope]:[]),RESEARCH_QUEUE:durableQueue(env.RESEARCH_QUEUE,env.DB,operation.id)};
    try{
     const started=await env.DB.prepare("UPDATE credit_operations SET status='running',updated_at=? WHERE id=? AND status='reserved'").bind(stamp(),operation.id).run();
     if(!started.meta.changes)throw new ApiError(409,'Reservation is no longer available');
     // Build the internal request only after quote validation, fingerprinting,
     // unit planning and allowance reservation have finished reading clones of
     // the public request body. In Cloudflare Workers, constructing Request from
     // the original first can lock its ReadableStream and make those later
     // request.clone() calls throw.
     const forwarded=internalRequest(request);
     const response=await legacy.fetch(forwarded,executionEnv,ctx),data=await saveOperationResponse(env.DB,operation,response);
     ctx.waitUntil(flushOutbox(env.DB,env.RESEARCH_QUEUE));
     return json(publicAiResponse(path,data,operation),response.status);
    }catch(error){await markUncertain(env.DB,operation.id);throw error}
   }
   if(request.method==='POST'&&/^\/api\/wines\/[^/]+\/deep-search-cancel$/.test(path)){
    const body=await request.clone().json().catch(()=>null) as {confirmation?:string;requestId?:string}|null;
    if(body?.confirmation==='STOP_WAITING_DEEP_SEARCH'){
     if(typeof body.requestId!=='string'||!body.requestId)throw new ApiError(400,'Research request ID required');
     const op=await env.DB.prepare('SELECT * FROM credit_operations WHERE user_id=? AND path=? AND (run_id=? OR id=?) ORDER BY created_at DESC,rowid DESC LIMIT 1')
      .bind(member.id,path.replace(/-cancel$/,''),body.requestId,body.requestId).first<CreditOperation>();
     if(!op)throw new ApiError(404,'Research request not found');
     return json(await stopWaitingForWineResearch(env.DB,op));
    }
   }
   const forwarded=internalRequest(request);
   if(request.method==='GET'&&champagneExtractionRoute(path)){
    const op=await env.DB.prepare("SELECT * FROM credit_operations WHERE user_id=? AND path=? AND status IN ('reserved','running','review') LIMIT 1").bind(member.id,path).first<CreditOperation>();
    if(op)await reconcileOperation(env.DB,op);
   }
   const researchStatus=/^\/api\/wines\/[^/]+\/deep-search-status$/.test(path),checkingResearch=researchStatus&&request.method==='POST';
   const response=await legacy.fetch(checkingResearch?new Request(forwarded.url,{method:'GET',headers:forwarded.headers}):forwarded,scoped,ctx);
   if((response.ok||response.status===404)&&(request.method==='GET'||checkingResearch)&&researchStatus){
    let run=response.ok?await response.json() as {status:string;requestId:string;startedAt:string;message?:string|null}:null;
    const requested=new URL(request.url).searchParams.get('requestId')??'';
    let op=await env.DB.prepare(`SELECT * FROM credit_operations WHERE user_id=? AND path=?
     AND (?='' OR run_id=? OR id=?) ORDER BY created_at DESC,rowid DESC LIMIT 1`)
     .bind(member.id,path.replace(/-status$/,''),requested,requested,requested).first<CreditOperation>();
    // Explicit checks run the same bounded recovery as cron for this operation,
    // at most once per cooldown; a check inside it just reads the fresh state.
    // Saved replies replay; uncertain provider sends remain blocked.
    if(checkingResearch&&op&&['reserved','running','review'].includes(op.status)
     &&(await env.DB.prepare('UPDATE credit_operations SET checked_at=? WHERE id=? AND coalesce(checked_at,0)<=?').bind(seconds(),op.id,seconds()-RESEARCH_CHECK_COOLDOWN_SECONDS).run()).meta.changes){
     await maintainOperation(env.DB,op);
     await flushOutbox(env.DB,env.RESEARCH_QUEUE,op.id);
     op=await env.DB.prepare('SELECT * FROM credit_operations WHERE id=? AND user_id=?').bind(op.id,member.id).first<CreditOperation>();
     if(op?.run_id)run=await getWineResearchRun(env.DB,member.id,path.split('/')[3],op.run_id)??run;
    }
    const active=Boolean(op&&['reserved','running','review'].includes(op.status));
    // Followers and interrupted HTTP starts have an operation but no run row.
    // Restore them from the same durable operation used for submission/replay.
    if(op&&!op.run_id&&(!run||op.created_at>=run.startedAt)){
     const following=active&&Boolean(await env.DB.prepare('SELECT operation_id FROM research_followers WHERE operation_id=?').bind(op.id).first());
     const status=op.status==='review'?'failed':active?'running':op.status;
     run={requestId:op.id,status,startedAt:op.created_at,...{wineId:path.split('/')[3],stage:status==='running'?'queued':status,refresh:'none',attempt:0,updatedAt:op.updated_at,completedAt:active?null:op.updated_at,durationMs:null,waitingForFriend:following,creditOperationId:op.id}};
    }
    if(!run)return response;
    const linked=op&&(op.run_id===run.requestId||op.id===run.requestId),held=run.status==='failed'&&linked&&active;
    const outcome=linked&&op?.response_json?(JSON.parse(op.response_json) as {outcome?:string}).outcome:undefined;
    const message=member.role==='owner'?run.message:run.status==='failed'
     ?outcome==='uncertain'?'WineLog could not confirm the research outcome. Any saved research is kept.':held?'WineLog is checking the previous research outcome. Any saved research is kept.':'Deep Search did not complete. Any saved research is kept.'
     :run.status==='complete'?'Deep Search complete.':'WineLog is researching this wine in the background.';
    const recoveryDeadline=held&&op?new Date(Date.parse(op.created_at)+WINE_RESEARCH_RECOVERY_MS).toISOString():undefined;
    return json({...run,message,outcome,retryBlocked:Boolean(held),recoveryDeadline});
   }
   const producerMatch=path.match(/^\/api\/producers\/([^/]+)$/);
   if(response.ok&&request.method==='GET'&&producerMatch){
    const shared=await reusableProducer(env.DB,member.id,producerMatch[1]);
    if(shared){
     const body=await response.json() as Record<string,unknown>,detail:Record<string,unknown>={...body,...shared};
     // A reusable profile can have no researched range. Keep the imported range
     // already assembled by the owner-authorized producer route in that case.
     if(body.catalogSource==='lwin'){
      const range='catalog' in shared?shared.catalog:undefined;
      if(Array.isArray(range)&&range.length)detail.catalogSource='research';
      else detail.catalog=body.catalog;
     }
     // A friend's range replaced the one the inner route built link targets
     // from. Rebuild them from the range now on the page, or none of its wines
     // has an identity to link a tasting to.
     if(Array.isArray(detail.catalog)&&detail.catalog.length&&detail.catalog!==body.catalog&&!body.sharedOnly&&Array.isArray(body.tastedWines)&&Array.isArray(body.aliases)){
      try{
       const tasted=body.tastedWines as Array<{id:string;cuveeId:string|null;vintage:number|null;shared?:boolean}>;
       const state=await getProducerCuveeCatalogState(env.DB,member.id,producerMatch[1],{aliases:body.aliases as string[],wines:tasted.filter(wine=>!wine.shared).map(wine=>({id:wine.id,cuvee_id:wine.cuveeId,vintage:wine.vintage})),displayCatalog:detail.catalog as CatalogPresentationLike[]});
       detail.catalogCuvees=state.catalogCuvees;detail.cuveeCatalogLinks=state.cuveeCatalogLinks;
       detail.tastedWines=tasted.map(wine=>wine.shared?wine:{...wine,catalogCuveeId:state.wineCatalogTargets[wine.id]??null});
      }catch(e){console.error(JSON.stringify({event:'producer-shared-range-identities-failed',producerId:producerMatch[1],error:(e as Error).message}))}
     }
     return json(detail);
    }
   }
   if(response.ok&&request.method==='GET'&&path==='/api/maturity/vintage'){
    const params=Object.fromEntries(new URL(request.url).searchParams),subject={...params,vintage:Number(params.vintage)};
    const window=await readVintageWindow(env.DB,member.id,subject,true);return json({window});
   }
   const wineMatch=path.match(/^\/api\/wines\/([^/]+)$/);
   if(response.ok&&request.method==='GET'&&wineMatch){
    // Only the columns that build a cache key. SELECT * pulled deep_search_json
    // - a multi-kilobyte snapshot - on every wine view, to read nine fields.
    const row=await env.DB.prepare(`SELECT producer,producer_id,cuvee_id,wine_name,vintage,country,region,appellation,wine_style,research_complete,${RESEARCH_EDITION_COLUMNS} FROM wines w WHERE w.owner_id=? AND w.id=?`).bind(member.id,wineMatch[1]).first<Record<string,unknown>>();
    if(row){const data=await response.json() as Record<string,unknown>,targets=wineTargets(row),cache=await loadWineResearchCache(env.DB,member.id,targets,true,data.deepSearch);
     // Showing a friend's research is what makes it the reader's own, so the
     // next view is an indexed lookup and unfriending cannot take it back.
     ctx.waitUntil(adoptFriendResearch(env.DB,member.id,cache));
     const deepSearch=cache.size?assembleDeepSearch(cache,targets):null;
     // Research shared by other wines or friends can complete this one without a
     // new run; keep the journal's Deep Search mark in step with what is shown.
     const complete=isDeepSearchComplete(deepSearch,typeof row.vintage==='number'?row.vintage:null)?1:0;
     if(complete!==Number(row.research_complete))ctx.waitUntil(env.DB.prepare('UPDATE wines SET research_complete=? WHERE owner_id=? AND id=? AND research_complete<>?').bind(complete,member.id,wineMatch[1],complete).run().catch(()=>undefined));
     return json({...data,deepSearch})}
   }
   // A Champagne status read may safely revive polling of an existing native
   // batch. Dispatch that outbox message too, without reserving another action.
   if(request.method!=='GET'||champagneExtractionRoute(path))ctx.waitUntil(flushOutbox(env.DB,env.RESEARCH_QUEUE));
   return revalidated(response);
  }catch(error){
   if(error instanceof ApiError)return json({error:error.message},error.status);
   console.error(JSON.stringify({event:'multi_user_request_failed',path,error:error instanceof Error?error.message:String(error)}));return json({error:'Request could not be completed'},500);
  }
 },
 async queue(batch:Batch,env:MultiUserEnv){
  for(const message of batch.messages){
   const raw=message.body as (typeof message.body&JobEnvelope)|RolloutQueueJob,id=('_outboxId' in raw&&raw._outboxId)||message.id;
   const lease=await claimDelivery(env.DB,id,raw.kind==='admin_rollout'&&(raw.rollout==='lwin_ai'||raw.rollout==='translate')?LWIN_AI_LEASE_SECONDS:undefined);
   if(!lease){const done=await env.DB.prepare('SELECT done FROM queue_deliveries WHERE id=?').bind(id).first<{done:number}>();if(done?.done)message.ack();else message.retry({delaySeconds:60});continue}
   let retried=false,acknowledged=false;
   try{
    const cleanup=isQueueCleanup(raw as JobEnvelope);
    // Disabling an account prevents AI work, but must not strand its temporary photos.
    const member=await env.DB.prepare("SELECT id,role FROM app_users WHERE id=? AND (status='active' OR ?=1)").bind(raw.owner||'',cleanup?1:0).first<{id:string;role:string}>();
    if(!member){message.retry({delaySeconds:300});retried=true;continue}
    if(raw.kind==='admin_rollout'){
     if(member.role!=='owner'){acknowledged=true;continue}
     const rolloutEnv={...env,CREDIT_CONTEXT:providerAuthorization('owner',`Admin ${raw.rollout} rollout`)};
     const result=await processRolloutJob(rolloutEnv,raw.rollout,raw);
     if(result.busy||('retryAfterSeconds' in result&&result.retryAfterSeconds)){retried=true;message.retry({delaySeconds:'retryAfterSeconds' in result?result.retryAfterSeconds:60})}else acknowledged=true;continue;
    }
    const job=raw as typeof message.body&JobEnvelope;
    const op=job._creditOperationId?await env.DB.prepare('SELECT * FROM credit_operations WHERE id=? AND user_id=?').bind(job._creditOperationId,job.owner!).first<CreditOperation>():null;
    if(!cleanup&&(!op||!['reserved','running','review'].includes(op.status))){acknowledged=true;continue}
    let namespace='queue';
    if(op?.path==='/api/producers/research-batch'&&job.producerId){
     // In-flight legacy receipts were hashed with 'queue'; keep that identity.
     const legacy=await env.DB.prepare("SELECT 1 FROM provider_operations WHERE operation_id=? AND namespace='' LIMIT 1").bind(op.id).first();
     if(!legacy)namespace=`queue:producer:${job.producerId}`;
    }
    const scoped={...env,CREDIT_CONTEXT:cleanup?{deny:true as const,reason:'Cleanup jobs cannot invoke AI providers.'}:op?{db:env.DB,operationId:op.id,namespace}:providerAuthorization(member.role,`${job.kind??'This job'} reached the provider without a credit operation.`),CREDIT_RESEARCH_SCOPES:op?JSON.parse(op.units_json).flatMap((u:{scope?:string})=>u.scope?[u.scope]:[]):[],WINE_IMAGES:meteredBucket(env.WINE_IMAGES,env.DB,job.owner!,{skipMemberLimit:member.role==='owner'}),RESEARCH_QUEUE:durableQueue(env.RESEARCH_QUEUE,env.DB,op?.id)};
    // An inner consumer only requests acknowledgement. Cloudflare's first
    // ack/retry decision wins, so acknowledging before settlement would make
    // the catch block's retry ineffective if reconciliation failed.
    const wrapped={id:message.id,timestamp:message.timestamp,body:message.body,attempts:message.attempts,ack:()=>{acknowledged=true},retry:(options?:QueueRetryOptions)=>{retried=true;message.retry(options)}};
    await legacy.queue({queue:batch.queue,metadata:batch.metadata,messages:[wrapped],ackAll:()=>{acknowledged=true},retryAll:(options?:QueueRetryOptions)=>{retried=true;message.retry(options)}},scoped);
    if(op)await reconcileOperation(env.DB,op);
   }catch(error){retried=true;message.retry();console.error(JSON.stringify({event:'multi_user_queue_failed',id,error:String(error)}))}
   finally{const finished=await finishDelivery(env.DB,id,retried,lease);if(acknowledged&&!retried){if(finished)message.ack();else message.retry({delaySeconds:60})}}
  }
  await flushOutbox(env.DB,env.RESEARCH_QUEUE);
 },
 async scheduled(_event:ScheduledController,env:MultiUserEnv){await maintainJobs(env.DB,env.RESEARCH_QUEUE,env.WINE_IMAGES);await recoverRollouts(env);await runBackups(env as MultiUserEnv&BackupEnv);await env.DB.prepare("INSERT INTO rollout_state(name,value) VALUES('last_maintenance',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").bind(stamp()).run()}
};
