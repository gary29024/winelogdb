import { ApiError,guestShares,type PilotSettings } from './common';
import { GUEST_IDS_SQL } from './guests';

const errors={
 quote_used:[409,'This AI quote was already used. Request a new quote before starting different work.'],
 active_operation:[409,'This request already has AI work in progress. Check its status before retrying.'],
 own_research:[409,'Another research request in your account is working on the same producer, wine or vintage. Wait for it to finish, then retry to reuse its results.'],
 held_research:[409,'A previous research request for this producer, wine or vintage has an unconfirmed provider outcome. Check the original request’s status before retrying; saved results can be recovered without another paid search.'],
 friend_research:[409,'A friend is researching part of this request. Their result will be reused when it finishes; request a new quote then.'],
 continuation_used:[409,'This sheet continuation was already submitted. Check the existing scan before retrying.'],
 credits:[402,'Insufficient available credits. Review your credit balance before retrying; no work was submitted.'],
 concurrency:[429,'The app’s simultaneous AI action limit has been reached. Wait for active work to finish or ask the owner to review held operations; no work was submitted.'],
 daily:[429,'The app’s daily AI operation limit has been reached. Retry after 00:00 UTC or ask the owner to raise the limit; no work was submitted.'],
 budget:[503,'The monthly AI budget cannot cover this request and outstanding work. Ask the owner to review the budget; no work was submitted.'],
 // For guests (./guests.ts), who share their own part. They have never heard of an owner, so none of these name one.
 guest_closed:[403,'WineLog’s AI isn’t open to your account yet. You can still add wines by hand.'],
 guest_own_concurrency:[429,'You already have AI work in progress. Wait for it to finish, then try again.'],
 guest_concurrency:[429,'Others are using WineLog’s AI right now. Please try again in a few minutes.'],
 guest_own_daily:[429,'You’ve used a lot of AI today. Please continue tomorrow. You can still add wines by hand.'],
 guest_daily:[429,'WineLog’s AI has reached its limit for today. Please continue tomorrow. You can still add wines by hand.'],
 guest_budget:[503,'WineLog’s AI has reached its limit for this month, and starts again on the 1st. You can still add wines by hand.'],
} as const;
export type AdmissionReason=keyof typeof errors;
export function admissionError(reason:AdmissionReason){const [status,message]=errors[reason];return new ApiError(status,message)}

/**
 * What the units of one action may cost at most, held against the month until
 * they are done. The owner's amount has to cover the largest unit, a producer's
 * whole range. Reading one photo costs at most about ten cents, a second look by
 * the stronger model included; holding the full amount for every photo refused a
 * batch of 26 photos on a budget of US$25, and kept everyone else out meanwhile.
 */
const PHOTO_HOLD_USD=0.1,READS_A_PHOTO=new Set(['scan_single','scan_batch','scan_group','scan_sheet','champagne_extraction']);
export function unitsHoldUsd(units:Array<{action:string}>,config:Pick<PilotSettings,'aiUnitBudgetUsd'>|null){
 if(!config)return 0;
 return units.reduce((sum,unit)=>sum+(READS_A_PHOTO.has(unit.action)?Math.min(PHOTO_HOLD_USD,config.aiUnitBudgetUsd):config.aiUnitBudgetUsd),0);
}

/** Provider cost so far this month: everyone's, and the guests' part of it. */
export type ObservedCost={usd:number;guestUsd:number};

