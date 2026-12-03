# The dev image plus gh (Debian) and jf (JFrog's signed apt repository).
ARG BASE
FROM ${BASE}
RUN apt-get update -qq \
 && apt-get install -y -qq gh >/dev/null \
 && curl -fsSL https://releases.jfrog.io/artifactory/api/v2/repositories/jfrog-debs/keyPairs/primary/public \
    | gpg --dearmor -o /usr/share/keyrings/jfrog.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/jfrog.gpg] https://releases.jfrog.io/artifactory/jfrog-debs focal contrib" \
    > /etc/apt/sources.list.d/jfrog.list \
 && apt-get update -qq && apt-get install -y -qq jfrog-cli-v2-jf >/dev/null \
 && rm -rf /var/lib/apt/lists/*
