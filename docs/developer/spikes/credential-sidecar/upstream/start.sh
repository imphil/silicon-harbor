#!/bin/sh
# Upstream container: a bare repo org/demo.git with one commit, then the server.
set -e
git config --global init.defaultBranch main
git config --global user.name spike
git config --global user.email spike@example.invalid
mkdir -p /srv/git/org /tmp/seed
git init -q --bare /srv/git/org/demo.git
git -C /srv/git/org/demo.git config http.receivepack true
cd /tmp/seed && git init -q && echo hello > README && git add README && git commit -qm initial
git push -q /srv/git/org/demo.git main
exec python3 -u /spike/upstream/server.py
