"""Fake github.ibm.com, Artifactory and an unrelated host, over HTTPS.

Accepts only the tokens listed in /srv/accept/<service> (re-read on every
request, so a rotation is a file change). Logs which kind of credential
arrived (none, placeholder, accepted, other), never the value.
"""

import base64
import json
import os
import re
import ssl
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ACCEPT = "/srv/accept"
GIT_ROOT = "/srv/git"
FILES = "/spike/upstream/files"
GITHUB = "github.ibm.com"
# A second git host that exists only inside Docker (devsy-proxy.sh clones from it).
GIT_TEST = "git.devsy.test"
ARTIFACTORY = "eu.artifactory.swg-devops.com"
OTHER = "other.example.com"


def accepted(service):
    with open(os.path.join(ACCEPT, service)) as f:
        return {line.strip() for line in f if line.strip()}


def credential(header):
    """The secret in an Authorization header (Bearer/token value or Basic password)."""
    if not header:
        return None
    scheme, _, value = header.partition(" ")
    if scheme.lower() in ("bearer", "token"):
        return value
    if scheme.lower() == "basic":
        try:
            return base64.b64decode(value).decode().partition(":")[2]
        except ValueError:
            return ""
    return ""


def kind(header, service):
    secret = credential(header)
    if secret is None:
        return "none"
    if secret.startswith("sh-placeholder"):
        return "placeholder"
    if service and secret in accepted(service):
        return "accepted"
    return "other"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def body(self):
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            data = b""
            while True:
                size = int(self.rfile.readline().strip().split(b";")[0], 16)
                if size == 0:
                    self.rfile.readline()
                    return data
                data += self.rfile.read(size)
                self.rfile.readline()
        return self.rfile.read(int(self.headers.get("Content-Length") or 0))

    def reply(self, status, payload, ctype="text/plain", extra=()):
        if isinstance(payload, str):
            payload = payload.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(payload)

    def handle_any(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        auth = self.headers.get("Authorization")
        service = {GITHUB: "github", GIT_TEST: "github", ARTIFACTORY: "artifactory"}.get(host)
        k = kind(auth, service)
        body = self.body()
        source = f" from={self.client_address[0]}" if os.environ.get("LOG_SOURCE") else ""
        print(f"{host} {self.command} {self.path.split('?')[0]} auth={k}{source}", flush=True)

        if host == OTHER:
            return self.reply(200, json.dumps({"authorization": auth}), "application/json")
        if service is None:
            return self.reply(404, "unknown host")
        if k != "accepted":
            return self.reply(401, "unauthorized", extra=[("WWW-Authenticate", 'Basic realm="spike"')])

        path = self.path.split("?")[0]
        if host in (GITHUB, GIT_TEST):
            scopes = [("X-OAuth-Scopes", "repo, read:org")]
            if path in ("/api/v3", "/api/v3/"):
                return self.reply(200, "{}", "application/json", scopes)
            if path == "/api/v3/user":
                return self.reply(200, json.dumps({"login": "demo"}), "application/json", scopes)
            if path == "/api/graphql":
                return self.reply(200, json.dumps({"data": {"viewer": {"login": "demo"}}}), "application/json", scopes)
            if ".git/" in path:
                return self.git(body)
        if host == ARTIFACTORY:
            prefix = "/artifactory/api/pypi/pypi"
            if path == "/artifactory/api/system/ping":
                return self.reply(200, "OK")
            if path == "/artifactory/api/system/version":
                version = {"version": "7.117.5", "revision": "1", "addons": []}
                return self.reply(200, json.dumps(version), "application/json")
            static = self.static(path)
            if static:
                return static
            if path == f"{prefix}/simple/shdemo/":
                wheel = open(os.path.join(FILES, "wheel.name")).read().strip()
                digest = open(os.path.join(FILES, "wheel.sha256")).read().strip()
                # Absolute URL, as Artifactory writes them: the client follows it as is.
                url = f"https://{ARTIFACTORY}{prefix}/packages/{wheel}#sha256={digest}"
                return self.reply(200, f'<html><body><a href="{url}">{wheel}</a></body></html>', "text/html")
            if path.startswith(f"{prefix}/packages/"):
                name = os.path.basename(path)
                return self.reply(200, open(os.path.join(FILES, name), "rb").read(), "application/octet-stream")
        return self.reply(404, "not found")

    def static(self, path):
        """Files under FILES/artifactory/ (Maven, npm, conda and RPM repositories).

        npm package metadata (/api/npm/<repo>/<name>) is stored as <name>.json,
        because <name>/ is also the directory of its tarballs.
        """
        if not path.startswith("/artifactory/") or ".." in path:
            return None
        rel = path[len("/artifactory/"):]
        if re.fullmatch(r"api/npm/[^/]+/[^/]+", rel):
            rel += ".json"
        file = os.path.join(FILES, "artifactory", rel)
        if not os.path.isfile(file):
            return None
        types = {".json": "application/json", ".xml": "application/xml", ".pom": "application/xml"}
        ctype = types.get(os.path.splitext(file)[1], "application/octet-stream")
        with open(file, "rb") as f:
            return self.reply(200, f.read(), ctype) or True

    def git(self, body):
        path, _, query = self.path.partition("?")
        env = {
            "PATH": os.environ["PATH"],
            "HOME": "/tmp",
            "GIT_PROJECT_ROOT": GIT_ROOT,
            "GIT_HTTP_EXPORT_ALL": "1",
            "PATH_INFO": path,
            "QUERY_STRING": query,
            "REQUEST_METHOD": self.command,
            "CONTENT_TYPE": self.headers.get("Content-Type", ""),
            "CONTENT_LENGTH": str(len(body)),
            "REMOTE_USER": "demo",
            "REMOTE_ADDR": "127.0.0.1",
        }
        if self.headers.get("Content-Encoding"):
            env["HTTP_CONTENT_ENCODING"] = self.headers["Content-Encoding"]
        if self.headers.get("Git-Protocol"):
            env["GIT_PROTOCOL"] = self.headers["Git-Protocol"]
        out = subprocess.run(["git", "http-backend"], input=body, env=env, capture_output=True).stdout
        sep = b"\r\n\r\n" if b"\r\n\r\n" in out else b"\n\n"
        head, _, payload = out.partition(sep)
        status, headers = 200, []
        for line in head.decode().splitlines():
            key, _, value = line.partition(":")
            if key.lower() == "status":
                status = int(value.split()[0])
            elif key:
                headers.append((key, value.strip()))
        ctype = dict((k.lower(), v) for k, v in headers).pop("content-type", "text/plain")
        extra = [(k, v) for k, v in headers if k.lower() != "content-type"]
        self.reply(status, payload, ctype, extra)

    do_GET = do_POST = do_PUT = handle_any


ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
ctx.load_cert_chain(
    os.environ.get("CERT", "/spike/upstream/certs/server.crt"),
    os.environ.get("KEY", "/spike/upstream/certs/server.key"),
)
server = ThreadingHTTPServer(("0.0.0.0", 443), Handler)
server.socket = ctx.wrap_socket(server.socket, server_side=True)
print("upstream ready", flush=True)
sys.stdout.flush()
server.serve_forever()
