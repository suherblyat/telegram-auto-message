"""Owner-only, topic-scoped archive commands. Railway reads IDs; Worker forwards."""
import asyncio
import base64
import json
import logging
import os
import time
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from telethon import events, types
from call_service.summarize import topic_id

LOG = logging.getLogger(__name__)
CHAT = -1003697946094
ROUTES = {1: (1178, 25393), 2: (1089, 25395), 3: (1187, 25398)}
PATTERN = r'(?i)^/arhiva(?:@ced_podestnik_bot)?(?:\s.*)?$'
MAX_IDS = 5000
BATCH = 20
PAUSE = 65

def batches(rows):
    """Do not split contiguous media albums across requests."""
    pending = []
    i = 0
    while i < len(rows):
        j = i + 1
        if rows[i][1] is not None:
            while j < len(rows) and rows[j][1] == rows[i][1]:
                j += 1
        unit = [r[0] for r in rows[i:j]]
        if len(unit) > BATCH:
            raise ValueError('Албум је већи од лимита пакета.')
        if pending and len(pending) + len(unit) > BATCH:
            yield pending
            pending = []
        pending.extend(unit)
        i = j
    if pending:
        yield pending

class Archive:
    def __init__(self):
        self.key = Ed25519PrivateKey.from_private_bytes(base64.b64decode(os.environ['SUMMARY_SIGNING_KEY']))
        self.url = os.environ['SUMMARY_ENDPOINT']
        if not self.url.startswith('https://'):
            raise ValueError('HTTPS required')
        self.owner = int(os.environ.get('OWNER_USER_ID') or '2073293508')
        self.pending = {}
        self.lock = asyncio.Lock()

    def send(self, route, ids):
        body = json.dumps(dict(mode='archive', chat_id=CHAT, route=route, actor_id=self.owner,
                               source_thread=ROUTES[route][0], message_ids=ids)).encode()
        stamp = str(int(time.time()))
        signature = base64.b64encode(self.key.sign(stamp.encode()+b'\n'+body)).decode()
        request = Request(self.url, data=body, headers={
            'Content-Type': 'application/json', 'Accept': 'application/json',
            'User-Agent': 'CedTelegramArchive/1.0', 'X-Summary-Time': stamp,
            'X-Summary-Signature': signature})
        # Deliberately no retries: a lost response may mean messages were delivered.
        with urlopen(request, timeout=60) as response:
            return json.load(response)

    async def handle(self, event, client):
        if event.out or event.chat_id != CHAT or event.sender_id != self.owner:
            return
        if time.time() - event.message.date.timestamp() > 120:
            return
        args = event.raw_text.split()[1:]
        if not args or args[0] not in ('1','2','3'):
            await event.reply('Архива: /arhiva 1 [preview|start] [од_ID до_ID]', parse_mode=None)
            return
        route = int(args[0])
        source, target = ROUTES[route]
        group = await event.get_chat()
        if not getattr(group, 'forum', False) or topic_id(event.message, True) != source:
            await event.reply(f'Архива {route}: команду пошаљи у изворној теми {source}.', parse_mode=None)
            return
        if self.lock.locked():
            await event.reply('Архивирање је већ у току.', parse_mode=None)
            return
        action = args[1].lower() if len(args) > 1 else 'preview'
        async with self.lock:
            if action == 'preview':
                self.pending.pop(route, None)
                if len(args) not in (1, 2, 4):
                    await event.reply('Употреба: /arhiva 1 preview [од_ID до_ID]', parse_mode=None)
                    return
                try:
                    first, last = (map(int, args[2:]) if len(args) == 4 else (source+1, event.id-1))
                    if not source < first <= last < event.id:
                        raise ValueError()
                except ValueError:
                    await event.reply('Неисправан распон ID-јева.', parse_mode=None)
                    return
                if getattr(group, 'noforwards', False):
                    await event.reply('Група има заштићени садржај; архивирање није дозвољено.', parse_mode=None)
                    return
                rows, skipped = [], 0
                try:
                    async for msg in client.iter_messages(group, reply_to=source, min_id=first-1,
                                                           max_id=last+1, reverse=True, wait_time=1):
                        if not isinstance(msg, types.Message) or topic_id(msg, True) != source:
                            continue
                        text = msg.message or ''
                        if (text.lower().startswith('/arhiva') or
                            (msg.sender_id == 8630511026 and text.startswith('Архива:'))):
                            continue
                        if getattr(msg, 'noforwards', False):
                            skipped += 1
                            continue
                        rows.append((msg.id, msg.grouped_id))
                        if len(rows) > MAX_IDS:
                            raise ValueError('Више од 5000 порука; подели на краће распоне.')
                    if not rows:
                        await event.reply('Архива: нема доступних порука у распону.', parse_mode=None)
                        return
                    packets = list(batches(rows))
                    self.pending[route] = (time.monotonic(), packets)
                    await event.reply(f'Архива: {len(rows)} порука ({rows[0][0]}–{rows[-1][0]}), '
                                      f'{len(packets)} пакета; заштићених прескочено: {skipped}. '
                                      f'Одредиште: {target}. Потврди у наредних 15 минута: /arhiva {route} start',
                                      parse_mode=None)
                except Exception as exc:
                    LOG.warning('Archive preview failed: %s', type(exc).__name__)
                    await event.reply('Архива: читање није успело. Провери приступ теми или изабери краћи распон.', parse_mode=None)
                return
            if action != 'start' or len(args) != 2:
                await event.reply('Архива: користи preview, затим start.', parse_mode=None)
                return
            plan = self.pending.pop(route, None)
            if not plan or time.monotonic() - plan[0] > 900:
                await event.reply('Архива: прво покрени preview.', parse_mode=None)
                return
            packets = plan[1]
            done, last_ok, current = 0, None, []
            progress = await event.reply('Архива: прослеђивање је почело.', parse_mode=None)
            try:
                for i, current in enumerate(packets):
                    result = await asyncio.to_thread(self.send, route, current)
                    if not result.get('ok') or result.get('sent') != len(current):
                        await progress.edit(f'Архива: прекид. Потврђено раније: {done}, последњи ID: {last_ok}. '
                                            f'Пакет {current[0]}–{current[-1]}: послато {result.get("sent", "?")}/{len(current)}. '
                                            f'Telegram код: {result.get("error_code", "-")}; пауза: {result.get("retry_after", "-")} s. '
                                            'Провери архиву пре наставка; нема аутоматског понављања.', parse_mode=None)
                        return
                    done += len(current)
                    last_ok = current[-1]
                    await progress.edit(f'Архива: {done}/{sum(map(len, packets))}, последњи потврђени ID: {last_ok}.', parse_mode=None)
                    if i + 1 < len(packets):
                        await asyncio.sleep(PAUSE)
                await progress.edit(f'Архива: завршено. Прослеђено {done} порука, последњи ID {last_ok}.', parse_mode=None)
            except Exception as exc:
                LOG.warning('Archive forwarding stopped: %s', type(exc).__name__)
                try:
                    await progress.edit(f'Архива: прекид. Потврђено {done}, последњи ID {last_ok}. '
                                        f'Текући пакет: {current[0] if current else "-"}–{current[-1] if current else "-"}. '
                                        'Провери одредиште пре наставка; исход пакета може бити непознат.', parse_mode=None)
                except Exception:
                    LOG.warning('Archive progress unavailable')

def install_archive(client):
    if not os.environ.get('SUMMARY_SIGNING_KEY') or not os.environ.get('SUMMARY_ENDPOINT'):
        LOG.warning('Archive not configured')
        return
    archive = Archive()
    @client.on(events.NewMessage(chats=[CHAT], pattern=PATTERN))
    async def command(event):
        await archive.handle(event, client)
    LOG.info('Owner-only archive handler installed')
