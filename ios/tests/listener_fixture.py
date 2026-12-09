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
        username = self.server.username
        user = {"id": username, "username": username, "type": "user"}
        cookie = f"audiostream_session={username}"
        if path == "/api/auth/login" and post:
            if body.get("username") != username or body.get("password") != "fixture":
                return self.json({"error": "Invalid credentials"}, 401)
            return self.json({"user": user}, headers={
                "Set-Cookie": f"{cookie}; Path=/; HttpOnly; Max-Age=1800"
            })
        if path == "/fixture/authenticated-home-count":
            return self.json(self.server.authenticated_home_count)
        if path == "/api/home" and self.headers.get("Cookie") == cookie:
            self.server.authenticated_home_count += 1
        if path == "/api/auth/me":
            if self.headers.get("Cookie") == cookie:
                return self.json({"user": user})
            return self.json({"error": "Sign in"}, 401)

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
        if post and (match := re.fullmatch(r"/api/player/([123])/play", path)):
            item = match[1]
            PLAYS[item] = PLAYS.get(item, 0) + 1
            if not body.get("deferReadyAcknowledgement"):
                JOBS.pop(item, None)
            return self.json({"session": {
                "sessionId": f"session-{item}", "libraryItemId": item, "title": f"Fixture {item}",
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
        if post and re.fullmatch(r"/api/player/session/session-[123]/sync", path):
            item = body["libraryItemId"]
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
        if re.fullmatch(r"/api/player/stream/[123]/fixture.wav", path):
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
            })
        self.json({}, 404)

    do_GET = route
    do_POST = route


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18997)
    parser.add_argument("--username", default="alice")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Fixture) as server:
        server.authenticated_home_count = 0
        server.username = args.username
        server.serve_forever()
