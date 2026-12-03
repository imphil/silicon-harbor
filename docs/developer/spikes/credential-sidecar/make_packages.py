"""Builds the packages the fake Artifactory serves, into the directory in argv[1].

- PyPI: shdemo-0.1-py3-none-any.whl (+ wheel.name, wheel.sha256)
- Maven: artifactory/maven-local/com/example/shdemo/0.1/ (pom, jar, sha1s)
- npm: artifactory/api/npm/npm/shdemo.json (metadata) and the tarball
- conda: artifactory/api/conda/conda-local/{noarch,linux-64}/repodata.json and
  noarch/shdemo-0.1-0.tar.bz2

Download URLs in metadata are absolute, as Artifactory writes them.
"""

import base64
import hashlib
import io
import json
import os
import sys
import tarfile
import zipfile

OUT = sys.argv[1]
BASE = "https://eu.artifactory.swg-devops.com/artifactory"
MESSAGE = "installed through the credential proxy"


def write(rel, data):
    path = os.path.join(OUT, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    return data


def b64digest(data):
    return base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()


def zipped(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def tarred(files, mode):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode=mode) as t:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 1700000000
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def pypi():
    files = {
        "shdemo/__init__.py": f'MESSAGE = "{MESSAGE}"\n'.encode(),
        "shdemo-0.1.dist-info/METADATA": b"Metadata-Version: 2.1\nName: shdemo\nVersion: 0.1\n",
        "shdemo-0.1.dist-info/WHEEL": b"Wheel-Version: 1.0\nGenerator: spike\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    record = "".join(f"{p},sha256={b64digest(d)},{len(d)}\n" for p, d in files.items())
    files["shdemo-0.1.dist-info/RECORD"] = (record + "shdemo-0.1.dist-info/RECORD,,\n").encode()
    name = "shdemo-0.1-py3-none-any.whl"
    wheel = write(name, zipped(files))
    write("wheel.name", (name + "\n").encode())
    write("wheel.sha256", (hashlib.sha256(wheel).hexdigest() + "\n").encode())


def maven():
    d = "artifactory/maven-local/com/example/shdemo/0.1"
    pom = write(f"{d}/shdemo-0.1.pom", b"""<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>shdemo</artifactId>
  <version>0.1</version>
</project>
""")
    jar = write(f"{d}/shdemo-0.1.jar", zipped({
        "META-INF/MANIFEST.MF": b"Manifest-Version: 1.0\n\n",
        "shdemo.txt": MESSAGE.encode() + b"\n",
    }))
    for name, data in (("shdemo-0.1.pom", pom), ("shdemo-0.1.jar", jar)):
        write(f"{d}/{name}.sha1", hashlib.sha1(data).hexdigest().encode())


def npm():
    tgz = tarred({
        "package/package.json": json.dumps({"name": "shdemo", "version": "0.1.0", "main": "index.js"}).encode(),
        "package/index.js": f'module.exports = "{MESSAGE}";\n'.encode(),
    }, "w:gz")
    repo = "artifactory/api/npm/npm"
    write(f"{repo}/shdemo/-/shdemo-0.1.0.tgz", tgz)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(tgz).digest()).decode()
    meta = {
        "name": "shdemo",
        "dist-tags": {"latest": "0.1.0"},
        "versions": {"0.1.0": {
            "name": "shdemo",
            "version": "0.1.0",
            "main": "index.js",
            "dist": {
                "tarball": f"{BASE}/api/npm/npm/shdemo/-/shdemo-0.1.0.tgz",
                "integrity": integrity,
                "shasum": hashlib.sha1(tgz).hexdigest(),
            },
        }},
    }
    write(f"{repo}/shdemo.json", json.dumps(meta).encode())


def conda():
    payload = MESSAGE.encode() + b"\n"
    index = {
        "name": "shdemo", "version": "0.1", "build": "0", "build_number": 0,
        "depends": [], "license": "MIT", "noarch": "generic", "subdir": "noarch",
        "platform": None, "arch": None, "timestamp": 1700000000000,
    }
    paths = {"paths_version": 1, "paths": [{
        "_path": "share/shdemo/message.txt", "path_type": "hardlink",
        "sha256": hashlib.sha256(payload).hexdigest(), "size_in_bytes": len(payload),
    }]}
    pkg = tarred({
        "info/index.json": json.dumps(index).encode(),
        "info/paths.json": json.dumps(paths).encode(),
        "info/files": b"share/shdemo/message.txt\n",
        "share/shdemo/message.txt": payload,
    }, "w:bz2")
    channel = "artifactory/api/conda/conda-local"
    fn = "shdemo-0.1-0.tar.bz2"
    write(f"{channel}/noarch/{fn}", pkg)
    record = dict(index, md5=hashlib.md5(pkg).hexdigest(), sha256=hashlib.sha256(pkg).hexdigest(), size=len(pkg))
    write(f"{channel}/noarch/repodata.json", json.dumps({
        "info": {"subdir": "noarch"}, "packages": {fn: record}, "packages.conda": {}, "repodata_version": 1,
    }).encode())
    write(f"{channel}/linux-64/repodata.json", json.dumps({
        "info": {"subdir": "linux-64"}, "packages": {}, "packages.conda": {}, "repodata_version": 1,
    }).encode())


pypi()
maven()
npm()
conda()
print("packages written to", OUT)
