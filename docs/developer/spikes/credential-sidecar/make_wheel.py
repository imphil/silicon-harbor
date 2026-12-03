"""Builds a minimal pure-Python wheel shdemo-0.1 into the directory given as argv[1]."""

import base64
import hashlib
import os
import sys
import zipfile

out = sys.argv[1]
name = "shdemo-0.1-py3-none-any.whl"
files = {
    "shdemo/__init__.py": b'MESSAGE = "installed through the credential proxy"\n',
    "shdemo-0.1.dist-info/METADATA": b"Metadata-Version: 2.1\nName: shdemo\nVersion: 0.1\n",
    "shdemo-0.1.dist-info/WHEEL": b"Wheel-Version: 1.0\nGenerator: spike\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
}


def digest(data):
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()


record = "".join(f"{p},{digest(d)},{len(d)}\n" for p, d in files.items())
record += "shdemo-0.1.dist-info/RECORD,,\n"
path = os.path.join(out, name)
with zipfile.ZipFile(path, "w") as z:
    for p, d in files.items():
        z.writestr(p, d)
    z.writestr("shdemo-0.1.dist-info/RECORD", record)
with open(path, "rb") as f:
    sha = hashlib.sha256(f.read()).hexdigest()
open(os.path.join(out, "wheel.name"), "w").write(name + "\n")
open(os.path.join(out, "wheel.sha256"), "w").write(sha + "\n")
print(name, sha)
