#!/usr/bin/env bash
# Builds mod_jhp.so with the Apache extension tool that ships with httpd.
#
#   ./build.sh                 # build ./mod_jhp.so
#   ./build.sh --install       # build and install into the Apache module dir
#   APXS=/opt/httpd/bin/apxs ./build.sh
#
# Requirements: Apache httpd 2.4 development headers (apxs), a C compiler.

set -euo pipefail
cd "$(dirname "$0")"

find_apxs() {
  if [ -n "${APXS:-}" ]; then echo "$APXS"; return; fi
  for candidate in apxs apxs2 /usr/bin/apxs /usr/sbin/apxs /usr/local/apache2/bin/apxs; do
    if command -v "$candidate" >/dev/null 2>&1; then command -v "$candidate"; return; fi
    if [ -x "$candidate" ]; then echo "$candidate"; return; fi
  done
  return 1
}

if ! APXS_BIN=$(find_apxs); then
  cat >&2 <<'EOF'
error: apxs not found.

Install the Apache development package first:
  Debian/Ubuntu : sudo apt-get install apache2-dev
  RHEL/CentOS   : sudo yum install httpd-devel
  macOS (brew)  : brew install httpd
  from source   : ./configure --prefix=/opt/httpd && make && make install

Then re-run this script (or set APXS=/path/to/apxs).
EOF
  exit 1
fi

echo "==> using $APXS_BIN"
"$APXS_BIN" -c -o mod_jhp.so mod_jhp.c

# libtool drops the shared object in .libs/; copy it next to the sources so the
# path is predictable for packaging and for `LoadModule .../mod_jhp.so`.
if [ -f .libs/mod_jhp.so ]; then
  cp -f .libs/mod_jhp.so mod_jhp.so
fi
echo "==> built $(pwd)/mod_jhp.so"

if [ "${1:-}" = "--install" ]; then
  echo "==> installing into $("$APXS_BIN" -q LIBEXECDIR)"
  "$APXS_BIN" -i -a -n jhp mod_jhp.so
  echo "==> add the directives from jhp.conf to your httpd.conf and restart Apache"
fi
