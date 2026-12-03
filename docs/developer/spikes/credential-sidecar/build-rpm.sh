#!/bin/bash
# Runs in AlmaLinux 8 with internet: builds a noarch RPM and its repository
# into /out/rpm-local, owned by $OWNER.
set -euo pipefail
dnf -q -y install rpm-build createrepo_c >/dev/null
mkdir -p /root/rpmbuild/SPECS
cat > /root/rpmbuild/SPECS/shdemo.spec <<'SPEC'
Name: shdemo
Version: 0.1
Release: 1
Summary: Credential sidecar spike
License: MIT
BuildArch: noarch
%description
Spike package.
%install
mkdir -p %{buildroot}/usr/share/shdemo
echo "installed through the credential proxy" > %{buildroot}/usr/share/shdemo/message.txt
%files
/usr/share/shdemo/message.txt
SPEC
rpmbuild -bb --quiet /root/rpmbuild/SPECS/shdemo.spec
mkdir -p /out/rpm-local
cp /root/rpmbuild/RPMS/noarch/*.rpm /out/rpm-local/
createrepo_c -q /out/rpm-local
chown -R "$OWNER" /out/rpm-local
