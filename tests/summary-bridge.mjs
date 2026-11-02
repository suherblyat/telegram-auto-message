import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { handleSummaryBridge } from '../src/summary-bridge.js';
import { handleSummary } from '../src/summarize.js';
if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", {value:webcrypto});
const key = await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
const env = {SUMMARY_BRIDGE_PUBLIC_KEY:Buffer.from(await crypto.subtle.exportKey('raw',key.publicKey)).toString('base64'), AI:{run:async()=>({response:'Тест сажетка.'})}};
async function request(body, stamp=String(Math.floor(Date.now()/1000))) {
 const raw=JSON.stringify(body);
 const signature=Buffer.from(await crypto.subtle.sign('Ed25519',key.privateKey,new TextEncoder().encode(stamp+'\n'+raw))).toString('base64');
 return new Request('https://test/internal/summary',{method:'POST',body:raw,headers:{'X-Summary-Time':stamp,'X-Summary-Signature':signature}});
}
assert.equal((await handleSummaryBridge(new Request('https://test',{method:'POST',body:'{}'}),env)).status,401);
assert.equal((await handleSummaryBridge(await request({mode:'final',text:'test'},'1'),env)).status,401);
assert.equal((await handleSummaryBridge(await request({mode:'invalid',text:'test'}),env)).status,400);
assert.equal((await handleSummaryBridge(await request({mode:'final',text:'test'}),env)).status,200);
const signed=await request({mode:'final',text:'test'});
assert.equal((await handleSummaryBridge(new Request(signed.url,{method:'POST',headers:signed.headers,body:'{"mode":"final","text":"tampered"}'}),env)).status,401);
const mode={SUMMARY_MODE:'on_demand',CHAT_SUMMARIES:{idFromName(){throw Error('History must not be written');}}};
assert.equal(await handleSummary({message:{text:'ordinary',chat:{id:-1,type:'supergroup'}}},mode),null);
assert.equal((await handleSummary({message:{text:'/sumiraj',chat:{id:-1,type:'supergroup'}}},mode)).status,200);
console.log('Summary bridge authentication and no-archive checks passed');

// All stages must preserve independent subjects, without inheriting the archive
// prompt's short final-answer constraints. Mock output tests transport, not AI quality.
const subjects = ['Термин венчања','Посао и смене','Цена превоза','Црквена историја','Поправка рачунара','Помоћ породици','Договор о сусрету'];
const conversation = subjects.map((text,id)=>JSON.stringify({id:id+1,name:'Учесник',text})).join('\n');
const longSummary = subjects.map((subject,i)=>`${i+1}. ${subject}: ${'Важан детаљ. '.repeat(100)}`).join('\n').trim();
assert.ok(longSummary.length > 6000 && longSummary.length < 16000);
for (const mode of ['chunk','merge','final']) {
 let captured;
 const responseText = mode === 'final' ? longSummary : subjects.join('\n');
 const result = await handleSummaryBridge(await request({mode,text:conversation}), {...env,AI:{async run(model,args){captured=args;return {response:responseText};}}});
 assert.equal(result.status,200);
 assert.equal((await result.json()).text,responseText); // no silent slicing
 assert.equal(captured.messages[1].content,conversation);
 assert.match(captured.messages[0].content,/СВ[ЕИМ]+/);
 assert.doesNotMatch(captured.messages[0].content,/до 220 речи|затим 3–5|Споредне теме споји/);
 assert.match(captured.messages[0].content,/непроверено|не проверене чињенице/);
 assert.match(captured.messages[0].content,/Не измишљај садржај медија/);
 assert.equal(captured.max_tokens,mode === 'final' ? 4000 : 2200);
}
for (const [mode,length] of [['chunk',6001],['merge',6001],['final',16001]]) {
 const result = await handleSummaryBridge(await request({mode,text:conversation}), {...env,AI:{run:async()=>({response:'а'.repeat(length)})}});
 assert.equal(result.status,502); // bounds fail explicitly, never return partial output
}
console.log('All-subject stage prompts and long final-response transport checks passed');

