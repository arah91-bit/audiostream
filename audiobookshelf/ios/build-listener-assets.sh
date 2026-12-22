#!/bin/sh
set -eu

# Xcode launched from Finder may have a smaller PATH than the interactive shell.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$SRCROOT/.."
npm --workspace=shared run build
npm --workspace=web run build
destination="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/listener"
mkdir -p "$destination"
rsync -a --delete --exclude=sw.js web/dist/ "$destination/"
