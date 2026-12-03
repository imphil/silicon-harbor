#!/bin/sh
# Init step (NET_ADMIN, in the sidecar's network namespace): send outbound
# TCP 443 to Envoy, except Envoy's own traffic (uid 101) and loopback.
set -eu
iptables -t nat -N SH_OUT
iptables -t nat -A SH_OUT -m owner --uid-owner 101 -j RETURN
iptables -t nat -A SH_OUT -d 127.0.0.0/8 -j RETURN
iptables -t nat -A SH_OUT -p tcp --dport 443 -j REDIRECT --to-ports 15001
iptables -t nat -A OUTPUT -p tcp -j SH_OUT
iptables -t nat -S SH_OUT
