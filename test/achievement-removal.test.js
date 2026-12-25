'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const Schema=require('steam-user/protobufs/generated/_load.js');
const EMsg=require('steam-user/enums/EMsg');
const {requestSnapshot,parseSnapshot,noteAchievementWrites}=require('../lib/steam-protocol');
const {prepareChanges,verifyChanges,buildBulkSelection}=require('../lib/achievement-changes');
const {applyChanges,store,residualRemovalDates}=require('../lib/achievement-writer');
const {createApp}=require('../bot');
const {totp}=require('../lib/panel-auth');
const {atomicWrite}=require('../lib/core');
const os=require('node:os');

function kv(obj){const p=[];for(const [k,v] of Object.entries(obj))p.push(Buffer.from([typeof v==='object'?0:1]),Buffer.from(k+'\0'),typeof v==='object'?kv(v):Buffer.from(String(v)+'\0'));p.push(Buffer.from([8]));return Buffer.concat(p);}
const SID='76561198000000001';
const past=Math.floor(Date.now()/1000)-3600;
const schema=kv({'550':{stats:{
  '1':{type:'4',bits:{
    '0':{name:'ALPHA',display:{name:{english:'Alpha'}}},
    '1':{name:'BETA',display:{name:{english:'Beta'}}},
    '2':{name:'GAMMA',display:{name:{english:'Gamma'}},progress:{max_val:'10',value:{operation:'statvalue',operand1:'KILLS'}}},
    '31':{name:'HIGH',display:{name:{english:'High bit'}}}
  }},
  '2':{type:'INT',name:'KILLS',min:'0',max:'100',incrementonly:'1'},
  '3':{type:'INT',name:'SCORE',min:'0',max:'1000'},
  '4':{type:'4',permission:'2',bits:{'0':{name:'SERVER',permission:'2',display:{name:{english:'Server side'}}}}}
}}});

function realisticSteam({
  bits=0b10000000000000000000000000000111,
  serverBits=1,
  kills=10,
  score=40,
  times=[past,past,past],
  highTime=past,
  library=null,
  ignoreOk=false,
  keepDates=false,
  rejectProtected=true,
  staleOnce=false
}={}){
  const server={
    stats:new Map([[1,bits>>>0],[2,kills>>>0],[3,score>>>0],[4,serverBits>>>0]]),
    times:[...times, ...Array(28).fill(0), highTime],
    serverTimes:[past],
    crc:700,writes:[],stale:0,ignored:0,library,played:false
  };
  const client=new EventEmitter();
  client.steamID={toString:()=>SID};
  client._currentJobID=0;client._jobs=new Map();client.playingState={blocked:false};
  client.gamesPlayed=ids=>{server.played=Array.isArray(ids)&&ids.map(Number).includes(550);};
  client._send=(header,body,cb)=>{
    if(header.msg===EMsg.ClientGetUserStats){
      const payload={game_id:'550',eresult:1,crc_stats:server.crc,schema,stats:[...server.stats].map(([stat_id,stat_value])=>({stat_id,stat_value})),achievement_blocks:[{achievement_id:1,unlock_time:server.times},{achievement_id:4,unlock_time:server.serverTimes}]};
      queueMicrotask(()=>cb(Buffer.from(Schema.CMsgClientGetUserStatsResponse.encode(payload).finish()),{msg:EMsg.ClientGetUserStatsResponse}));
      return;
    }
    if(header.msg===EMsg.ClientStoreUserStats2){
      const raw=Buffer.isBuffer(body)?body:Buffer.from(Schema.CMsgClientStoreUserStats2.encode(body).finish());
      const write=Schema.CMsgClientStoreUserStats2.decode(raw);
      server.writes.push({explicit_reset:Boolean(write.explicit_reset),crc:Number(write.crc_stats),stats:(write.stats||[]).map(s=>({stat_id:s.stat_id,stat_value:s.stat_value>>>0})),game_id:String(write.game_id),settor:String(write.settor_steam_id||''),settee:String(write.settee_steam_id||'')});
      let stale=Number(write.crc_stats)!==server.crc;
      if(staleOnce&&server.writes.length===1){stale=true;server.stale++;}
      else if(stale)server.stale++;
      else if(ignoreOk){server.ignored++;server.crc++;}
      else{
        if(write.explicit_reset&&(!write.stats||!write.stats.length)){
          for(const id of server.stats.keys())if(id!==4)server.stats.set(id,0);
          if(!keepDates){server.times=server.times.map(()=>0);server.serverTimes=[0];}
        }
        for(const s of write.stats||[]){
          const id=Number(s.stat_id),next=s.stat_value>>>0,before=server.stats.get(id)??0;
          if(id===4&&rejectProtected)continue;
          const value=write.explicit_reset?next:(id===1||id===4?(before|next)>>>0:Math.max(before,next));
          if(id===1){
            for(let b=0;b<32;b++){
              const was=(before>>>b)&1,now=(value>>>b)&1;
              if(!was&&now)server.times[b]=Math.floor(Date.now()/1000);
              if(was&&!now&&write.explicit_reset&&!keepDates)server.times[b]=0;
            }
          }
          server.stats.set(id,value>>>0);
        }
        server.crc++;
      }
      queueMicrotask(()=>cb(Buffer.from(Schema.CMsgClientStoreUserStatsResponse.encode({game_id:'550',eresult:1,crc_stats:server.crc,stats_out_of_date:stale,stats_failed_validation:[]}).finish()),{msg:EMsg.ClientStoreUserStatsResponse}));
      return;
    }
    if(header.proto?.target_job_name==='Player.GetAchievementsProgress#1'&&server.library!==null){
      queueMicrotask(()=>cb(Buffer.from(Schema.CPlayer_GetAchievementsProgress_Response.encode({achievement_progress:[{appid:550,unlocked:server.library,total:5,cache_time:past}]}).finish()),{msg:EMsg.ServiceMethodResponse,proto:{target_job_name:'Player.GetAchievementsProgress#1',eresult:1}}));
    }
  };
  return {client,server};
}

