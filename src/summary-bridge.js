import { forwardArchive } from './archive-bridge.js';
import { SUMMARY_EVIDENCE_PROMPT } from './summarize.js';

const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export async function handleSummaryBridge(request, env) {
  if (request.method !== 'POST') return new Response('Method not allowed', {status:405});
  const body = await request.text();
  if (body.length > 30000) return new Response('Too large', {status:413});
  const timestamp = request.headers.get('X-Summary-Time');
  const signature = request.headers.get('X-Summary-Signature');
  try {
    if (!timestamp || !signature || Math.abs(Date.now()/1000 - Number(timestamp)) > 90 || !Number.isFinite(Number(timestamp))) throw Error();
    const key = await crypto.subtle.importKey('raw', decode(env.SUMMARY_BRIDGE_PUBLIC_KEY), {name:'Ed25519'}, false, ['verify']);
    const valid = await crypto.subtle.verify('Ed25519', key, decode(signature), new TextEncoder().encode(timestamp+'\n'+body));
    if (!valid) throw Error();
  } catch { return new Response('Unauthorized', {status:401}); }
  let input;
  try { input = JSON.parse(body); } catch { return new Response('Bad JSON', {status:400}); }
  if (input?.mode === 'archive') return forwardArchive(input, env);
  if (!input || !['chunk','merge','final'].includes(input.mode) || typeof input.text !== 'string' || input.text.length > 18000) return new Response('Bad input', {status:400});
  const instruction = input.mode === 'chunk'
    ? '\nОво је један део дужег разговора. Направи радне белешке по СВИМ битним темама овог дела, укључујући кратке разговоре који садрже важну информацију. За сваку тему сачувај суштину, конкретне информације, предлоге, питања и доступне одговоре, договоре, различите ставове, негације и каснија појашњења. Сачувај имена и ID порука за спорне тврдње. Не бирај само главни спор и не спајај неповезане теме у једну ставку. У оквиру до 600 речи скрати понављања и формулације пре него што изоставиш тему. Не доноси закључак о целом разговору.'
    : input.mode === 'merge'
      ? '\nДобијаш хронолошке радне белешке више делова истог разговора. Споји белешке о истој теми, али задржи СВЕ засебне битне теме, укључујући оне са почетка и средине распона и кратке важне разговоре. За сваку сачувај конкретне информације, договоре, питања и доступне одговоре, приписивање ставова, негације и каснија појашњења. У оквиру до 600 речи уклони дупликате и скрати формулације пре него што изоставиш тему. Не измишљај изгубљени контекст.'
      : '\nДобијаш поруке или хронолошке радне белешке свих делова распона од изабране поруке до команде. Сажми СВЕ битне теме о којима се разговарало у том распону. Прво провери теме са почетка, средине и краја, па сваку засебну битну тему прикажи у одвојеној нумерисаној ставки са кратким називом и објашњењем. Повезане поруке о истој теми обједини. Обично су довољне 1–3 реченице по теми, а за сложенију расправу додај онолико детаља колико је потребно да се разумеју главни аргументи и различити ставови. Укључи важне информације, предлоге, договоре, питања и доступне одговоре. Број ставки и дужину прилагоди броју и сложености тема; нема ограничења на 3–5 ставки или 220 речи. Не бирај само један главни спор и не потискуј краће важне теме због дужине друге расправе. Изостави поздраве, понављања и успутне опаске без важне информације. Касније појашњење има предност над ранијим тумачењем. Без општег увода и поновљеног закључка. Пре одговора провери да ниједна битна тема из достављеног материјала није прескочена.';
  try {
    const result = await env.AI.run(env.SUMMARY_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages:[{role:'system',content:SUMMARY_EVIDENCE_PROMPT+instruction},{role:'user',content:input.text}],
      max_tokens:input.mode === 'final' ? 4000 : 2200, temperature:0.1
    });
    const text = String(result?.response || '').trim();
    // The caller splits final output across Telegram messages without slicing it.
    // Keep intermediate notes compact so hierarchical merging still converges.
    if (!text || text.length > (input.mode === 'final' ? 16000 : 6000)) throw Error();
    return Response.json({text}, {headers:{'Cache-Control':'no-store'}});
  } catch { return new Response('Inference failed', {status:502}); }
}

