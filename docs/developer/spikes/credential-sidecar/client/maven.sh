#!/bin/bash
# Maven image (eclipse-temurin). Plugins are cached in /root/.m2 beforehand;
# the artifact comes from the fake Artifactory through the sidecar.
source /spike/checks.sh
mkdir -p /tmp/m && cat > /tmp/m/settings.xml <<'XML'
<settings>
  <mirrors><mirror><id>central</id><mirrorOf>*</mirrorOf>
    <url>https://eu.artifactory.swg-devops.com/artifactory/maven-local</url></mirror></mirrors>
  <servers><server><id>central</id><username>demo</username>
    <password>${env.ARTIFACTORY_TOKEN}</password></server></servers>
</settings>
XML
GET=(mvn -B -q -U -s /tmp/m/settings.xml org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get -Dartifact=com.example:shdemo:0.1 -Dtransitive=false)
echo "java: $(readlink -f "$JAVA_HOME/lib/security/cacerts")"
refuse "no CA installed (sanity)" "${GET[@]}"
install_ca_debian
try "CA in the system store only (update-ca-certificates)" "${GET[@]}"
keytool -importcert -noprompt -cacerts -storepass changeit -alias silicon-harbor -file /spike/sh-ca.crt >/dev/null 2>&1
check "CA imported into Java's cacerts (keytool)" "${GET[@]}"
check "artifact in the local repository" ls /root/.m2/repository/com/example/shdemo/0.1/shdemo-0.1.jar
check "java accepts github.ibm.com (intercepted)" java /spike/Check.java https://github.ibm.com/api/v3/user
refuse "java rejects rogue.example.com" java /spike/Check.java https://rogue.example.com/
summary
