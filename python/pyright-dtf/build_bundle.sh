#!/usr/bin/env bash
# Builds the pyright-dtf CLI and bundles it into the Python package.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"

cli_version="$(node -p "require('$repo_root/packages/pyright/package.json').version")"
pkg_version="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$script_dir/pyproject.toml" | head -n 1)"

if [ "$cli_version" != "$pkg_version" ]; then
    echo "Version mismatch: packages/pyright is $cli_version but pyproject.toml is $pkg_version" >&2
    exit 1
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

if [ "${1:-}" = "--from-tarball" ]; then
    tarball="$2"
    if [ ! -f "$tarball" ]; then
        echo "Tarball not found: $tarball" >&2
        exit 1
    fi
else
    pnpm --dir "$repo_root/packages/pyright" pack --pack-destination "$tmp_dir" >/dev/null
    tarball="$(ls "$tmp_dir"/pyright-dtf-cli-*.tgz)"
fi

tar -xzf "$tarball" -C "$tmp_dir"

bundle_dir="$script_dir/src/pyright_dtf/_cli"
rm -rf "$bundle_dir"
mkdir -p "$(dirname "$bundle_dir")"
mv "$tmp_dir/package" "$bundle_dir"

cp "$repo_root/LICENSE.txt" "$script_dir/LICENSE.txt"

echo "Bundled pyright-dtf-cli $cli_version into $bundle_dir"
