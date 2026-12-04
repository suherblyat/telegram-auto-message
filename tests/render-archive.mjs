import assert from 'node:assert/strict';
import { ArchiveJobs,handleRenderArchive } from '../src/render-archive.js';

let stored,alarmAt,verifiedId;
const storage={
  async get(key){return structuredClone(key==='job'?stored:verifiedId);},
  async put(key,v){if(key==='job')stored=structuredClone(v);else verifiedId=v;},
  async setAlarm(v){alarmAt=v;},
  async deleteAlarm(){alarmAt=undefined;},
  async transaction(fn){return fn(this);}
};
const env={OWNER_USER_ID:'99',BOT_TOKEN:'fake',ARCHIVE_RENDER_URL:'https://reader.example',ARCHIVE_SHARED_SECRET:'x'.repeat(32)};
const jobs=new ArchiveJobs({storage},env);
env.ARCHIVE_JOBS={idFromName:v=>v,get:()=>({fetch:(url,opts)=>jobs.fetch(new Request(url,opts))})};
const msg={chat:{id:-1003697946094},message_thread_id:1187,message_id:2000,from:{id:99},text:'/arhiva 3'};
assert.equal(await (await handleRenderArchive({...msg,from:{id:100}},env)).text(),'OK');
assert.equal(stored,undefined);
let forwarded=0,verified=false;
const original=globalThis.fetch;
globalThis.fetch=async (url,opts)=>{
  const path=new URL(url).pathname;
  const body=JSON.parse(opts.body);
  if(path==='/archive'){
    assert.equal(opts.headers.Authorization,'Bearer '+'x'.repeat(32));
    assert.equal(body.route,3);
    if(body.action==='preview')return Response.json({ok:true,packets:[[1300,1302],[1400]],skipped:0});
    assert.equal(body.command_id,2001);verified=true;return Response.json({ok:true});
  }
  if(path.endsWith('/forwardMessages')){
    assert.equal(verified,true);
    assert.equal(body.message_thread_id,25398);
    forwarded+=body.message_ids.length;
    return Response.json({ok:true,result:body.message_ids.map(message_id=>({message_id}))});
  }
  if(path.endsWith('/sendMessage'))return Response.json({ok:true});
  throw Error('Unexpected request');
};
try{
  await handleRenderArchive(msg,env);
  assert.equal(stored.status,'preview');
  await jobs.alarm();
  assert.equal(stored.status,'ready');
  assert.equal(forwarded,0);
  await handleRenderArchive({...msg,message_id:2001,text:'/arhiva 3 start'},env);
  assert.equal(stored.status,'verify');
  await jobs.alarm();
  assert.equal(stored.status,'running');
  await jobs.alarm();
  assert.equal(forwarded,2);
  assert.equal(stored.lastId,1302);
  assert.ok(alarmAt>Date.now());
  await jobs.alarm();
  assert.equal(forwarded,3);
  assert.equal(stored.status,'complete');
  assert.equal(alarmAt,undefined);
  await handleRenderArchive(msg,env);
  assert.equal(stored.status,'complete');
}finally{globalThis.fetch=original;}
console.log('Render archive queue tests passed');
