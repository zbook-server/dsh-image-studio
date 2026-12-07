#!/usr/bin/env bash
# Release the version in package.json: tests, build, npm pack, then a GitHub
# release v<version> carrying the tarball (needs `gh` logged in with push rights).
#   npm run release
#   PREBUILT_TARBALL=/path/dsh-image-studio-<version>.tgz npm run release   # publish an already packed file
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
version="$(node -p "require('./package.json').version")"
tag="v${version}"
tarball="dsh-image-studio-${version}.tgz"
if [[ -n "$(git status --porcelain)" ]]; then echo "working tree is not clean" >&2; exit 1; fi
rm -f ./*.tgz
npm test
if [[ -n "${PREBUILT_TARBALL:-}" ]]; then
  # Publish exactly this file (the build is not byte-reproducible: CSS class map order varies).
  cp "$PREBUILT_TARBALL" "$tarball"
else
  npm run build
  npm pack
fi
sha256sum "$tarball"
repo="$(gh repo view --json nameWithOwner -q .nameWithOwner)"
gh release create "$tag" "$tarball" --repo "$repo" --title "dsh-image-studio ${version}" \
  --notes "dsh-image-studio ${version}. Install in dsh: Plugins > Add plugin with https://github.com/${repo}/releases/download/${tag}/${tarball}"
echo "https://github.com/${repo}/releases/download/${tag}/${tarball}"
