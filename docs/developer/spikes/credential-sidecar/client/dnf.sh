#!/bin/bash
# AlmaLinux 8: dnf install from an Artifactory RPM repository, placeholder as password.
source /spike/checks.sh
cat > /etc/yum.repos.d/sh.repo <<REPO
[sh]
name=Silicon Harbor spike
baseurl=https://eu.artifactory.swg-devops.com/artifactory/rpm-local
username=demo
password=$ARTIFACTORY_TOKEN
gpgcheck=0
REPO
INSTALL=(dnf -q -y --disablerepo='*' --enablerepo=sh --setopt=sh.retries=1 install shdemo)
refuse "no CA installed (sanity)" "${INSTALL[@]}"
cp /spike/sh-ca.crt /etc/pki/ca-trust/source/anchors/silicon-harbor.crt && update-ca-trust
check "CA in the system store (update-ca-trust)" "${INSTALL[@]}"
check "package installed" cat /usr/share/shdemo/message.txt
summary
