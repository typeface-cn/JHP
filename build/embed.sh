#!/usr/bin/env bash
# Builds libjhp.so — JHP as a dlopen-able shared library.
#
#   build/embed.sh                      # uses $NODE_PREFIX (default /usr/local)
#   NODE_PREFIX=/opt/node-shared build/embed.sh
#   NODE_INCLUDE=... NODE_LIB=... build/embed.sh
#
# Requirements: a *shared* libnode (built with `./configure --shared`), its
# headers (`<prefix>/include/node`), g++ with C++20, and dist/jhp-embed.cjs
# (`node build/bundle.mjs`). The result is build/embed/libjhp.so; the host
# loads it with dlopen(), and jhp-embed.cjs sits next to it.
set -euo pipefail

cd "$(dirname "$0")/.."
root=$(pwd)

node_prefix=${NODE_PREFIX:-/usr/local}
include_dir=${NODE_INCLUDE:-$node_prefix/include/node}
lib_dir=${NODE_LIB:-$node_prefix/lib}
out=${OUT:-$root/build/embed/libjhp.so}

if [ ! -f "$include_dir/node.h" ]; then
	echo "error: node.h not found in $include_dir" >&2
	echo "       point NODE_INCLUDE at a node install built with --shared" >&2
	exit 1
fi

found_lib=""
for candidate in "$lib_dir/libnode.so" "$lib_dir/libnode.dylib"; do
	if [ -f "$candidate" ]; then
		found_lib=$candidate
		break
	fi
done
if [ -z "$found_lib" ]; then
	echo "error: no libnode.so/libnode.dylib in $lib_dir" >&2
	echo "       a stock node binary cannot be linked; build one with --shared" >&2
	exit 1
fi

if [ ! -f "$root/dist/jhp-embed.cjs" ]; then
	echo "==> bundling the engine"
	node build/bundle.mjs
fi

mkdir -p "$(dirname "$out")"
echo "==> compiling libjhp.so"
echo "    headers: $include_dir"
echo "    library: $found_lib"

# `node.h` includes <uv.h>, which some distributions keep one level up.
extra_include=()
if [ ! -f "$include_dir/uv.h" ] && [ -f "$include_dir/../uv.h" ]; then
	extra_include=(-I"$include_dir/..")
fi

g++ -std=c++20 -O2 -fPIC -shared -pthread \
	-DJHP_EMBED_BUILD=1 \
	-fvisibility=hidden -fvisibility-inlines-hidden \
	-I"$include_dir" ${extra_include[@]+"${extra_include[@]}"} \
	-o "$out" \
	native/embed/jhp_embed.cpp \
	-L"$lib_dir" -lnode \
	-Wl,-rpath,'$ORIGIN' -Wl,-rpath,"$lib_dir"

# Keep the bundle beside the library so `jhp_engine_new()` finds it by default.
cp -f "$root/dist/jhp-embed.cjs" "$(dirname "$out")/jhp-embed.cjs"

echo "==> done"
ls -lh "$out" "$(dirname "$out")/jhp-embed.cjs"
