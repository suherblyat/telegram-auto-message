// Called only after the existing Ed25519 bridge signature has been verified.
const CHAT = -1003697946094;
const ROUTES = {1: [1178, 25393], 2: [1089, 25395], 3: [1187, 25398]};

export async function forwardArchive(input, env) {
  const route = Number.isInteger(input.route) && Object.hasOwn(ROUTES, input.route) ? ROUTES[input.route] : null;
  const ids = input.message_ids;
  if (!env.OWNER_USER_ID || !route || input.chat_id !== CHAT ||
      String(input.actor_id) !== String(env.OWNER_USER_ID).trim() ||
      input.source_thread !== route[0] || !Array.isArray(ids) ||
      ids.length < 1 || ids.length > 20 ||
      !ids.every((id, i) => Number.isSafeInteger(id) && id > route[0] && (i === 0 || id > ids[i-1]))) {
    return new Response('Bad archive input', {status: 400});
  }
  if (!env.BOT_TOKEN) return new Response('Bot not configured', {status: 503});
  try {
    const response = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/forwardMessages', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({chat_id: CHAT, from_chat_id: CHAT, message_thread_id: route[1],
                            message_ids: ids, disable_notification: true})
    });
    const data = await response.json();
    return Response.json({
      ok: response.ok && data.ok === true && Array.isArray(data.result),
      sent: Array.isArray(data.result) ? data.result.length : 0,
      error_code: data.error_code || null, retry_after: data.parameters?.retry_after || null
    }, {headers: {'Cache-Control': 'no-store'}});
  } catch {
    // Outcome may be unknown. Caller must stop instead of retrying.
    return new Response('Forwarding outcome unknown', {status: 502});
  }
}
