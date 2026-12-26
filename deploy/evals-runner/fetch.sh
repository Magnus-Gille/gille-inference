#!/bin/bash
# Fetches what an eval run needs, before any model code runs (INFER-677). Runs in
# gille-evals-fetch.service as its own account, with internet but no local network, no key and no
# access to results. The runner sees the outcome read-only.
set -euo pipefail
cd /var/lib/gille-evals/fetched
umask 022

OPENCODE_VERSION=2.6.7
OPENCODE_URL=https://github.com/anomalyco/opencode/releases/download/v$OPENCODE_VERSION/opencode-linux-x64.tar.gz
OPENCODE_SHA256=528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217
PI_VERSION=1.11.0
PI_SOURCE=/usr/local/lib/gille-evals/pi   # package.json and package-lock.json, from the reviewed commit
OWNER_URL=https://github.com/Magnus-Gille
REPOS=${REPOS:-gille-inference munin-memory hugin grimnir tokenatlas}   # public; replay/manifests in evals
NODE_REPOS=" gille-inference munin-memory hugin "

mkdir -p repos deps
rm -rf deps/.new.*

if [ "$(cat "deps/opencode-$OPENCODE_VERSION/.sha256" 2>/dev/null)" != "$OPENCODE_SHA256" ]; then
  new=$(mktemp -d deps/.new.XXXXXX)
  curl -fsSL --retry 3 --max-time 900 -o "$new/opencode.tgz" "$OPENCODE_URL"
  echo "$OPENCODE_SHA256  $new/opencode.tgz" | sha256sum -c --quiet
  mkdir "$new/bin"
  tar -xzf "$new/opencode.tgz" -C "$new/bin" --no-same-owner opencode
  rm "$new/opencode.tgz"
  echo "$OPENCODE_SHA256" > "$new/.sha256"
  chmod 755 "$new"
  rm -rf "deps/opencode-$OPENCODE_VERSION"
  mv "$new" "deps/opencode-$OPENCODE_VERSION"
fi

pi_lock=$(sha256sum < "$PI_SOURCE/package-lock.json")
if [ "$(cat "deps/pi-$PI_VERSION/.lock" 2>/dev/null)" != "$pi_lock" ]; then
  new=$(mktemp -d deps/.new.XXXXXX)
  cp "$PI_SOURCE/package.json" "$PI_SOURCE/package-lock.json" "$new/"
  (cd "$new" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error)
  # Its own bin directory: node_modules/.bin would put the commands of every dependency on the PATH.
  mkdir "$new/bin"
  ln -s ../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js "$new/bin/pi"
  # Read, not run: this unit has internet and can write everything that is fetched.
  [ "$(node -p 'require(process.argv[1]).version' "$PWD/$new/node_modules/@earendil-works/pi-coding-agent/package.json")" = "$PI_VERSION" ] \
    || { echo "pi is not version $PI_VERSION"; exit 1; }
  echo "$pi_lock" > "$new/.lock"
  chmod 755 "$new"
  rm -rf "deps/pi-$PI_VERSION"
  mv "$new" "deps/pi-$PI_VERSION"
fi

for repo in $REPOS; do
  if [ ! -d "repos/$repo" ]; then
    rm -rf "repos/.new"
    git clone -q --bare "$OWNER_URL/$repo.git" repos/.new
    mv repos/.new "repos/$repo"
  fi
  # The default branch only and never forced: an answer key must not change under a frozen manifest.
  branch=$(git -C "repos/$repo" symbolic-ref --short HEAD)
  git -C "repos/$repo" fetch -q origin "$branch:$branch"
  head=$(git -C "repos/$repo" rev-parse "$branch")
  echo "$repo $head"
  case $NODE_REPOS in *" $repo "*) ;; *) continue ;; esac
  lock=$(git -C "repos/$repo" show "$head:package-lock.json" | sha256sum | cut -c1-16)
  # One directory per lock file, so a refresh never changes the dependencies a plan names.
  [ ! -d "deps/$repo-$lock" ] || { echo "  deps/$repo-$lock"; continue; }
  new=$(mktemp -d deps/.new.XXXXXX)
  git -C "repos/$repo" archive "$head" | tar -x -C "$new"
  (cd "$new" && npm ci --no-audit --no-fund --loglevel=error)
  # Only the packages: the rest of the tree is repo content, which a trial must not see.
  mkdir "$new.keep" && mv "$new/node_modules" "$new.keep/" && rm -rf "$new"
  chmod 755 "$new.keep"
  mv "$new.keep" "deps/$repo-$lock"
  echo "  deps/$repo-$lock"
done
