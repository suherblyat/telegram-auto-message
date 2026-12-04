import { forwardArchive } from './archive-bridge.js';

const CHAT = -1003697946094;
const ROUTES = {1:[1178,25393],2:[1089,25395],3:[1187,25398]};
const ACTIVE = new Set(['preview','verify','running','sending']);
// Telegram's published group limit is 20 messages/minute.
const PAUSE = 60000;
const reply = (message,text) => Response.json({method:'sendMessage',chat_id:CHAT,message_thread_id:message.message_thread_id,text});
const statusText = j => !j ? 'Архива: нема активног посла.' :
  'Архива: '+({preview:'читам историју',ready:'спремна за потврду',verify:'проверавам потврду',running:'прослеђујем',sending:'шаљем пакет',complete:'завршено',failed:'прекинуто'}[j.status]||j.status)+
  ' ('+j.route+'). '+(j.total!=null?'Потврђено '+(j.sent||0)+'/'+j.total+'. ':'')+
  (j.lastId?'Последњи потврђени ID: '+j.lastId+'. ':'')+(j.note||'');

export async function handleRenderArchive(message,env) {
  const match=message?.text?.trim().match(/^\/arhiva(?:@([^\s]+))?(?:\s+([\s\S]*))?$/i);
  if (!match || (match[1] && match[1].toLowerCase()!==(env.BOT_USERNAME||'ced_podestnik_bot').toLowerCase())) return null;
  if (Number(message.chat?.id)!==CHAT) return new Response('OK');
  if (message.sender_chat || !env.OWNER_USER_ID || String(message.from?.id)!==String(env.OWNER_USER_ID).trim()) return new Response('OK');
  if (!env.ARCHIVE_JOBS || !env.ARCHIVE_RENDER_URL || !env.ARCHIVE_SHARED_SECRET || env.ARCHIVE_SHARED_SECRET.length<32) {
    return reply(message,'Архива: Render сервис још није конфигурисан.');
  }
  const args=(match[2]||'').trim().match(/^([123])(?:\s+(preview|start|status|queue))?(?:\s+(\d+)\s+(\d+))?$/i);
  if (!args || (args[3] && (args[2]||'preview').toLowerCase()!=='preview')) return reply(message,'Архива: /arhiva 1, затим /arhiva 1 start. Ред: /arhiva 2 queue. Стање: /arhiva 1 status.');
  const route=Number(args[1]), action=(args[2]||'preview').toLowerCase();
  if (Number(message.message_thread_id)!==ROUTES[route][0]) return reply(message,'Архива: команду пошаљи у изворној теми '+ROUTES[route][0]+'.');
  if (!Number.isSafeInteger(message.message_id)||message.message_id<=ROUTES[route][0]) return new Response('OK');
  const stub=env.ARCHIVE_JOBS.get(env.ARCHIVE_JOBS.idFromName(String(CHAT)));
  const result=await stub.fetch('https://archive.internal/command',{method:'POST',body:JSON.stringify({route,action,commandId:message.message_id})});
  const data=await result.json();
  return reply(message,data.text||'Архива: непозната грешка.');
}

