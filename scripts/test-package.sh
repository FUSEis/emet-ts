#!/usr/bin/env bash
# Packs the SDK, or takes a tarball already packed, and checks it as a customer receives it: its files, no runtime
# dependencies, and an install in a clean folder imported from ES modules and from CommonJS.
# Usage: scripts/test-package.sh [emet-sdk-X.Y.Z.tgz]
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if [ $# -ge 1 ]; then
  tarball="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
else
  (cd "$root" && npm run build >/dev/null)
  tarball="$work/$(cd "$root" && npm pack --silent --pack-destination "$work")"
fi
version="$(node -p 'require(process.argv[1]).version' "$root/package.json")"
echo "Checking $(basename "$tarball") for version $version"

# Only the build, the README, the license and the changelog
unexpected="$(tar -tzf "$tarball" | grep -vE '^package/(dist/.+\.(js|d\.ts)|README\.md|LICENSE|CHANGELOG\.md|package\.json)$' || true)"
if [ -n "$unexpected" ]; then
  echo "Unexpected files in the package:"
  echo "$unexpected"
  exit 1
fi
tar -tzf "$tarball" | grep -x 'package/dist/index.js' >/dev/null

# No runtime dependencies: everything it needs is Node's own or a peer the app already has
tar -xzf "$tarball" -C "$work" package/package.json
node -e '
  const pkg = require(process.argv[1]);
  if (pkg.dependencies && Object.keys(pkg.dependencies).length) throw new Error("runtime dependencies: " + Object.keys(pkg.dependencies));
' "$work/package/package.json"

app="$work/app"
mkdir "$app"
cd "$app"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund "$tarball" @opentelemetry/api @opentelemetry/sdk-trace-base

node --input-type=module -e '
  import { configure, flush, report, turn, VERSION, writeDeliveryFile } from "emet-sdk";
  if (VERSION !== process.argv[1]) throw new Error(`ESM reports ${VERSION}, the package is ${process.argv[1]}`);
  for (const f of [configure, flush, report, turn, writeDeliveryFile]) if (typeof f !== "function") throw new Error("missing export");
  // Without a key: one line, and a processor that does nothing
  const processor = configure();
  if (typeof processor.onStart !== "function") throw new Error("configure() returned no processor");
  if ((await turn({ tenantRef: "t", conversationId: "c" }, async () => 42)) !== 42) throw new Error("turn() lost the result");
  if ((await flush(1000)) !== true) throw new Error("flush() with Emet off");
  console.log(`ESM import: emet-sdk ${VERSION}`);
' "$version" 2>&1 | grep -v "^Emet is off"

node -e '
  const { VERSION, turn } = require("emet-sdk");
  if (VERSION !== process.argv[1]) throw new Error(`CommonJS reports ${VERSION}, the package is ${process.argv[1]}`);
  if (typeof turn !== "function") throw new Error("missing export");
  console.log(`CommonJS require: emet-sdk ${VERSION}`);
' "$version"

echo "The package is good."
