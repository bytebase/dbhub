#!/bin/sh
set -eu
cd "$(dirname "$0")"
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
# The release adapter has a compile-time limit. Change it only in a test copy.
sed 's/const limit = 128/const limit = 256/' limit.go > "$temp/limit.go"
printf '{"Replace":{"%s/limit.go":"%s/limit.go"}}' "$PWD" "$temp" > "$temp/overlay.json"
GOOS=js GOARCH=wasm CGO_ENABLED=0 GOWORK=off go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w" -overlay "$temp/overlay.json" -o "$temp/higher.wasm" .
node verify.mjs "$temp/higher.wasm"