export class ArchiveJobs {
  constructor(state,env){this.state=state;this.env=env;}
  async fetch(request){
    if(request.method!=='POST')return new Response('Not allowed',{status:405});
    const {route,action,commandId}=await request.json();
    if(!ROUTES[route]||!['preview','start','status','queue'].includes(action)||!Number.isSafeInteger(commandId))return Response.json({text:'Архива: неисправан захтев.'},{status:400});
    const text=await this.state.storage.transaction(async tx=>{
      const old=await tx.get('job');
      const queue=await tx.get('queue')||[];
      const queueText=queue.length?' Ред: '+queue.map(q=>q.route+' ('+({pending:'чека проверу',ready:'спремна',failed:'грешка'}[q.status]||q.status)+')').join(', ')+'.':'';
      if(action==='status')return statusText(old)+queueText;
      if(action==='queue'){
        if(!old||!['verify','running','sending','complete'].includes(old.status))return 'Архива: прво покрени текућу архиву.';
        if(old.route===route||queue.some(q=>q.route===route))return 'Архива: већ је активна, завршена или у реду.';
        if(commandId<=(await tx.get('verifiedId')||0)||queue.some(q=>q.commandId===commandId))return 'Архива: команда је већ обрађена.';
        if(queue.some(q=>q.status==='failed'))return 'Архива: ред је заустављен због грешке.';
        queue.push({route,commandId,status:'pending',tries:0,sent:0});
        await tx.put('queue',queue);
        if(old.status==='complete')await tx.setAlarm(Date.now()+PAUSE);
        return 'Архива: '+route+' додата у ред; аутоматски креће након претходне, ако провера успе.';
      }
      if(old&&old.commandId===commandId)return statusText(old);
      if(commandId<=(await tx.get('verifiedId')||0))return 'Архива: ова команда је већ обрађена.';
      if(old&&ACTIVE.has(old.status))return statusText(old)+queueText;
      if(old?.status==='complete'&&queue.length&&!queue.some(q=>q.status==='failed'))return statusText(old)+queueText;
      if(action==='preview'&&queue.length)await tx.delete('queue');
      if(action==='start'){
        if(!old||old.route!==route||old.status!=='ready'||Date.now()-old.readyAt>900000||commandId<=old.commandId)return 'Архива: прво покрени /arhiva '+route+' и сачекај преглед.';
        old.status='verify';old.commandId=commandId;old.tries=0;
        await tx.put('job',old);await tx.setAlarm(Date.now()+1000);
        return 'Архива: проверавам потврду.';
      }
      const job={route,commandId,status:'preview',tries:0,sent:0};
      await tx.put('job',job);await tx.setAlarm(Date.now()+1000);
      return 'Архива: читам историју теме. Први позив може бити спорији ако Render спава.';
    });
    return Response.json({text});
  }
  async notify(j){
    try{
      await fetch('https://api.telegram.org/bot'+this.env.BOT_TOKEN+'/sendMessage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:CHAT,message_thread_id:ROUTES[j.route][0],text:statusText(j),disable_notification:true})});
    }catch{}
  }
  async save(j,delay){
    await this.state.storage.transaction(async tx=>{
      await tx.put('job',j);
      if(delay!=null)await tx.setAlarm(Date.now()+delay);
      else await tx.deleteAlarm();
    });
  }
  async fail(j,note){j.status='failed';j.note=note;delete j.packets;await this.save(j,null);await this.notify(j);}
  async prepareQueue(){
    const queue=await this.state.storage.get('queue')||[];
    if(queue.some(q=>q.status==='failed'))return;
    const q=queue.find(q=>q.status==='pending');
    if(!q)return;
    try{
      const base=new URL(this.env.ARCHIVE_RENDER_URL);
      if(base.protocol!=='https:')throw Error('HTTPS required');
      const res=await fetch(new URL('/archive',base),{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+this.env.ARCHIVE_SHARED_SECRET},body:JSON.stringify({route:q.route,action:'queue',command_id:q.commandId}),signal:AbortSignal.timeout(150000)});
      if(res.status>=500||res.status===409||res.status===429)throw Error('Reader unavailable');
      const data=await res.json();
      const packets=data.packets;
      const ids=Array.isArray(packets)&&packets.every(p=>Array.isArray(p)&&p.length>0&&p.length<=20)?packets.flat():[];
      if(!res.ok||data.ok!==true||Number(data.skipped)!==0||!ids.length||ids.length>5000||!ids.every((id,i)=>Number.isSafeInteger(id)&&id>ROUTES[q.route][0]&&id<q.commandId&&(i===0||id>ids[i-1]))){
        q.status='failed';q.note='Провера реда није успела; архивирање није покренуто. '+(data.error==='Destination is not empty; inspect before archiving'?'Одредиште није празно.':'');
      }else{
        q.status='ready';q.packets=packets;q.total=ids.length;q.index=0;
      }
    }catch{
      q.tries++;
      if(q.tries>=3){q.status='failed';q.note='Провера реда није успела; архивирање није покренуто.';}
    }
    await this.state.storage.transaction(async tx=>{
      const current=await tx.get('queue')||[];
      const i=current.findIndex(x=>x.commandId===q.commandId);
      if(i<0)return;
      current[i]=q;await tx.put('queue',current);
      if(q.status==='ready')await tx.put('verifiedId',Math.max(q.commandId,(await tx.get('verifiedId'))||0));
    });
    if(q.status==='failed')await this.notify(q);
  }
  async advanceQueue(){
    await this.prepareQueue();
    await this.state.storage.transaction(async tx=>{
      const queue=await tx.get('queue')||[];
      if(!queue.length||queue.some(q=>q.status==='failed')){await tx.deleteAlarm();return;}
      if(queue[0].status!=='ready'){await tx.setAlarm(Date.now()+30000);return;}
      const next=queue.shift();
      next.status='running';next.note='';
      await tx.put('queue',queue);await tx.put('job',next);await tx.setAlarm(Date.now()+1000);
    });
  }
  async alarm(){
    const j=await this.state.storage.get('job');
    if(!j)return;
    if(j.status==='complete')return this.advanceQueue();
    if(j.status==='sending'){
      return this.fail(j,'Исход последњег пакета је неизвестан. Провери одредиште пре наставка. Пакет: '+j.inflight[0]+'–'+j.inflight.at(-1)+'.');
    }
    if(j.status==='preview'||j.status==='verify'){
      const preview=j.status==='preview';
      let data;
      try{
        const base=new URL(this.env.ARCHIVE_RENDER_URL);
        if(base.protocol!=='https:')throw Error('HTTPS required');
        const res=await fetch(new URL('/archive',base),{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+this.env.ARCHIVE_SHARED_SECRET},body:JSON.stringify({route:j.route,action:preview?'preview':'start',command_id:j.commandId}),signal:AbortSignal.timeout(150000)});
        if(res.status>=500||res.status===409||res.status===429)throw Error('Reader unavailable');
        data=await res.json();
        if(!res.ok||data.ok!==true)return this.fail(j,'Render није потврдио захтев. Провери команду и приступ Telegram теми.');
      }catch{
        j.tries++;
        if(j.tries>=3)return this.fail(j,'Render читање није успело. Провери конфигурацију, Telegram сесију и логове.');
        await this.save(j,30000);return;
      }
      await this.state.storage.transaction(async tx=>{await tx.put('verifiedId',Math.max(j.commandId,(await tx.get('verifiedId'))||0));});
      if(preview){
        const packets=data.packets;
        if(!Array.isArray(packets)||packets.length>5000||!packets.every(p=>Array.isArray(p)&&p.length>0&&p.length<=20))return this.fail(j,'Неисправан списак порука.');
        const ids=packets.flat();
        if(!ids.length)return this.fail(j,'Нема доступних порука у распону.');
        if(ids.length>5000||!ids.every((id,i)=>Number.isSafeInteger(id)&&id>ROUTES[j.route][0]&&id<j.commandId&&(i===0||id>ids[i-1])))return this.fail(j,'Неисправни ID-јеви.');
        j.packets=packets;j.total=ids.length;j.index=0;j.status='ready';j.readyAt=Date.now();
        j.note='Распон '+ids[0]+'–'+ids.at(-1)+'. Одредиште '+ROUTES[j.route][1]+'. Заштићених прескочено: '+(Number(data.skipped)||0)+'. Потврди у наредних 15 минута: /arhiva '+j.route+' start. Ако си већ архивирао део распона, не потврђуј дупликате.';
        await this.save(j,null);await this.notify(j);return;
      }
      j.status='running';j.note='';await this.save(j,1000);return;
    }
    if(j.status!=='running')return;
    await this.prepareQueue();
    const packet=j.packets?.[j.index];
    if(!packet)return this.fail(j,'Недостаје пакет.');
    j.status='sending';j.inflight=packet;await this.save(j,120000);
    try{
      const res=await forwardArchive({route:j.route,chat_id:CHAT,source_thread:ROUTES[j.route][0],actor_id:String(this.env.OWNER_USER_ID).trim(),message_ids:packet},this.env);
      const data=await res.json();
      if(data.ok===false&&data.error_code===429&&data.sent===0&&Number.isSafeInteger(data.retry_after)&&data.retry_after>0&&(j.floodRetries||0)<3){
        j.floodRetries=(j.floodRetries||0)+1;j.status='running';delete j.inflight;
        j.note='Telegram је затражио паузу од '+data.retry_after+' секунди.';
        await this.save(j,Math.max(PAUSE,(data.retry_after+2)*1000));return;
      }
      if(!res.ok||data.ok!==true||data.sent!==packet.length)return this.fail(j,'Пакет '+packet[0]+'–'+packet.at(-1)+': потврђено '+(data.sent??'?')+'/'+packet.length+'. Telegram код '+(data.error_code??'?')+'. Пауза '+(data.retry_after??'?')+' s. Провери одредиште пре наставка.');
    }catch{return this.fail(j,'Исход пакета '+packet[0]+'–'+packet.at(-1)+' је неизвестан; нема аутоматског понављања.');}
    j.sent+=packet.length;j.lastId=packet.at(-1);j.index++;delete j.inflight;j.floodRetries=0;j.note='';
    if(j.index===j.packets.length){j.status='complete';delete j.packets;await this.state.storage.transaction(async tx=>{await tx.put('job',j);if((await tx.get('queue')||[]).length)await tx.setAlarm(Date.now()+PAUSE);else await tx.deleteAlarm();});await this.notify(j);}
    else{j.status='running';await this.save(j,PAUSE);}
  }
}
