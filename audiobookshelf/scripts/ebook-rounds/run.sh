#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.."
# A worker shares the running server's private network and data volume.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/audiostream-rounds-${UID}.lock"
flock -s 9
container=${AUDIOSTREAM_CONTAINER:-$(docker compose ps -q audiostream)}
if [[ -z "$container" || "$container" == *$'\n'* ]]; then
  echo 'Select a running server with AUDIOSTREAM_CONTAINER.' >&2
  exit 1
fi
docker inspect --type container "$container" | python3 -c '
import json, os, subprocess, sys
server = json.load(sys.stdin)[0]
if not server["State"]["Running"]:
    raise SystemExit("AudioStream must be running")
env = dict(os.environ)
args = ["-e", "ROUNDS"]
for field in server["Config"]["Env"]:
    key, _, value = field.partition("=")
    if key.startswith(("PERSONAL_", "EBOOK_")) or key == "AUDIOSTREAM_DOWNLOAD_MOUNT":
        env[key] = value
        args += ["-e", key]
here, *flags = sys.argv[1:]
if "--single" in flags and "--collections" in flags:
    raise SystemExit("Choose either --single or --collections")
if os.getenv("DEPLOY"):
    args += ["-v", os.path.abspath(env["DEPLOY"]) + "/server/dist:/app/server/dist:ro"]
suffix = ("-collections" if "--collections" in flags else "-recovery" if "--recover" in flags
          else "-audit" if "--audit" in flags else "")
subprocess.run(["docker", "run", "--rm", "--init", "--name", "audiostream-ebook-rounds" + suffix,
                "--network", "container:" + server["Id"], "--volumes-from", server["Id"],
                "-v", here + ":/app/rounds:ro", *args, server["Image"], "node",
                "--disable-warning=ExperimentalWarning", "rounds/runner.mjs", *flags],
               env=env, check=True)
' "$here" "$@"
