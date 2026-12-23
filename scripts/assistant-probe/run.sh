#!/bin/sh
set -eu
cd "$(dirname "$0")"
unset NODE_OPTIONS NODE_PATH MXC_FFI_DIR
exec ./runtime/node probe.mjs