/** The same predicate admits work and explains a refusal inside one D1 batch. */
export function aiAdmission(input:{user:string;path:string;quoteId:string;lockKeys:string[];parents:string[];units:number;total:number;now:string;holdUsd:number;observed:ObservedCost;config:PilotSettings|null;guest:boolean}){
 const {user,path,quoteId,lockKeys,parents,units,total,now,holdUsd,observed,config,guest}=input;
 const clauses:string[]=[],binds:(string|number)[]=[];
 const when=(condition:string,values:(string|number)[],reason:AdmissionReason)=>{clauses.push(`WHEN ${condition} THEN '${reason}'`);binds.push(...values)};
 when('EXISTS(SELECT 1 FROM credit_operations WHERE quote_id=?)',[quoteId],'quote_used');
 if(path!=='/api/recognition'&&path!=='/api/maturity/vintage'&&!path.endsWith('/sheet/parse')){
  when("EXISTS(SELECT 1 FROM credit_operations WHERE user_id=? AND path=? AND status IN ('reserved','running','review'))",[user,path],'active_operation');
 }
 if(units&&lockKeys.length){
  when("EXISTS(SELECT 1 FROM research_work w JOIN credit_operations o ON o.id=w.operation_id WHERE w.owner_id=? AND o.status='review' AND w.subject_key IN (SELECT value FROM json_each(?)))",[user,JSON.stringify(lockKeys)],'held_research');
  when("EXISTS(SELECT 1 FROM research_work w JOIN credit_operations o ON o.id=w.operation_id WHERE w.owner_id=? AND o.status IN ('reserved','running') AND w.subject_key IN (SELECT value FROM json_each(?)))",[user,JSON.stringify(lockKeys)],'own_research');
  when("EXISTS(SELECT 1 FROM research_work w JOIN credit_operations o ON o.id=w.operation_id JOIN friendships f ON f.friend_id=w.owner_id AND f.user_id=? WHERE o.status IN ('reserved','running','review') AND w.subject_key IN (SELECT value FROM json_each(?)))",[user,JSON.stringify(lockKeys)],'friend_research');
 }
 if(parents.length)when('EXISTS(SELECT 1 FROM sheet_continuations WHERE parent_operation_id IN (SELECT value FROM json_each(?)))',[JSON.stringify(parents)],'continuation_used');
 // null config is the authenticated owner's exemption. Keep identity, replay
 // and research locks, but do not impose member credits or deployment budgets.
 if(config){
  if(total>0)when('coalesce((SELECT balance-reserved FROM credit_wallets WHERE user_id=?),0)<?',[user,total],'credits');
  if(units){
   // Guests and everyone else are counted apart, so neither can keep the other
   // waiting. No guest gets more than half of what guests share.
   const day=now.slice(0,10),guests=`user_id IN (${GUEST_IDS_SQL})`,half=(amount:number)=>Math.ceil(amount/2);
   const open="(SELECT count(*) FROM credit_operations WHERE status IN ('reserved','running','review') AND units_json<>'[]' AND ",today="(SELECT count(*) FROM credit_operations WHERE created_at>=? AND units_json<>'[]' AND ";
   const held="coalesce((SELECT sum(budget_hold_usd) FROM credit_operations WHERE status IN ('reserved','running','review')";
   if(guest){
    const share=guestShares(config);
    if(!share.guestAiConcurrency||!share.guestAiDailyOperations||!share.guestAiMonthlyBudgetUsd)when('1=1',[],'guest_closed');
    when(`${open}user_id=?)>=?`,[user,half(share.guestAiConcurrency)],'guest_own_concurrency');
    when(`${open}${guests})>=?`,[share.guestAiConcurrency],'guest_concurrency');
    when(`${today}user_id=?)>=?`,[day,user,half(share.guestAiDailyOperations)],'guest_own_daily');
    when(`${today}${guests})>=?`,[day,share.guestAiDailyOperations],'guest_daily');
    when(`${held} AND ${guests}),0)+?+?>?`,[holdUsd,observed.guestUsd,share.guestAiMonthlyBudgetUsd],'guest_budget');
    when(`${held}),0)+?+?>?`,[holdUsd,observed.usd,config.aiMonthlyBudgetUsd],'guest_budget');
   }else{
    when(`${open}NOT ${guests})>=?`,[config.aiConcurrency],'concurrency');
    when(`${today}NOT ${guests})>=?`,[day,config.aiDailyOperations],'daily');
    when(`${held}),0)+?+?>?`,[holdUsd,observed.usd,config.aiMonthlyBudgetUsd],'budget');
   }
  }
 }
 return {sql:`CASE ${clauses.join('\n')} ELSE NULL END`,binds};
}
