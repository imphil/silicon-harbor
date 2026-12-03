# Sourced by the client scripts. check: must succeed; refuse: must fail;
# try: report either way (for exploring which trust setup a tool needs).
FAILS=0
show() { [ -n "$1" ] && printf '%s\n' "$1" | sed 's/^/      /' | tail -${2:-4}; }
check() {
  local desc=$1; shift
  if out=$("$@" 2>&1); then echo "PASS  $desc"; else echo "FAIL  $desc"; FAILS=$((FAILS + 1)); fi
  show "$out"
}
refuse() {
  local desc=$1; shift
  if out=$("$@" 2>&1); then echo "FAIL  $desc"; FAILS=$((FAILS + 1)); else echo "PASS  $desc"; fi
  show "$out" 2
}
try() {
  local desc=$1; shift
  if out=$("$@" 2>&1); then echo "WORKS $desc"; else echo "FAILS $desc"; fi
  show "$out" 2
}
install_ca_debian() {
  cp /spike/sh-ca.crt /usr/local/share/ca-certificates/silicon-harbor.crt
  update-ca-certificates >/dev/null 2>&1
}
summary() { [ $FAILS -eq 0 ] && echo "ALL PASSED" || echo "$FAILS FAILED"; }
