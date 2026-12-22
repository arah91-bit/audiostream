"""Disposable loopback acquisition server adapted from the Android acceptance fixture."""

import argparse
import io
import json
import re
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DURATION = 90
JOBS = {}
CLAIMS = {}
PLAYS = {}
PROGRESS = {}

with io.BytesIO() as buffer:
    with wave.open(buffer, "wb") as track:
        track.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        track.writeframes(bytes(DURATION * 8000 * 2))
    AUDIO = buffer.getvalue()


def book(item):
    title = f"Fixture {item}"
    editions = [
        {
            "id": f"{item}-{asin}",
            "primaryAsin": asin,
            "asins": [asin],
            "title": title,
            "narrators": [narrator],
            "minutes": 2,
        }
        for asin, narrator in [("FIRST", "Narrator One"), ("SECOND", "Narrator Two")]
    ]
    return {
        "id": item,
        "title": title,
        "authors": ["Fixture Author"],
        "series": [],
        "editions": editions,
        "defaultEdition": editions[0],
        "inLibrary": False,
    }


class Fixture(BaseHTTPRequestHandler):
    def respond(self, data, status=200, headers=None):
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            # AVPlayer may cancel a range request when the listener seeks.
            pass

    def json(self, payload, status=200, headers=None):
        self.respond(json.dumps(payload).encode(), status, {
            "Content-Type": "application/json", **(headers or {})
        })

    def route(self):
        url = urlparse(self.path)
        path = url.path
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or "{}")
        post = self.command == "POST"
        if path == "/fixture/state":
            return self.json({"jobs": JOBS, "claims": CLAIMS, "plays": PLAYS, "progress": PROGRESS})
        if post and (match := re.fullmatch(r"/fixture/ready/([123])", path)):
            item = match[1]
            JOBS[item]["job"].update(status="ready", progress=100, message="Ready", libraryItemId=item)
            return self.json(JOBS[item])
        def account(name):
            # Separate installations may assign the same ID to different listeners.
            return {"id": "primary" if name == self.server.username else name,
                    "username": name, "type": "user"}

        def cookie_for(name):
            return f"audiostream_session={self.server.server_port}-{name}"

        names = [self.server.username, "guest"]
        if path == "/api/auth/login" and post:
            name = body.get("username")
            if name not in names or body.get("password") != "fixture":
                return self.json({"error": "Invalid credentials"}, 401)
            return self.json({"user": account(name)}, headers={
                "Set-Cookie": f"{cookie_for(name)}; Path=/; HttpOnly; Max-Age=1800"
            })
        if path == "/fixture/authenticated-home-count":
            return self.json(self.server.authenticated_home_count)
        signed_in = next((name for name in names if self.headers.get("Cookie") == cookie_for(name)), None)
        if path == "/api/home" and signed_in:
            self.server.authenticated_home_count += 1
        if path == "/api/auth/me":
            return self.json({"user": account(signed_in)}) if signed_in else self.json({"error": "Sign in"}, 401)

        if path.startswith(("/api/ebooks", "/api/passages/")):
            if not signed_in:
                return self.json({"error": "Sign in"}, 401)
            if path == "/api/ebooks" and not post:
                companion = {**book("4"), "libraryItemId": "4", "inLibrary": True}
                return self.json({"enabled": True, "items": [{
                    "book": companion, "status": "ready",
                    "asset": {"format": "epub", "revision": "fixture", "source": "Fixture"}
                }]})
            if path == "/api/ebooks/attached":
                return self.json({"item": None})
            if path == "/api/ebooks/chapters" and parse_qs(url.query).get("id") == ["4"]:
                return self.json({"chapters": [
                    {"title": "The harbor", "paragraphs": ["A boat crossed the bay at sunrise."]},
                    {"title": "The lighthouse", "paragraphs": ["The keeper waved from shore."]},
                ]})
            if path == "/api/passages/resolve" and post:
                return self.json({"position": {"kind": "text", "value": 7, "changedAt": 1},
                                  "word": 7, "time": 55, "accuracy": "index"})
            if path == "/api/passages/checkpoint" and post:
                return self.json({"position": body.get("position")})

        if path == "/api/home" and self.server.pairing_fixture:
            return self.json({
                "continueListening": [{"id": "1", "title": "Downloaded fixture", "duration": DURATION,
                                       "authorName": "Fixture Author", "progress": {"currentTime": 30}}],
                "listeningHistory": [], "discoverRows": [],
            })
        simple = {
            "/api/version": {"version": "test"},
            "/api/home": {"continueListening": [], "listeningHistory": [], "discoverRows": []},
            "/api/browse": {"categories": []},
            "/api/saved": {"items": list(JOBS.values())},
            "/api/queue": {"items": [], "overridden": False},
        }
        if path in simple and not post:
            return self.json(simple[path])
        if path == "/api/search":
            query = parse_qs(url.query).get("q", [""])[0]
            match = re.fullmatch(r"Fixture ([123])", query)
            return self.json({"items": [book(match[1])] if match else [], "hasMore": False})
        if path == "/api/jobs/grab" and post:
            item = body["book"]["id"]
            job = {
                "id": item, "title": body["title"], "asins": body["asins"],
                "status": "downloading", "progress": 15, "message": "Fixture downloading",
                "libraryItemId": None,
            }
            JOBS[item] = {
                "id": item, "book": body["book"], "job": job, "unstartedGrab": job,
                "isBookmarked": False, "savedAt": 1, "updatedAt": 1,
            }
            return self.json({"job": job})
        if match := re.fullmatch(r"/api/jobs/([123])", path):
            if match[1] in JOBS:
                return self.json({"job": JOBS[match[1]]["job"]})
        if post and (match := re.fullmatch(r"/api/saved/([123])/imports/[123]/ready-notice", path)):
            item = match[1]
            attempts = CLAIMS.setdefault(item, [])
            claimed = not attempts
            attempts.append({"claimed": claimed, "started": bool(body.get("started"))})
            if body.get("started"):
                JOBS.pop(item, None)
            return self.json({"claimed": claimed})
        download = re.fullmatch(r"/api/player/([1234])/download-session", path) if not post else None
        playback = re.fullmatch(r"/api/player/([1234])/play", path) if post else None
        if match := download or playback:
            item = match[1]
            if playback:
                PLAYS[item] = PLAYS.get(item, 0) + 1
            if playback and not body.get("deferReadyAcknowledgement"):
                JOBS.pop(item, None)
            return self.json({"session": {
                "sessionId": f"session-{item}", "libraryItemId": item, "title": "Downloaded fixture" if download else f"Fixture {item}",
                "authorName": "Fixture Author",
                "currentTime": PROGRESS.get(item, {}).get("currentTime", 30),
                "duration": DURATION,
                "chapters": [{"id": 1, "title": "Chapter", "start": 0, "end": DURATION}],
                "tracks": [{
                    "index": 0, "ino": "fixture.wav", "duration": DURATION,
                    "mimeType": "audio/wav", "startOffset": 0,
                    "streamUrl": f"/api/player/stream/{item}/fixture.wav",
                }],
            }})
        if post and (path == "/api/items/4/progress" or re.fullmatch(r"/api/player/session/session-[1234]/sync", path)):
            item = "4" if path == "/api/items/4/progress" else body["libraryItemId"]
            previous = PROGRESS.get(item, {})
            if body["changedAt"] >= previous.get("changedAt", 0):
                PROGRESS[item] = body
            winner = PROGRESS[item]
            return self.json({
                "ok": True,
                "changedAt": winner["changedAt"],
                "position": {
                    "currentTime": winner["currentTime"],
                    "isFinished": False,
                    "lastUpdate": winner["changedAt"],
                },
            })
        if re.fullmatch(r"/api/player/(?:stream|download)/[1234]/fixture.wav", path):
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
            start, end = 0, len(AUDIO) - 1
            if match:
                start = int(match[1])
                if match[2]:
                    end = min(end, int(match[2]))
                if start > end:
                    return self.respond(b"", 416, {"Content-Range": f"bytes */{len(AUDIO)}"})
            return self.respond(AUDIO[start:end + 1], 206 if match else 200, {
                "Content-Range": f"bytes {start}-{end}/{len(AUDIO)}",
                "Content-Type": "audio/wav",
                "Accept-Ranges": "bytes",
                "ETag": '"fixture-audio"',
            })
        self.json({}, 404)

    do_GET = route
    do_POST = route


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18997)
    parser.add_argument("--username", default="alice")
    parser.add_argument("--pairing-fixture", action="store_true")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Fixture) as server:
        server.authenticated_home_count = 0
        server.pairing_fixture = args.pairing_fixture
        server.username = args.username
        server.serve_forever()