const read=(client,id,opts)=>requestSnapshot(client,id,opts);
async function apply(client,selection,extra={}){
  const initial=await read(client,550,{skipLibrarySummary:true,skipReconcile:true});
  const plan=prepareChanges(initial,550,selection,new Map(),undefined,{bulk:true,resetCounters:Boolean(extra.resetCounters),allowRetoggle:true,forceLockAll:Boolean(extra.forceLockAll),resetAllCounters:Boolean(extra.wipeStats||extra.bulkAction==='lock_all')});
  return applyChanges(client,550,selection,{expectedRevision:plan.revision,initialSnapshot:initial,initialReceipts:new Map(),bulk:true,allowRetoggle:true,overrideCooldown:true,fastDirect:true,send:store,read,readHistory:async()=>new Map(),beforeSend:async p=>({operationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',...p}),...extra});
}
const unlockedMap=snap=>Object.fromEntries(parseSnapshot(snap,550).achievements.map(row=>[row.apiname,row.unlocked]));

test('StoreUserStats2 encodes explicit_reset, CRC, Steam IDs and sibling-preserving bitmasks',()=>{
  const payload={game_id:'550',crc_stats:700,explicit_reset:true,settor_steam_id:SID,settee_steam_id:SID,stats:[{stat_id:1,stat_value:0b10000000000000000000000000000110}]};
  const encoded=Buffer.from(Schema.CMsgClientStoreUserStats2.encode(payload).finish());
  const decoded=Schema.CMsgClientStoreUserStats2.decode(encoded);
  assert.equal(Boolean(decoded.explicit_reset),true);
  assert.equal(Number(decoded.crc_stats),700);
  assert.equal(String(decoded.game_id),'550');
  assert.equal(String(decoded.settor_steam_id),SID);
  assert.equal(decoded.stats[0].stat_value>>>0,0b10000000000000000000000000000110);
  const unlock=Schema.CMsgClientStoreUserStats2.decode(Schema.CMsgClientStoreUserStats2.encode({...payload,explicit_reset:false,stats:[{stat_id:1,stat_value:0b111}]}).finish());
  assert.equal(Boolean(unlock.explicit_reset),false);
});

test('prepareChanges marks removals with explicit_reset and preserves unrelated bits in the same stat',async()=>{
  const {client}=realisticSteam();
  const snap=await read(client,550,{skipLibrarySummary:true});
  const plan=prepareChanges(snap,550,[{apiname:'ALPHA',action:'remove'}],new Map(),undefined,{bulk:true});
  assert.equal(plan.payload.explicit_reset,true);
  assert.equal(plan.payload.stats.find(s=>s.stat_id===1).stat_value>>>0,0b10000000000000000000000000000110);
  const unlock=prepareChanges(snap,550,[{apiname:'ALPHA',action:'unlock'}],new Map(),undefined,{bulk:true,allowRetoggle:true});
  assert.equal(unlock.payload.explicit_reset,false);
});

test('removing one achievement clears only that bit on a realistic Steam that ORs writes without explicit_reset',async()=>{
  const {client,server}=realisticSteam();
  const result=await apply(client,[{apiname:'ALPHA',action:'remove'}]);
  assert.equal(result.outcome,'confirmed');
  assert.equal(server.stats.get(1)&1,0);
  assert.equal(server.stats.get(1)&0b10,0b10,'BETA stays unlocked');
  assert.equal(server.stats.get(1)&0b100,0b100,'GAMMA stays unlocked');
  assert.equal((server.stats.get(1)>>>31)&1,1,'bit 31 stays unlocked');
  assert.equal(server.stats.get(2),10,'increment-only counter is preserved');
  assert.equal(server.stale,0);
  assert.ok(server.writes.some(w=>w.explicit_reset===true));
  assert.ok(!server.writes.some(w=>w.explicit_reset&&!(w.stats||[]).length),'single-row removal must not wipe every stat');
  assert.equal(result.achievements.find(a=>a.apiname==='ALPHA').unlocked,false);
});

test('Steam returning OK without applying the clear cannot confirm a removal',async()=>{
  const {client,server}=realisticSteam({ignoreOk:true});
  const result=await apply(client,[{apiname:'ALPHA',action:'remove'}]);
  assert.equal(result.outcome,'unknown');
  assert.equal(server.stats.get(1)&1,1);
  assert.equal(result.verification.confirmed,false);
  assert.equal(result.achievements.find(a=>a.apiname==='ALPHA').unlocked,true);
});

test('protected server-side achievements stay unlocked and are reported instead of being treated as removed',async()=>{
  const {client,server}=realisticSteam();
  const snap=await read(client,550,{skipLibrarySummary:true});
  const view=parseSnapshot(snap,550);
  const serverRow=view.achievements.find(a=>a.apiname==='SERVER');
  assert.equal(serverRow.unlocked,true);
  assert.equal(serverRow.serverControlled,true);
  assert.equal(serverRow.removalSupport.canRemove,false);
  const denied=await apply(client,[{apiname:'SERVER',action:'remove'}]).catch(err=>err);
  if(denied instanceof Error)assert.match(denied.message,/permission|protected|restricted|unrestricted/i);
  else assert.equal(denied.outcome,'unknown');
  assert.equal(server.stats.get(4)&1,1);
});

test('clearing bit 31 does not disturb lower bits and uses an unsigned mask',async()=>{
  const {client,server}=realisticSteam();
  const result=await apply(client,[{apiname:'HIGH',action:'remove'}]);
  assert.equal(result.outcome,'confirmed');
  assert.equal((server.stats.get(1)>>>31)&1,0);
  assert.equal(server.stats.get(1)&0b111,0b111);
});

test('phantom residue is primed then cleared so Steam drops the retained unlock date',async()=>{
  const {client,server}=realisticSteam({bits:0b110,times:[past,past,0],highTime:0});
  assert.deepEqual(residualRemovalDates(await read(client,550,{skipLibrarySummary:true}),[{action:'remove',statId:1,bitIndex:0}]).map(e=>e.bitIndex),[0]);
  const result=await apply(client,[{apiname:'ALPHA',action:'remove'}],{forceLockAll:true});
  assert.equal(server.stats.get(1)&1,0);
  assert.equal(server.times[0],0);
  assert.equal(server.stats.get(1)&0b10,0b10);
  assert.ok(['confirmed','unknown'].includes(result.outcome));
});

test('if Steam clears the bit but keeps the unlock date, the writer retries a 1 to 0 transition',async()=>{
  const {client,server}=realisticSteam({keepDates:true});
  const result=await apply(client,[{apiname:'ALPHA',action:'remove'}]);
  assert.equal(server.stats.get(1)&1,0);
  assert.ok(server.writes.length>=2);
  assert.equal(result.achievements.find(a=>a.apiname==='ALPHA').unlocked,false);
});

test('batch removal locks every selected achievement and lock_all can wipe counters only when requested',async()=>{
  const batch=realisticSteam();
  const removed=await apply(batch.client,[{apiname:'ALPHA',action:'remove'},{apiname:'BETA',action:'remove'}]);
  assert.equal(removed.outcome,'confirmed');
  assert.equal(batch.server.stats.get(1)&0b11,0);
  assert.equal(batch.server.stats.get(1)&0b100,0b100);

  const all=realisticSteam();
  const snap=await read(all.client,550,{skipLibrarySummary:true});
  const selection=buildBulkSelection(snap,550,'lock_all');
  const locked=await apply(all.client,selection,{bulkAction:'lock_all',wipeStats:true,resetCounters:true,forceLockAll:true});
  assert.equal(locked.outcome,'confirmed');
  assert.equal(locked.outcome,'confirmed',locked.message);
  assert.equal(all.server.stats.get(1),0);
  assert.equal(all.server.stats.get(2),0);
  assert.equal(all.server.stats.get(3),0);
  assert.equal(all.server.stats.get(4)&1,1,'protected server bit is left untouched');
});

test('mixed unlock and removal uses explicit_reset for the clear and does not leave the removed bit set',async()=>{
  const {client,server}=realisticSteam({bits:0b101,times:[past,0,past],highTime:0});
  const result=await apply(client,[{apiname:'ALPHA',action:'remove'},{apiname:'BETA',action:'unlock'}]);
  assert.equal(result.outcome,'confirmed');
  assert.equal(server.stats.get(1)&1,0);
  assert.equal(server.stats.get(1)&0b10,0b10);
  assert.ok(server.writes.some(w=>w.explicit_reset===true));
});

test('disconnect or timeout after a removal write leaves the result unknown and Steam unchanged',async()=>{
  const {client,server}=realisticSteam();
  const initial=await read(client,550,{skipLibrarySummary:true});
  const selection=[{apiname:'ALPHA',action:'remove'}];
  const plan=prepareChanges(initial,550,selection,new Map(),undefined,{bulk:true});
  const result=await applyChanges(client,550,selection,{
    expectedRevision:plan.revision,initialSnapshot:initial,initialReceipts:new Map(),bulk:true,allowRetoggle:true,overrideCooldown:true,fastDirect:true,
    read,readHistory:async()=>new Map(),beforeSend:async p=>({operationId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',...p}),
    send:async()=>{throw Object.assign(new Error('Steam disconnected after the write was requested. The result is unknown.'),{status:409});}
  });
  assert.equal(result.outcome,'unknown');
  assert.equal(server.stats.get(1)&1,1);
});

test('verification uses raw Steam bits even if a stale library summary still counts the removed achievement',async()=>{
  const {client,server}=realisticSteam({library:4});
  noteAchievementWrites(client,550,[{statId:1,bitIndex:0,action:'remove'}]);
  server.stats.set(1,0b110);
  const snap=await read(client,550);
  assert.equal(unlockedMap(snap).ALPHA,false);
  const plan=prepareChanges(await read(client,550,{skipLibrarySummary:true}),550,[{apiname:'BETA',action:'remove'}],new Map(),undefined,{bulk:true});
  const after={...(await read(client,550,{skipLibrarySummary:true,skipReconcile:true})),stats:[{stat_id:1,stat_value:0b100},{stat_id:2,stat_value:10},{stat_id:3,stat_value:40},{stat_id:4,stat_value:1}],librarySummary:{total:5,unlocked:4,cacheTime:past}};
  const verified=verifyChanges(await read(client,550,{skipLibrarySummary:true}),after,plan,{result:1,gameId:'550',stale:false,rejectedStats:[]});
  assert.equal(verified.confirmed,true);
  assert.equal(verified.libraryPending,true);
});

test('HTTP removal re-reads Steam and does not report success when the bit stays unlocked',async t=>{
  const previous=process.env.STEAM_REFRESH_TOKEN;
  process.env.STEAM_REFRESH_TOKEN=`test.${Buffer.from(JSON.stringify({iss:'steam',sub:SID,aud:['client','web'],exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')}.signature`;
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'sf-ach-'));
  atomicWrite(path.join(directory,'config.json'),{timezone:'UTC',accounts:[{id:'main',name:'Main',games:[550],gameNames:{550:'Test'}}]});
  const {client,server}=realisticSteam({ignoreOk:true});
  const app=createApp({directory,silent:true,connect:false,SteamUser:class extends EventEmitter{constructor(){super();this.steamID=client.steamID;this.playingState=client.playingState;this._send=client._send.bind(client);this.gamesPlayed=client.gamesPlayed;this.setPersona=()=>{};this.logOff=()=>{};this.webLogOn=()=>{};}},panelTotpSecret:'JBSWY3DPEHPK3PXP'});
  t.after(async()=>{await app.close();fs.rmSync(directory,{recursive:true,force:true});if(previous===undefined)delete process.env.STEAM_REFRESH_TOKEN;else process.env.STEAM_REFRESH_TOKEN=previous;});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const login=await fetch(base+'/api/auth/login/totp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:totp('JBSWY3DPEHPK3PXP')})});
  const cookie=login.headers.get('set-cookie').split(';')[0],csrf=(await login.json()).csrf;
  app.clients.set('main',client);
  Object.assign(app.states.get('main'),{connected:true,tokenAccountMatches:true,steamId64:SID});
  const write=await fetch(base+'/api/achievement/change',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({accountId:'main',appid:550,confirmed:true,directApply:true,bulk:true,selection:[{apiname:'ALPHA',action:'remove'}]})});
  const data=await write.json();
  assert.equal(write.status,200);
  assert.equal(data.outcome,'unknown');
  assert.equal(server.stats.get(1)&1,1);
  assert.equal(data.achievements.find(a=>a.apiname==='ALPHA').unlocked,true);
});

test('the panel keeps an achievement unlocked until Steam confirms the lock, then re-reads the list',async t=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
  const dom=new JSDOM(html,{url:'https://panel.example',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window;w.AbortSignal=AbortSignal;w.AbortController=AbortController;
  const rows=[{apiname:'ALPHA',name:'Alpha',unlocked:true,statId:1,bitIndex:0,batchSupport:{canRemove:true},removalSupport:{canRemove:true}}];
  let locked=false,changeCalls=0,reads=0;
  w.fetch=async(url,options)=>{
    if(url==='/api/panel/session')return {ok:true,status:200,json:async()=>({csrf:'test'})};
    if(String(url).startsWith('/api/achievements')){reads++;return {ok:true,status:200,json:async()=>({achievements:rows.map(r=>({...r,unlocked:!locked})),readingMethod:'protocol',source:'Steam test',checkedAt:new Date().toISOString(),verified:true})};}
    if(url==='/api/achievement/change'){
      changeCalls++;
      return {ok:true,status:200,json:async()=>({outcome:'unknown',message:'Steam did not lock every selected achievement.',achievements:rows})};
    }
    return {ok:true,status:200,json:async()=>({})};
  };
  for(const file of ['achievement-rarity.js','achievement-availability.js','draft-settings.js','achievement-live.js'])w.eval(fs.readFileSync(path.join(__dirname,'../public',file),'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8')+`\nwindow.testUI={authenticate:()=>{csrf='test';},activate:a=>{active=a;},select:id=>{activeAccountId=id;},open:openAchModal};`);
  w.testUI.authenticate();w.testUI.select('main');w.testUI.activate({id:'main',name:'Main',connected:true,tokenAccountMatches:true,tokenSource:'environment'});
  await w.testUI.open(550,'Game',false,'protocol');
  const lockBtn=[...w.document.querySelectorAll('#achListContainer .ach-item button')].find(b=>b.textContent==='Bloquear');
  assert.ok(lockBtn);
  lockBtn.click();
  assert.match(w.document.getElementById('achListContainer').textContent,/Verificado|Bloquear|Aplicando/);
  await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
  assert.equal(changeCalls,1);
  assert.ok(reads>=2);
  assert.match(w.document.getElementById('achListContainer').textContent,/Bloquear|Desbloquear/);
  assert.doesNotMatch(w.document.getElementById('notice').textContent,/confirmed the achievement changes/i);
});
