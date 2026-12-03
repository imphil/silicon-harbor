#!/bin/bash
# Gradle image: resolves com.example:shdemo:0.1 with the placeholder as password.
source /spike/checks.sh
mkdir -p /tmp/g && cd /tmp/g && echo "rootProject.name = 'spike'" > settings.gradle && cat > build.gradle <<'GRADLE'
repositories {
  maven {
    url = 'https://eu.artifactory.swg-devops.com/artifactory/maven-local'
    credentials { username = 'demo'; password = System.getenv('ARTIFACTORY_TOKEN') }
  }
}
configurations { fetch }
dependencies { fetch 'com.example:shdemo:0.1' }
tasks.register('fetch') { def files = configurations.fetch; doLast { files.each { println it.name } } }
GRADLE
RUN=(gradle --no-daemon -q --refresh-dependencies fetch)
export GRADLE_USER_HOME=/tmp/gradle-home
install_ca_debian
try "CA in the system store only (update-ca-certificates)" "${RUN[@]}"
keytool -importcert -noprompt -cacerts -storepass changeit -alias silicon-harbor -file /spike/sh-ca.crt >/dev/null 2>&1
check "CA imported into Java's cacerts (keytool)" "${RUN[@]}"
check "java accepts github.ibm.com (intercepted)" java /spike/Check.java https://github.ibm.com/api/v3/user
refuse "java rejects rogue.example.com" java /spike/Check.java https://rogue.example.com/
summary
