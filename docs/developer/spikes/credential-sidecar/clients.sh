#!/bin/bash
# More clients through the sidecar: Maven, Gradle, npm, conda, dnf, gh, jf.
# Preparation needs internet (RPM tooling, gh/jf image, Maven's own plugins);
# the checks run on the internal network like run.sh.
# Usage: clients.sh [workdir]
source "$(dirname "$0")/lib.sh"
MAVEN=maven:3.9-eclipse-temurin-21
GRADLE=gradle:9.8.2-jdk21-noble
CONDA=condaforge/miniforge3:26.9.4-0
ALMA=almalinux:8.10-20261114
TOOLS=shspike-tools
EXTRA_VOLUMES=(shspike-m2)
EXTRA_IMAGES=($TOOLS)
prepare "${1:-$(mktemp -d)}"

echo "== Preparing (internet): RPM repository, gh + jf image, Maven plugin cache"
pull $DEV $MAVEN $GRADLE $CONDA $ALMA
docker run --rm -e OWNER="$(id -u):$(id -g)" -v "$WORK/upstream/files/artifactory:/out" \
  -v "$HERE/build-rpm.sh:/build-rpm.sh:ro" $ALMA bash /build-rpm.sh
docker build -q --build-arg BASE=$DEV -t $TOOLS -f "$HERE/tools.Dockerfile" "$HERE" >/dev/null
docker run --rm -v shspike-m2:/root/.m2 $MAVEN mvn -B -q \
  org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get -Dartifact=junit:junit:4.13.2 -Dtransitive=false

start_stack
echo "== Maven";  in_pod $MAVEN -v shspike-m2:/root/.m2 -- bash /spike/maven.sh
echo "== Gradle"; in_pod $GRADLE -- bash /spike/gradle.sh
echo "== npm";    in_pod $DEV -- bash /spike/npm.sh
echo "== conda";  in_pod $CONDA -- bash /spike/conda.sh
echo "== dnf (AlmaLinux 8)"; in_pod $ALMA -- bash /spike/dnf.sh
echo "== gh and jf"; in_pod $TOOLS -- bash /spike/tools.sh

echo "== What the upstream saw"
docker logs shspike-upstream 2>&1 | sed -E 's/ auth=/\t/' | sort | uniq -c
