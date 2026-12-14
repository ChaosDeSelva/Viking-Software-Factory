#!/usr/bin/env bash
set -euo pipefail

repo="${VIKING_SOURCE:-$(cd "$(dirname "$0")/../.." && pwd -P)}"
managed_root="${VIKING_HOME:-$HOME/Library/Application Support/Viking Factory}"
viking="${VIKING_CLI:-$HOME/.local/bin/viking}"
if [[ -z "${VIKING_CLI:-}" && ! -x "$viking" ]]; then
  viking="/Applications/Viking Factory.app/Contents/Resources/viking"
fi
skip_build=false
copy_access=false
companion=""
while (( $# )); do
  case "$1" in
    --companion)
      if [[ $# -lt 2 || ! -x "$2/Contents/Resources/viking" ]]; then
        echo "Expected --companion followed by a built Viking Factory app bundle." >&2
        exit 2
      fi
      companion=$(cd "$2" && pwd -P)
      shift ;;
    --skip-build) skip_build=true ;;
    --offline) export npm_config_offline=true PNPM_CONFIG_OFFLINE=true COREPACK_ENABLE_NETWORK=0 ;;
    --copy-access) copy_access=true ;;
    *) echo "Usage: $0 [--companion APP] [--skip-build] [--offline] [--copy-access]" >&2; exit 2 ;;
  esac
  shift
done
if [[ -n "$companion" && -z "${VIKING_CLI:-}" ]]; then
  viking="$companion/Contents/Resources/viking"
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/viking-local-install.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cp "$managed_root/current.json" "$work/starting-receipt.json"
python3 -I - "$work/starting-receipt.json" "$managed_root/releases" > "$work/plan" <<'PY'
import json, re, sys
from pathlib import Path

receipt = json.loads(Path(sys.argv[1]).read_bytes())
releases = Path(sys.argv[2])
version = receipt['version']
components = receipt['components']
known = {'core', 'companion', 'bifrost', 'hulder', 'skidbladnir'}
if 'core' not in components or not set(components) <= known:
    raise SystemExit('Unrecognized installed components')
if not re.fullmatch(r'[0-9A-Za-z.+-]+', version) or not (releases / version / 'core').is_dir():
    raise SystemExit('Invalid active release')
# Keep the upstream major/minor/patch and prerelease. A new public patch stays eligible.
base = version.split('+', 1)[0]
prefix = base + '+local.'
numbers = [int(p.name[len(prefix):]) for p in releases.iterdir()
           if p.name.startswith(prefix) and p.name[len(prefix):].isascii()
           and p.name[len(prefix):].isdigit()]
next_version = prefix + str(max(numbers, default=0) + 1)
print(version, next_version, *components)
PY
read -r -a plan < "$work/plan"
current="${plan[0]}"
next="${plan[1]}"
components=("${plan[@]:2}")
release="$managed_root/releases/$current"
if [[ -n "$companion" ]] && ! printf '%s\n' "${components[@]}" | grep -Fxq companion; then
  echo "Install the companion component before replacing it." >&2
  exit 1
fi
echo "Preparing local factory $next from $current"

if ! "$skip_build"; then
  (cd "$repo" && ./build.sh)
fi

# The packager requires the standalone Node distribution and npm layout from the release.
mkdir -p "$work/node/bin" "$work/node/lib/node_modules"
# Reusing the installed inode avoids a slow macOS first launch. The packager copies it into the release.
ln -L "$release/core/node" "$work/node/bin/node" 2>/dev/null || cp "$release/core/node" "$work/node/bin/node"
cp -R "$release/core/npm-runtime" "$work/node/lib/node_modules/npm"
cp "$release/core/NODE-LICENSE" "$work/node/LICENSE"
packager=(python3 -I "$repo/manager/scripts/package-runtime.py"
          --source "$repo" --output "$work/bundle" --version "$next" --skip-build)
for component in "${components[@]}"; do
  case "$component" in
    bifrost) packager+=(--bifrost "$release/bifrost/bifrost") ;;
    hulder) packager+=(--hulder "$release/hulder/Hulder.app") ;;
    companion) packager+=(--companion "${companion:-$release/companion/Viking Factory.app}") ;;
  esac
done
(cd "$repo" && PATH="$work/node/bin:$PATH" "${packager[@]}")

manifest="$work/bundle/factory-manifest.json"
python3 -I - "$manifest" "$next" "${components[@]}" <<'PY'
import json, sys

with open(sys.argv[1]) as source:
    manifest = json.load(source)
desired = set(sys.argv[3:])
selected = {p['id'] for p in manifest['packages'] if p['required'] or p['id'] in desired}
if manifest['version'] != sys.argv[2] or selected != desired:
    raise SystemExit('The package selection does not match the installed components')
PY

run_manager() {
  local attempt
  for attempt in 1 2 3 4 5; do
    if [[ "$1" == install ]] && ! cmp -s "$managed_root/current.json" "$work/starting-receipt.json"; then
      echo "The active release changed during packaging. Run the installer again." >&2
      return 1
    fi
    if "$viking" "$@" 2>"$work/manager-error"; then
      cat "$work/manager-error" >&2
      return 0
    fi
    cat "$work/manager-error" >&2
    [[ $attempt -lt 5 ]] && grep -Fq 'Another manager command is running' "$work/manager-error" || return 1
    sleep 3
  done
}
run_manager install "$manifest" "${components[@]}"
run_manager status > "$work/status.json"
python3 -I - "$work/status.json" "$next" "${components[@]}" <<'PY'
import json, sys

with open(sys.argv[1]) as source:
    status = json.load(source)
receipt = status['installation']
if status['pending_recovery'] or receipt['version'] != sys.argv[2] or set(receipt['components']) != set(sys.argv[3:]):
    raise SystemExit('Factory status does not match the requested install')
for service in ('core', 'skidbladnir'):
    if status[service + '_loaded'] and not status[service + '_healthy']:
        raise SystemExit('Installed ' + receipt['version'] + ' but ' + service + ' is unhealthy')
print('Installed local factory ' + receipt['version'] + '.')
PY
if "$copy_access"; then
  run_manager access | python3 -I -c 'import json,sys;sys.stdout.write(json.load(sys.stdin)["heimdallToken"])' | pbcopy
  echo "Heimdall access token copied to the clipboard."
fi
