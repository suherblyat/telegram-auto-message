import assert from 'node:assert/strict';
import { forwardArchive } from '../src/archive-bridge.js';
const env = {OWNER_USER_ID: '99', BOT_TOKEN: 'test-token'};
const base = {chat_id: -1003697946094, actor_id: 99, route: 3, source_thread: 1187, message_ids: [1200, 1205]};
let calls = 0;
const original = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  calls++;
  assert.match(url, /\/forwardMessages$/);
  const body = JSON.parse(opts.body);
  assert.deepEqual(body, {chat_id: -1003697946094, from_chat_id: -1003697946094, message_thread_id: 25398, message_ids: [1200,1205], disable_notification: true});
  return Response.json({ok:true,result:[{message_id:1},{message_id:2}]});
};
try {
  assert.equal((await forwardArchive({...base, actor_id: 100},env)).status,400);
  assert.equal((await forwardArchive({...base, source_thread:1178},env)).status,400);
  assert.equal((await forwardArchive({...base, message_ids:[1205,1200]},env)).status,400);
  assert.equal(calls,0);
  assert.deepEqual(await (await forwardArchive(base,env)).json(), {ok:true,sent:2,error_code:null,retry_after:null});
  assert.equal(calls,1);
  globalThis.fetch=async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:90}},{status:429});
  assert.deepEqual(await (await forwardArchive(base,env)).json(),{ok:false,sent:0,error_code:429,retry_after:90});
} finally {globalThis.fetch=original;}
console.log('Archive bridge tests passed');
