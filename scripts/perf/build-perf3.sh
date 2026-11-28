#!/bin/zsh
# Isolated, unsigned, low-priority build. Set MYCMUX_PERF3_OUTPUT_DIR to override the output directory.
set -u
export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
script=${0:A}
repo_root=${script:h:h:h}
cd -- "$repo_root" || exit 1
helper="$repo_root/scripts/perf/perf3_output.py"
root=$(python3 -B "$helper" "$repo_root") || exit 1
mkdir -p -- "$root/results" || exit 1
stamp=$(date +%Y%m%d-%H%M%S)
log="$root/results/build-$stamp.log"
head=$(git rev-parse HEAD) || exit 1
echo "head $head" > "$log"
start=$(date +%s)
VITE_E2E=1 nice -n 10 npm run tauri -- build --target aarch64-apple-darwin --bundles app --no-sign --features e2e \
  --config '{"identifier":"com.miyazaki.mycmux.e2e","bundle":{"createUpdaterArtifacts":false}}' >> "$log" 2>&1
code=$?
app=src-tauri/target/aarch64-apple-darwin/release/bundle/macos/mycmux.app
if [ $code -eq 0 ] && [ -d "$app" ]; then
  mkdir -p "$root/_old"
  [ -d "$root/mycmux-e2e.app" ] && mv "$root/mycmux-e2e.app" "$root/_old/mycmux-e2e-$stamp.app"
  cp -R "$app" "$root/mycmux-e2e.app"
fi
end=$(date +%s)
python3 -B "$helper" "$root" "$code" "$((end-start))" "$head" "$log" || exit 1
exit $code
