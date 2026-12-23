#!/usr/bin/env bash
# Installs each tool of mise.toml on its own (one failure hides no other), then runs it twice:
# through mise, and through mise's shims with a bare PATH, as an editor started from the desktop would.
# usage: check.sh  (MISE_DATA_DIR says where)
# The list goes where the recipe would put it: a file of its own in mise's user-level configuration.
mkdir -p "$MISE_CONFIG_DIR/conf.d" elsewhere; cp tools.toml "$MISE_CONFIG_DIR/conf.d/kixit.toml"
grep -E '^("?[a-z])' tools.toml | cut -d= -f1 | tr -d '" ' > tools.txt
mkdir -p logs
one() { n=$(echo "$1" | tr '/:' '__'); if mise install "$1" > "logs/$n.txt" 2>&1; then echo "installed $1"; else echo "FAILED $1: $(grep -vE '^\s*$|MISE_VERBOSE' "logs/$n.txt" | tail -2 | tr '\n' ' ' | cut -c1-300)"; fi; }
export -f one
one uv  # pdm, poetry and hatch are installed with it
grep -vx uv tools.txt | tr '\n' '\0' | xargs -0 -P 4 -I{} bash -c 'one "$1"' _ {}
mise reshim
shims="$MISE_DATA_DIR/shims"; command -v cygpath > /dev/null && shims="$(cygpath -u "$MISE_DATA_DIR")/shims"
case "$(uname -s)" in MINGW*|MSYS*) bare="$shims:$(dirname "$(command -v mise)"):/usr/bin:/c/Windows/System32"  # its shims call mise.exe;; *) bare="$shims:/usr/bin:/bin";; esac
run() { # name, command...
  local name=$1; shift
  a=$(mise exec -- "$@" 2>&1 < /dev/null) && ra=ok || ra="exit $?"
  b=$(PATH="$bare" "$@" 2>&1 < /dev/null) && rb=ok || rb="exit $?"
  [ "$rb" = ok ] || rb="$rb ($(echo "$b" | tail -2 | tr "\n" " " | cut -c1-160))"
  where=$(PATH="$bare" command -v "$1"); case "$where" in "$shims"/*) ;; *) rb="$rb, not mise's: ${where:-nowhere}";; esac
  echo "$name | mise: $ra | bare PATH: $rb | $(echo "$a" | grep -E '[0-9]\.[0-9]|[0-9]{4}' | head -1 | cut -c1-90)"
}
echo "--- runs, from an unrelated folder"
cd elsewhere
run llama.cpp llama-server --version
for t in shellcheck shfmt biome tombi hadolint ast-grep actionlint zizmor gh uv pdm poetry hatch pixi just direnv pi sqruff; do run $t $t --version; done
printf 'FROM alpine\nrun   echo hi\n' > Dockerfile
run dockerfmt dockerfmt Dockerfile
run cargo-llvm-cov cargo-llvm-cov llvm-cov --version
