"""Read exact forum message IDs on demand; never send Telegram messages."""
import asyncio
import hmac
import json
import logging
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from telethon import TelegramClient, types
from telethon.sessions import StringSession

CHAT = -1003697946094
ACCOUNT = 8630511026
OWNER = 2073293508
ROUTES = {1: 1178, 2: 1089, 3: 1187}
DESTINATIONS = {1: 25393, 2: 25395, 3: 25398}
LOCK = threading.Lock()
LOG = logging.getLogger("render_archive")
REQUIRED = ("TELEGRAM_API_ID", "TELEGRAM_API_HASH", "TELEGRAM_SESSION", "ARCHIVE_SHARED_SECRET")
CMD = re.compile(r"^/arhiva(?:@ced_podestnik_bot)?\s+([123])(?:\s+(preview|start|queue))?(?:\s+(\d+)\s+(\d+))?$", re.I)

def topic_id(msg):
    header = getattr(msg, "reply_to", None)
    if header and getattr(header, "forum_topic", False):
        return header.reply_to_top_id or header.reply_to_msg_id or 1
    return 1

def pack(rows):
    packets, pending, i = [], [], 0
    while i < len(rows):
        j = i + 1
        if rows[i][1] is not None:
            while j < len(rows) and rows[j][1] == rows[i][1]:
                j += 1
        unit = [row[0] for row in rows[i:j]]
        if len(unit) > 20:
            raise ValueError("Album too large")
        if pending and len(pending) + len(unit) > 20:
            packets.append(pending)
            pending = []
        pending.extend(unit)
        i = j
    if pending:
        packets.append(pending)
    return packets

async def read_request(data):
    route, action, command_id = data.get("route"), data.get("action"), data.get("command_id")
    if type(route) is not int or route not in ROUTES or action not in ("preview", "start", "queue") or type(command_id) is not int:
        return 400, {"error": "Invalid request"}
    source = ROUTES[route]
    client = TelegramClient(StringSession(os.environ["TELEGRAM_SESSION"]), int(os.environ["TELEGRAM_API_ID"]),
                            os.environ["TELEGRAM_API_HASH"], flood_sleep_threshold=0)
    try:
        await client.connect()
        if not await client.is_user_authorized():
            return 503, {"error": "Telegram session unauthorized"}
        me = await client.get_me()
        if me.bot or me.id != ACCOUNT:
            return 403, {"error": "Wrong Telegram account"}
        await client.get_dialogs()
        group = await client.get_entity(CHAT)
        if not getattr(group, "forum", False) or getattr(group, "noforwards", False):
            return 403, {"error": "Forum inaccessible or forwarding protected"}
        command = await client.get_messages(group, ids=command_id)
        if not command or command.sender_id != OWNER or topic_id(command) != source:
            return 403, {"error": "Owner command not verified"}
        if abs(time.time() - command.date.timestamp()) > 900:
            return 403, {"error": "Command expired"}
        match = CMD.fullmatch((command.raw_text or "").strip())
        if not match or int(match[1]) != route or (match[2] or "preview").lower() != action:
            return 403, {"error": "Command mismatch"}
        if action == "start":
            if match[3]:
                return 400, {"error": "Start takes no range"}
            return 200, {"ok": True}
        if action == "queue":
            if match[3]:
                return 400, {"error": "Queue takes no range"}
            # Refuse unattended copying into an already populated archive.
            async for existing in client.iter_messages(group, reply_to=DESTINATIONS[route], limit=None, wait_time=1):
                if isinstance(existing, types.Message) and topic_id(existing) == DESTINATIONS[route]:
                    return 400, {"error": "Destination is not empty; inspect before archiving"}
        first, last = (int(match[3]), int(match[4])) if match[3] else (source + 1, command_id - 1)
        if not source < first <= last < command_id:
            return 400, {"error": "Invalid message range"}
        rows, skipped = [], 0
        async for msg in client.iter_messages(group, reply_to=source, min_id=first-1,
                                               max_id=last+1, reverse=True, wait_time=1):
            if not isinstance(msg, types.Message) or topic_id(msg) != source:
                continue
            text = msg.raw_text or ""
            if CMD.fullmatch(text.strip()) and msg.sender_id == OWNER:
                continue
            if text.startswith("Архива:") and (msg.sender_id == ACCOUNT or getattr(msg.sender, "bot", False)):
                continue
            if getattr(msg, "noforwards", False):
                skipped += 1
                continue
            rows.append((msg.id, msg.grouped_id))
            if len(rows) > 5000:
                return 400, {"error": "More than 5000 messages; choose a smaller range"}
        return 200, {"ok": True, "packets": pack(rows), "skipped": skipped}
    finally:
        await client.disconnect()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # Do not log request content or credentials.
        return

    def send_json(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path not in ("/", "/health"):
            return self.send_json(404, {"error": "Not found"})
        self.send_json(200, {"service": "ced-archive-reader", "configured": all(os.environ.get(k) for k in REQUIRED)})

    def do_POST(self):
        if self.path != "/archive":
            return self.send_json(404, {"error": "Not found"})
        if not all(os.environ.get(k) for k in REQUIRED):
            return self.send_json(503, {"error": "Service not configured"})
        secret = os.environ["ARCHIVE_SHARED_SECRET"]
        if len(secret) < 32 or not hmac.compare_digest(self.headers.get("Authorization", "").encode(), ("Bearer " + secret).encode()):
            return self.send_json(401, {"error": "Unauthorized"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if not 0 < n <= 2048:
                raise ValueError()
            data = json.loads(self.rfile.read(n))
            if not isinstance(data, dict):
                raise ValueError()
        except (ValueError, TypeError):
            return self.send_json(400, {"error": "Bad JSON"})
        if not LOCK.acquire(blocking=False):
            return self.send_json(409, {"error": "Reader busy"})
        try:
            status, result = asyncio.run(asyncio.wait_for(read_request(data), timeout=120))
        except Exception as exc:
            LOG.warning("Archive reader failed: %s", type(exc).__name__)
            status, result = 503, {"error": "Telegram reading failed"}
        finally:
            LOCK.release()
        self.send_json(status, result)

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "10000"))), Handler).serve_forever()
