'use strict';
const Schema = require('steam-user/protobufs/generated/_load.js');
const EMsg = require('steam-user/enums/EMsg');
const { requestSnapshot, parseSnapshot, noteAchievementWrites } = require('./steam-protocol');
// CRC que devuelve Steam tras cada escritura; reusar el viejo hace que rechace la siguiente como desactualizada.
const nextCrc=(res,fallback)=>uint(res?.crc_stats)&&Number(res.crc_stats)!==0?res.crc_stats:fallback;
const { appId } = require('./core');
const { uint } = require('./achievement-compatibility');
const {revision,sharedPreview}=require('./achievement-progress');
const {prepareChanges,verifyChanges}=require('./achievement-changes');
const fail = (message,status=409) => Object.assign(new Error(message),{status});
function prepare(snapshot,id,apiname,{allowProgress=false,expectedRevision}={}) {
  id=appId(id);
  if(typeof apiname!=='string'||!apiname||apiname.length>256) throw fail('Select one real Steam achievement identifier.');
  const view=parseSnapshot(snapshot,id);
  const matches=view.achievements.filter(a=>a.apiname===apiname);
  if(matches.length!==1) throw fail('The selected achievement could not be identified uniquely in Steam.');
  const target=matches[0];
  if(target.unlocked===true) return {target,view,payload:null};
  if(target.unlocked!==false) throw fail('Steam did not verify the initial achievement state.');
  if(allowProgress&&(!target.hasProgressDependency||!target.progressSupport?.canComplete))throw Object.assign(fail(target.progressSupport?.reason||'This achievement does not have supported progress.'),{diagnostic:{code:target.progressSupport?.code||'unsupported_progress'}});
  if(allowProgress&&expectedRevision!==undefined&&expectedRevision!==revision(snapshot,id,apiname))throw fail('Steam data changed after the progress preview. Review a fresh preview before confirming.');
  if(!target.compatibility.canUnlock&&!allowProgress) throw Object.assign(fail(target.compatibility.reason),{diagnostic:{code:target.compatibility.code,action:target.compatibility.action}});
  const entries=(snapshot.stats||[]).filter(s=>s.stat_id===target.statId);
  if(entries.length!==1 || !uint(entries[0].stat_value)) throw fail('Steam did not return a unique valid achievement bitmask.');
  if(!Object.hasOwn(snapshot,'crc_stats') || !uint(snapshot.crc_stats)) throw fail('Steam did not return a valid statistics CRC.');
  const mask=(1<<target.bitIndex)>>>0;
  const next=(entries[0].stat_value|mask)>>>0;
  if(((entries[0].stat_value^next)>>>0)!==mask) throw fail('The change would modify an unexpected achievement.');
  const stats=[{stat_id:target.statId,stat_value:next}],progressChanges=[];
  if(allowProgress){const p=target.progressSupport;progressChanges.push({statId:p.statId,statName:p.statName,before:p.before,after:p.after});if(p.before!==p.after)stats.push({stat_id:p.statId,stat_value:p.after>>>0});}
  return {target,view,progressChanges,revision:revision(snapshot,id,apiname),payload:{game_id:String(id),crc_stats:snapshot.crc_stats,explicit_reset:false,stats}};
}
function prepareShared(snapshot,id,apiname,{expectedRevision}={}) {
  id=appId(id);
  if(typeof apiname!=='string'||!apiname||apiname.length>256)throw fail('Select one real achievement identifier.');
  const review=sharedPreview(snapshot,id,apiname),view=parseSnapshot(snapshot,id),target=view.achievements.find(a=>a.apiname===apiname);
  if(!expectedRevision||review.revision!==expectedRevision)throw fail('Steam data changed or no reviewed revision was supplied. Review the shared counter again.');
  if(!review.completeImpact)throw fail('Every shared-counter effect must be known and unrestricted before writing.');
  const unlocks=review.effects.filter(e=>e.effect==='would_unlock');
  if(unlocks.length!==1||unlocks[0].apiname!==apiname)throw fail('Initial shared-counter support allows exactly one reviewed unlock. Multiple unlocks remain disabled.');
  if(!view.achievements.every(r=>review.effects.every(e=>e.apiname!==r.apiname)||r.compatibility?.status!=='insufficient_data'))throw fail('A related achievement has insufficient verified data.');
  const values=(snapshot.stats||[]).filter(s=>s.stat_id===target.statId);
  if(values.length!==1||!uint(values[0].stat_value)||!uint(snapshot.crc_stats))throw fail('Steam did not return a valid unique bitmask and statistics version.');
  const value=(values[0].stat_value|(1<<target.bitIndex))>>>0;
  const stats=[{stat_id:target.statId,stat_value:value}];
  if(review.counter.before!==review.counter.after)stats.push({stat_id:review.counter.statId,stat_value:review.counter.after>>>0});
  return {target,view,revision:review.revision,sharedEffects:review.effects,groupMembers:review.effects.filter(e=>e.unlocked===false).map(e=>e.apiname),progressChanges:[review.counter],payload:{game_id:String(id),crc_stats:snapshot.crc_stats,explicit_reset:false,stats}};
}
function prepareFloat(snapshot,id,apiname,{expectedRevision}={}) {
  id=appId(id);
  if(typeof apiname!=='string'||!apiname||apiname.length>256)throw fail('Select one real achievement identifier.');
  const view=parseSnapshot(snapshot,id),matches=view.achievements.filter(a=>a.apiname===apiname);
  const target=matches.length===1?matches[0]:null,p=target?.progressSupport;
  if(!target||target.unlocked!==false||p?.canPreviewFloat!==true||p.type!=='FLOAT')throw fail(p?.reason||'A unique, locked achievement with an exclusive writable decimal counter is required.');
  if(!view.verified||new Set((snapshot.stats||[]).map(s=>s.stat_id)).size!==snapshot.stats.length||!snapshot.stats.every(s=>Object.hasOwn(s,'stat_id')&&Object.hasOwn(s,'stat_value')&&uint(s.stat_id)&&uint(s.stat_value)))throw fail('All personal statistics must be unique and valid before a decimal write.');
  const reviewedRevision=revision(snapshot,id,apiname);
  if(!expectedRevision||expectedRevision!==reviewedRevision)throw fail('Steam data changed or no reviewed revision was supplied. Review the progress again.');
  if(p.beforeRaw===p.afterRaw)throw fail('The counter already reaches its goal while the achievement is locked. Review this inconsistent Steam state; no write is permitted.');
  // The wire field is uint32: send IEEE-754 bits, never a truncated decimal or an achievement bitmask.
  const change={type:'FLOAT',statId:p.statId,statName:p.statName,before:p.before,after:p.after,beforeRaw:p.beforeRaw,afterRaw:p.afterRaw,goal:p.goal};
  return {target,view,revision:reviewedRevision,progressChanges:[change],payload:{game_id:String(id),crc_stats:snapshot.crc_stats,explicit_reset:false,stats:[{stat_id:p.statId,stat_value:p.afterRaw}]}};
}
function store(client,payload,{timeoutMs=10000}={}) {
  return new Promise((resolve,reject)=>{
    let done=false,job;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);if(job)client._jobs?.delete?.(job);client.removeListener('disconnected',offline);client.removeListener('error',offline);error?reject(error):resolve(value);};
    const offline=()=>finish(fail('Steam disconnected after the write was requested. The result is unknown.'));
    const timer=setTimeout(()=>finish(fail('Steam did not acknowledge the write. The result is unknown.')),timeoutMs);
    client.once('disconnected',offline);client.once('error',offline);
    try {
      client._send({msg:EMsg.ClientStoreUserStats2,proto:{}},Buffer.from(Schema.CMsgClientStoreUserStats2.encode(payload).finish()),(body,header)=>{
        if(done)return;
        try {
          if(header?.msg!==EMsg.ClientStoreUserStatsResponse) throw fail('Unexpected Steam write response.');
          const buffer=body?.toBuffer?body.toBuffer():body;
          if(!Buffer.isBuffer(buffer)||buffer.length>65536) throw fail('Invalid Steam write response.');
          const response=Schema.CMsgClientStoreUserStatsResponse.decode(buffer);
          if(String(response.game_id)!==String(payload.game_id)) throw fail('Steam acknowledged a different game.');
          if(response.crc_stats!=null)response.crc_stats=Number(response.crc_stats)>>>0;
          finish(null,response);
        } catch { finish(fail('The Steam write response could not be validated.')); }
      });
      job=String(client._currentJobID);if(done)client._jobs?.delete?.(job);
    } catch { finish(fail('Steam could not send the write. The result is unknown.')); }
  });
}
function rawStatMap(snapshot){
  return new Map((snapshot?._rawStats||snapshot?.stats||[]).map(s=>[Number(s.stat_id),Number(s.stat_value)>>>0]));
}
function unlockTimes(snapshot){
  return new Map((snapshot?.achievement_blocks||[]).map(b=>[Number(b.achievement_id),b.unlock_time||[]]));
}
function removalPrimeTargets(snapshot,effects=[]){
  const raw=rawStatMap(snapshot),times=unlockTimes(snapshot);
  return effects.filter(e=>{
    if(e?.action!=='remove'||!uint(e.statId)||!Number.isInteger(e.bitIndex)||e.bitIndex<0||e.bitIndex>31)return false;
    if((((raw.get(e.statId)??0)>>>e.bitIndex)&1)===1)return false;
    return Boolean(snapshot?._reconciledFromSteam)||Number(times.get(e.statId)?.[e.bitIndex]||0)>0;
  });
}
function residualRemovalDates(snapshot,effects=[]){
  const raw=rawStatMap(snapshot),times=unlockTimes(snapshot);
  return effects.filter(e=>e?.action==='remove'&&uint(e.statId)&&Number.isInteger(e.bitIndex)&&e.bitIndex>=0&&e.bitIndex<=31&&(((raw.get(e.statId)??0)>>>e.bitIndex)&1)===0&&Number(times.get(e.statId)?.[e.bitIndex]||0)>0);
}
function statsFromMap(map){
  return [...map.entries()].map(([stat_id,stat_value])=>({stat_id,stat_value:stat_value>>>0})).sort((a,b)=>a.stat_id-b.stat_id);
}
function removalMessages(verification,effects=[]){
  if(verification?.confirmed){
    if(verification.residualDates)return 'Steam locked the selected achievements. Unlock dates are still present on Steam and the profile can take a few minutes to refresh.';
    if(verification.libraryPending)return 'Steam confirmed the locked achievement bits. The Steam profile counter can take a few minutes to refresh.';
    return 'Steam confirmed every reviewed achievement and counter change, with no unrelated changes.';
  }
  if(verification?.protected?.length)return 'Steam kept one or more protected or server-side achievements unlocked. The panel cannot remove those from this client session.';
  if(effects.some(e=>e.action==='remove'))return 'Steam did not lock every selected achievement. The previous unlocked state was kept; no automatic retry will be sent.';
  return 'The exact reviewed operation remains unconfirmed. Its reservation is retained; no automatic retry will be sent.';
}
const busy=new WeakSet(), attempted=new WeakMap(), lastSent=new WeakMap();
async function unlockAchievement(client,id,apiname,{read=requestSnapshot,send=store,beforeSend=()=>{},onSnapshot=null,validateTarget=()=>{},selectTarget,allowProgress=false,sharedProgress=false,floatProgress=false,expectedRevision,timeoutMs=8000,cooldownMs=60000,now=Date.now}={}) {
  id=appId(id);

  if(!client?.steamID || typeof client._send!=='function') throw fail('Connect to Steam before unlocking an achievement.');
  if(client.playingState?.blocked) throw fail('Stop playing on the other device before unlocking an achievement.');
  if([allowProgress,sharedProgress,floatProgress].filter(Boolean).length>1)throw fail('Select exactly one progress operation.');
  if(busy.has(client)) throw fail('An achievement activation is already running.');
  busy.add(client);
  try {
    const identity=client.steamID.toString();
    const current=()=>{if(client.steamID?.toString()!==identity||client.playingState?.blocked)throw fail('The Steam account or playing session changed.');};
    const initial=await read(client,id,{timeoutMs});current();
    const selected=selectTarget?selectTarget(initial):apiname;
    const plan=floatProgress?prepareFloat(initial,id,selected,{expectedRevision}):sharedProgress?prepareShared(initial,id,selected,{expectedRevision}):prepare(initial,id,selected,{allowProgress,expectedRevision});
    const key=id+':'+plan.target.apiname;
    validateTarget(plan.target);
    const evidence={appid:id,apiname:plan.target.apiname,name:plan.target.name,checkedAt:new Date().toISOString(),before:plan.target.unlocked,...(allowProgress||sharedProgress||floatProgress?{progressChanges:plan.progressChanges,revision:plan.revision}: {}),...(sharedProgress?{sharedEffects:plan.sharedEffects,groupMembers:plan.groupMembers}: {})};
    if(!plan.payload) return {...evidence,outcome:'already_unlocked',after:true,changed:false,message:'Steam already reports this achievement as unlocked. No write was sent.'};
    if(attempted.get(client)?.has(key)) throw fail('This achievement was already attempted in this session. Refresh to check its result; automatic retries are disabled.');
    if(lastSent.has(client)&&now()-lastSent.get(client)<cooldownMs) throw fail('Wait one minute between achievement writes.',429);
    const payload={...plan.payload,settor_steam_id:identity,settee_steam_id:identity};
    if(typeof onSnapshot==='function'){try{await onSnapshot(initial,plan);}catch{}current();}
    await beforeSend({...evidence,statId:plan.target.statId,bitIndex:plan.target.bitIndex});current();
    if(!attempted.has(client))attempted.set(client,new Set());
    attempted.get(client).add(key);lastSent.set(client,now());
    noteAchievementWrites(client,id,[{statId:plan.target.statId,bitIndex:plan.target.bitIndex,action:'unlock'}]);
    try{if(typeof client.gamesPlayed==='function')client.gamesPlayed([id]);}catch{}
    if(send===store&&!floatProgress&&uint(plan.target?.statId)&&Number.isInteger(plan.target?.bitIndex)){
      const origStat=(initial.stats||[]).find(s=>s.stat_id===plan.target.statId)?.stat_value??0;
      const mask=(1<<plan.target.bitIndex)>>>0;
      const rSet=await send(client,{game_id:String(id),crc_stats:payload.crc_stats,explicit_reset:false,settor_steam_id:identity,settee_steam_id:identity,stats:[{stat_id:plan.target.statId,stat_value:(origStat|mask)>>>0}]},{timeoutMs});
      payload.crc_stats=nextCrc(rSet,payload.crc_stats);
      const rClear=await send(client,{game_id:String(id),crc_stats:payload.crc_stats,explicit_reset:true,settor_steam_id:identity,settee_steam_id:identity,stats:[{stat_id:plan.target.statId,stat_value:(origStat&~mask)>>>0}]},{timeoutMs});
      payload.crc_stats=nextCrc(rClear,payload.crc_stats);
    }
    let acknowledgement=null,writeError='';
    try {acknowledgement=await send(client,payload,{timeoutMs});}catch(err){writeError=err.message;}
    const ack=acknowledgement?{result:Number(acknowledgement.eresult),stale:Boolean(acknowledgement.stats_out_of_date),rejectedStats:(acknowledgement.stats_failed_validation||[]).map(s=>({statId:s.stat_id,revertedValue:s.reverted_stat_value}))}:null;
    let final;
    try {current();final=await read(client,id,{timeoutMs});current();}catch{return {...evidence,outcome:'unknown',after:null,acknowledgement:ack,diagnostic:{code:'verification_unavailable',action:'A write was requested, but Steam could not be read afterwards. The result is unknown. Refresh to verify; no automatic retry was sent.'},message:writeError||'The write result could not be re-read from Steam. No automatic retry was sent.'};}
    let afterView;
    try{afterView=parseSnapshot(final,id);}catch{return {...evidence,outcome:'unknown',after:null,acknowledgement:ack,diagnostic:{code:'verification_unavailable',action:'The fresh Steam response could not be validated. Review the recorded attempt; no automatic retry is permitted.'},message:'Steam did not provide a valid independent verification. The write remains unconfirmed.'};}
    const targetMatches=afterView.achievements.filter(a=>a.apiname===plan.target.apiname);
    const target=targetMatches.length===1?targetMatches[0]:null;
    const afterValues=new Map((final.stats||[]).map(s=>[s.stat_id,s.stat_value]));
    const updates=new Map(payload.stats.map(s=>[s.stat_id,s.stat_value]));
    // Steam may unlock the one linked achievement after updating its counter. It is never sent by the FLOAT writer.
    if(floatProgress)updates.set(plan.target.statId,((initial.stats.find(s=>s.stat_id===plan.target.statId).stat_value)|(1<<plan.target.bitIndex))>>>0);
    const expectedValues=new Map((initial.stats||[]).map(s=>[s.stat_id,updates.has(s.stat_id)?updates.get(s.stat_id):s.stat_value]));
    const differences=[...new Set([...expectedValues.keys(),...afterValues.keys()])].filter(statId=>expectedValues.get(statId)!==afterValues.get(statId));
    const beforeAchievements=new Map(plan.view.achievements.map(a=>[a.apiname,a.unlocked]));
    const otherChanges=afterView.achievements.filter(a=>a.apiname!==plan.target.apiname && beforeAchievements.get(a.apiname)!==a.unlocked).map(a=>a.apiname);
    const accepted=ack?.result===1 && String(acknowledgement?.game_id)===String(id) && !ack.stale && !ack.rejectedStats.length;
    const schemaUnchanged=Buffer.from(initial.schema).equals(Buffer.from(final.schema)) && target?.statId===plan.target.statId && target?.bitIndex===plan.target.bitIndex && new Set((final.stats||[]).map(s=>s.stat_id)).size===(final.stats||[]).length && (final.stats||[]).every(s=>uint(s.stat_id)&&uint(s.stat_value));
    const sharedVerification=sharedProgress?plan.sharedEffects.map(effect=>{const matches=afterView.achievements.filter(a=>a.apiname===effect.apiname),row=matches.length===1?matches[0]:null;return {...effect,observedUnlocked:row?.unlocked??null,observedCounter:row?.progressDetails?.currentValue??null,verified:Boolean(row)&&row.unlocked===(effect.effect==='would_unlock'||effect.unlocked===true)&&row.progressDetails?.currentValue===effect.after};}):[];
    if(sharedVerification.some(e=>!e.verified))differences.push('shared_effect_mismatch');
    const progressVerification=floatProgress?plan.progressChanges.map(change=>{
      const entries=(final.stats||[]).filter(s=>s.stat_id===change.statId),raw=entries.length===1&&uint(entries[0].stat_value)?entries[0].stat_value:null;
      return {statId:change.statId,type:'FLOAT',observedRaw:raw,verified:raw===change.afterRaw&&target?.progressDetails?.type==='FLOAT'&&target?.progressDetails?.currentValue===change.after};
    }):[];
    if(floatProgress&&(!Object.hasOwn(final,'crc_stats')||!uint(final.crc_stats)||!final.stats.every(s=>Object.hasOwn(s,'stat_id')&&Object.hasOwn(s,'stat_value'))))differences.push('float_snapshot_unavailable');
    if(progressVerification.some(p=>!p.verified))differences.push('float_value_mismatch');
    const outcome=target?.unlocked===true && schemaUnchanged && !differences.length && !otherChanges.length ? (accepted?'confirmed':'observed_unlocked') : ack && !accepted ? 'rejected' : 'unknown';
    if(outcome==='confirmed')evidence.verifiedAt=new Date().toISOString();
    const diagnostic=ack?.stale?{code:'stale_stats',action:'Steam says the statistics changed during the request. Refresh to see the current state; no automatic retry was sent.'}:ack?.rejectedStats.length?{code:'stats_validation_failed',action:'Steam rejected one or more statistic values. The response does not establish a launcher-related cause. Use the official game for this achievement.'}:ack&&ack.result!==1?{code:'write_rejected',action:`Steam rejected the write with result ${ack.result}. A specific publisher or launcher restriction cannot be inferred from this result alone.`}:differences.length||otherChanges.length||!schemaUnchanged?{code:'verification_conflict',action:'Statistics or definitions changed during verification. Check the actual Steam state; this panel did not confirm a single isolated change.'}:outcome==='unknown'?{code:'write_not_confirmed',action:'Steam has not confirmed the requested state. Refresh to verify; do not assume failure or submit an automatic retry.'}:null;
    return {...evidence,...(sharedProgress?{sharedVerification}:{}),...(floatProgress?{progressVerification}:{}),outcome,diagnostic,after:target?.unlocked??null,changed:target?.unlocked===true,acknowledgement:ack,unexpectedStatChanges:differences,otherAchievementChanges:otherChanges,message:outcome==='confirmed'?(sharedProgress?'Steam confirmed the reviewed shared-counter update and every related effect, with no unrelated changes.':floatProgress?'Steam confirmed the exact decimal counter and the linked achievement, with no unrelated changes.':allowProgress?'Steam confirmed the selected achievement and the reviewed counter update, with no unrelated changes.':'Steam accepted the write and a fresh read confirms only the selected achievement changed.'):outcome==='observed_unlocked'?'A fresh Steam read shows the achievement unlocked, but the write acknowledgement was not clean.':outcome==='rejected'?'Steam rejected the write. No automatic retry was sent.':'Steam has not confirmed the exact requested change. No automatic retry was sent.'};
  } finally {busy.delete(client);}
}
async function applyChanges(client,id,selection,{read=requestSnapshot,send=store,readHistory,beforeSend,onSnapshot=null,expectedRevision,initialSnapshot=null,initialReceipts=null,fastDirect=false,preserveGamesPlayed=false,bulk=false,bulkAction=null,wipeStats=false,forceLockAll=false,resetCounters=false,allowRetoggle=false,forceFreshTimestamp=false,preserveRetainedDates=false,overrideCooldown=false,stealth=false,timeoutMs=8000,now=Date.now,cooldownMs=60000}={}){
  id=appId(id);
  if(!client?.steamID||typeof client._send!=='function'||client.playingState?.blocked)throw fail('An available connected Steam session is required.');
  if(typeof readHistory!=='function'||typeof beforeSend!=='function'||typeof expectedRevision!=='string'||!/^[a-f0-9]{64}$/.test(expectedRevision))throw fail('Review the exact changes and verify persistent history before confirming.');
  if(busy.has(client))throw fail('An achievement operation is already running.');busy.add(client);
  const readOpts=fastDirect?{timeoutMs,skipLibrarySummary:true,skipReconcile:true}:{timeoutMs};
  const identity=client.steamID.toString(),current=()=>{if(client.steamID?.toString()!==identity||client.playingState?.blocked)throw fail('The Steam account or playing session changed.');};
  try{
    const [initial,receipts]=(initialSnapshot&&initialReceipts)?[initialSnapshot,initialReceipts]:await Promise.all([read(client,id,readOpts),readHistory(identity,id)]);current();
    const plan=prepareChanges(initial,id,selection,receipts,expectedRevision,{bulk,resetCounters,allowRetoggle,forceFreshTimestamp,forceLockAll,resetAllCounters:Boolean(wipeStats||bulkAction==='lock_all')}),key='operation:'+expectedRevision;
    if(!bulk&&!allowRetoggle&&!overrideCooldown&&attempted.get(client)?.has(key))throw fail('This reviewed operation was already attempted. Automatic retries are disabled.');
    if(!overrideCooldown&&lastSent.has(client)&&now()-lastSent.get(client)<cooldownMs)throw fail('Wait one minute between achievement operations.',429);
    // Punto de restauración con la misma lectura inicial (no fatal: nunca bloquea el cambio).
    if(typeof onSnapshot==='function'){try{await onSnapshot(initial,plan);}catch{}current();}
    const intent=await beforeSend(plan);current();
    if(!intent?.operationId||!/^[a-f0-9-]{36}$/i.test(intent.operationId))throw fail('The persistent operation intent could not be verified.');
    if(!attempted.has(client))attempted.set(client,new Set());attempted.get(client).add(key);lastSent.set(client,now());
    if(!stealth&&!preserveGamesPlayed){try{if(typeof client.gamesPlayed==='function')client.gamesPlayed([id]);}catch{}}
    const hasRemovals=plan.effects.some(e=>e.action==='remove');
    const hasUnlocks=plan.effects.some(e=>e.action==='unlock');
    const writableAchievements=(plan.view?.achievements||[]).filter(a=>!a.serverControlled&&!(Number(a.blockPermission||0)&2));
    const allAchStatIds=new Set(writableAchievements.map(a=>a.statId).filter(uint));
    const achStatIds=allAchStatIds.size?allAchStatIds:new Set(plan.effects.map(e=>e.statId));
    const allUnlockedRemoved=hasRemovals&&!hasUnlocks&&(plan.view?.achievements||[]).every(a=>a.unlocked!==true||a.serverControlled||Number(a.blockPermission||0)&2||plan.effects.some(e=>e.apiname===a.apiname&&e.action==='remove'));
    const isFullLock=Boolean(bulkAction==='lock_all'||wipeStats||allUnlockedRemoved);
    const protectedMask=statId=>{
      let mask=0;
      for(const row of plan.view?.achievements||[]){
        if(row.statId===statId&&(row.serverControlled||Number(row.blockPermission||0)&2)&&Number.isInteger(row.bitIndex))mask=(mask|(1<<row.bitIndex))>>>0;
      }
      return mask>>>0;
    };
    const lockedStatValue=statId=>{
      const current=(plan.expectedValues?.has(statId)?plan.expectedValues.get(statId):0)>>>0;
      return isFullLock?(current&protectedMask(statId))>>>0:current;
    };
    if(isFullLock){
      for(const stat_id of achStatIds)plan.expectedValues?.set(stat_id,lockedStatValue(stat_id));
    }
    const bitOnlyStats=[...achStatIds].map(stat_id=>({
      stat_id,
      stat_value:lockedStatValue(stat_id)
    })).sort((a,b)=>a.stat_id-b.stat_id);
    const rawBits=snap=>rawStatMap(snap);
    const checkFinalBits=snap=>{
      if(!snap)return false;
      const map=rawBits(snap);
      if(isFullLock){
        for(const stat_id of achStatIds){
          if((((map.get(stat_id)??0)&~protectedMask(stat_id))>>>0)!==0)return false;
        }
      }
      return plan.effects.every(e=>{
        if(e.action!=='unlock'&&e.action!=='remove')return true;
        const mask=(1<<e.bitIndex)>>>0,val=map.get(e.statId)??0;
        return e.action==='unlock'?Boolean(val&mask):(val&mask)===0;
      });
    };
    const isCleanAck=res=>Number(res?.eresult)===1&&!res?.stats_out_of_date&&!(res?.stats_failed_validation||[]).length;
    const verifyReadOpts={timeoutMs,skipLibrarySummary:true,skipReconcile:true};
    const reread=async()=>{current();const snap=await read(client,id,verifyReadOpts);current();return snap;};
    const activePayload={...plan.payload,explicit_reset:Boolean(plan.payload?.explicit_reset||hasRemovals),settor_steam_id:identity,settee_steam_id:identity};
    if(isFullLock&&Array.isArray(activePayload.stats)){
      activePayload.stats=activePayload.stats.map(s=>achStatIds.has(s.stat_id)?{stat_id:s.stat_id,stat_value:lockedStatValue(s.stat_id)}:s);
    }
    let writeFailed=false;
    const writeStore=async(payload,useCrc)=>{
      const body={game_id:String(id),crc_stats:useCrc,explicit_reset:Boolean(payload.explicit_reset),settor_steam_id:identity,settee_steam_id:identity,stats:payload.stats||[]};
      try{
        return await send(client,body,{timeoutMs});
      }catch(err){
        writeFailed=true;
        throw err;
      }
    };
    let response=null,final=null,crc=uint(initial?.crc_stats)?initial.crc_stats:activePayload.crc_stats;
    const applyPrime=async targets=>{
      if(!targets.length)return;
      const rawValues=rawStatMap(final||initial);
      const prePrimeMap=new Map();
      for(const e of targets)prePrimeMap.set(e.statId,((prePrimeMap.has(e.statId)?prePrimeMap.get(e.statId):(rawValues.get(e.statId)??0))|(1<<e.bitIndex))>>>0);
      const rPre=await writeStore({explicit_reset:false,stats:statsFromMap(prePrimeMap)},crc);
      crc=nextCrc(rPre,crc);
      try{final=await reread();if(uint(final?.crc_stats))crc=final.crc_stats;}catch{}
    };
    if(hasRemovals||isFullLock){
      // Steam keeps unlock dates for bits that never transition 1 -> 0. Prime only those
      // phantom bits, then clear with explicit_reset so the profile can drop them.
      try{await applyPrime(removalPrimeTargets(initial,plan.effects));}catch(err){console.warn('[AchievementWriter] Removal prime warning:',err.message);}
      if(writeFailed){
        try{final=await reread();}catch{}
      } else {
      const rawTier1=(resetCounters&&Array.isArray(plan.resetAllStats)&&plan.resetAllStats.length)
        ?plan.resetAllStats
        :(activePayload.stats.length?activePayload.stats:bitOnlyStats);
      const tier1Stats=isFullLock
        ?rawTier1.map(s=>achStatIds.has(s.stat_id)?{stat_id:s.stat_id,stat_value:lockedStatValue(s.stat_id)}:s)
        :rawTier1;
      try{
        response=await writeStore({explicit_reset:true,stats:tier1Stats},crc);
        crc=nextCrc(response,crc);
        final=await reread();
        if(uint(final?.crc_stats))crc=final.crc_stats;
      }catch(err){
        console.warn('[AchievementWriter] Explicit reset warning:',err.message);
      }
      if(!writeFailed&&(wipeStats||bulkAction==='lock_all')&&isFullLock){
        try{
          const rWipe=await writeStore({explicit_reset:true,stats:[]},uint(final?.crc_stats)?final.crc_stats:crc);
          crc=nextCrc(rWipe,crc);
          const fWipe=await reread();
          if(isCleanAck(rWipe)||!response)response=rWipe;
          if(fWipe&&checkFinalBits(fWipe))final=fWipe;
          else if(!final)final=fWipe;
          if(uint(final?.crc_stats))crc=final.crc_stats;
        }catch(err){
          console.warn('[AchievementWriter] Master wipe warning:',err.message);
        }
      }
      if(!writeFailed&&(!final||!checkFinalBits(final))&&bitOnlyStats.length){
        try{
          response=await writeStore({explicit_reset:true,stats:bitOnlyStats},uint(final?.crc_stats)?final.crc_stats:crc);
          crc=nextCrc(response,crc);
          final=await reread();
          if(uint(final?.crc_stats))crc=final.crc_stats;
        }catch{}
      }
      if(!writeFailed&&(!final||!checkFinalBits(final))){
        try{
          const full=rawStatMap(final||initial);
          for(const s of (isFullLock?bitOnlyStats:activePayload.stats))full.set(s.stat_id,s.stat_value>>>0);
          if(isFullLock)for(const stat_id of achStatIds)full.set(stat_id,lockedStatValue(stat_id));
          response=await writeStore({explicit_reset:true,stats:statsFromMap(full)},uint(final?.crc_stats)?final.crc_stats:crc);
          crc=nextCrc(response,crc);
          final=await reread();
          if(uint(final?.crc_stats))crc=final.crc_stats;
        }catch{}
      }
      const leftoverDates=final?residualRemovalDates(final,plan.effects):[];
      if(!writeFailed&&final&&checkFinalBits(final)&&leftoverDates.length){
        try{
          await applyPrime(leftoverDates);
          const clearMap=rawStatMap(final);
          for(const e of leftoverDates)clearMap.set(e.statId,((clearMap.get(e.statId)??0)&~((1<<e.bitIndex)>>>0))>>>0);
          response=await writeStore({explicit_reset:true,stats:statsFromMap(new Map([...clearMap].filter(([stat_id])=>leftoverDates.some(e=>e.statId===stat_id))))},crc);
          crc=nextCrc(response,crc);
          final=await reread();
        }catch(err){
          console.warn('[AchievementWriter] Residual date cleanup warning:',err.message);
        }
      }
      if(!writeFailed&&hasUnlocks){
        try{
          const unlockStats=(plan.payload.stats||[]).map(s=>({stat_id:s.stat_id,stat_value:s.stat_value>>>0}));
          response=await writeStore({explicit_reset:false,stats:unlockStats},uint(final?.crc_stats)?final.crc_stats:crc);
          final=await reread();
        }catch{}
      }
      }
    }else{
      // Si algún logro a desbloquear tiene una fecha antigua retenida en achievement_blocks (ej. 5 feb 2023 por haber usado SAM antes)
      // o si se pidió forceFreshTimestamp (botón "Actualizar fecha a Hoy"), primero limpiamos su timestamp viejo con una transición
      // 1 -> 0 (explicit_reset:true) antes de activar 0 -> 1 (explicit_reset:false) para que Steam selle la fecha y hora de HOY.
      const byApiInitial=new Map((plan.view?.achievements||[]).map(a=>[a.apiname,a]));
      // Solo los logros con una fecha vieja retenida (o "Actualizar fecha a hoy") necesitan el ciclo 1->0->1.
      // Antes se aplicaba a todos: un desbloqueo normal hacía 3 escrituras y pasaba por desbloqueado/bloqueado/desbloqueado.
      const retainedTimes=new Map((initial?.achievement_blocks||[]).map(b=>[Number(b.achievement_id),b.unlock_time||[]]));
      const staleUnlockRows=!preserveRetainedDates
        ?plan.effects.filter(e=>e.action==='unlock'&&(forceFreshTimestamp||Number(retainedTimes.get(e.statId)?.[e.bitIndex]||0)>0))
        :[];
      if(send===store&&staleUnlockRows.length){
        try{
          const needPrime=staleUnlockRows.some(e=>byApiInitial.get(e.apiname)?.unlocked!==true);
          let curCrc=uint(initial?.crc_stats)?initial.crc_stats:activePayload.crc_stats;
          if(needPrime&&bitOnlyStats.length){
            const rPrime=await send(client,{game_id:String(id),crc_stats:curCrc,explicit_reset:false,settor_steam_id:identity,settee_steam_id:identity,stats:bitOnlyStats},{timeoutMs});
            curCrc=nextCrc(rPrime,curCrc);
            current();const fPrime=await read(client,id,verifyReadOpts);current();
            if(uint(fPrime?.crc_stats))curCrc=fPrime.crc_stats;
          }
          const clearMap=new Map(bitOnlyStats.map(s=>[s.stat_id,s.stat_value>>>0]));
          for(const e of staleUnlockRows){
            if(uint(e.statId)&&Number.isInteger(e.bitIndex)){
              const mask=(1<<e.bitIndex)>>>0;
              clearMap.set(e.statId,((clearMap.get(e.statId)??0)&~mask)>>>0);
            }
          }
          const clearStats=[...clearMap.entries()].map(([stat_id,stat_value])=>({stat_id,stat_value})).sort((a,b)=>a.stat_id-b.stat_id);
          if(clearStats.length){
            await send(client,{game_id:String(id),crc_stats:curCrc,explicit_reset:true,settor_steam_id:identity,settee_steam_id:identity,stats:clearStats},{timeoutMs});
            current();const fCleared=await read(client,id,verifyReadOpts);current();
            if(uint(fCleared?.crc_stats))activePayload.crc_stats=fCleared.crc_stats;
          }
        }catch(err){
          console.warn('[AchievementWriter] Stale timestamp cleanup warning:',err.message);
        }
      }
      try{response=await send(client,{...activePayload,explicit_reset:false},{timeoutMs});}catch{}
      try{final=await reread();}catch{}
      if(send===store&&final&&(!checkFinalBits(final)||!isCleanAck(response))&&bitOnlyStats.length){
        try{
          const crcRetry=uint(final.crc_stats)?final.crc_stats:activePayload.crc_stats;
          response=await send(client,{game_id:String(id),crc_stats:crcRetry,explicit_reset:false,settor_steam_id:identity,settee_steam_id:identity,stats:bitOnlyStats},{timeoutMs});
          final=await reread();
        }catch{}
      }
    }
    const acknowledgement=response?{result:Number(response.eresult),gameId:String(response.game_id),stale:Boolean(response.stats_out_of_date),rejectedStats:(response.stats_failed_validation||[]).map(s=>({statId:s.stat_id,revertedValue:s.reverted_stat_value}))}:null;
    let verification;
    try{
      if(!final)throw fail('Verification unavailable');
      current();
      const rawFinal=Array.isArray(final._rawStats)?{...final,stats:final._rawStats}:final;
      verification=verifyChanges(initial,rawFinal,plan,acknowledgement);
      const observed=parseSnapshot(rawFinal,id);
      const protectedLeft=plan.effects.filter(e=>e.action==='remove'&&observed.achievements.some(a=>a.apiname===e.apiname&&a.unlocked===true&&(a.serverControlled||Number(a.permission||0)&2||Number(a.blockPermission||0)&2))).map(e=>e.apiname);
      verification.protected=protectedLeft;
      verification.residualDates=residualRemovalDates(rawFinal,plan.effects).map(e=>e.apiname);
      verification.bitsLocked=plan.effects.filter(e=>e.action==='remove').every(e=>verification.effects.find(x=>x.apiname===e.apiname)?.observedUnlocked===false);
    }catch{verification={confirmed:false,diagnostic:'verification_unavailable',effects:[],progress:[]};}
    const outcome=verification.confirmed?'confirmed':'unknown';
    if(outcome==='confirmed'){
      attempted.get(client)?.delete(key);
      noteAchievementWrites(client,id,plan.effects);
    }
    let achievements=null;
    try{achievements=parseSnapshot(Array.isArray(final?._rawStats)?{...final,stats:final._rawStats}:final,id).achievements;}catch{}
    return {...intent,outcome,acknowledgement,verification,...(achievements?{achievements}:{}),...(verification.confirmed?{verifiedAt:new Date().toISOString()}:{}),message:removalMessages(verification,plan.effects)};
  }finally{busy.delete(client);}
}
module.exports={prepare,prepareShared,prepareFloat,store,unlockAchievement,applyChanges,removalPrimeTargets,residualRemovalDates};
