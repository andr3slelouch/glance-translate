#!/usr/bin/env bash
# Installs the extension for the current user.
#
# Files are staged in a new directory and swapped in with `mv`, never
# overwritten in place: a running GNOME Shell keeps gschemas.compiled
# memory-mapped, and rewriting that file under it crashes the shell.
set -euo pipefail
cd "$(dirname "$0")"

UUID=$(python3 -c 'import json;print(json.load(open("metadata.json"))["uuid"])')
EXT_DIR="$HOME/.local/share/gnome-shell/extensions"
DEST="$EXT_DIR/$UUID"
STAGE="$EXT_DIR/.$UUID.new"
OLD="$EXT_DIR/.$UUID.old"

rm -rf "$STAGE" "$OLD"
mkdir -p "$STAGE/schemas"
cp metadata.json extension.js prefs.js translator.js languages.js stylesheet.css "$STAGE/"
cp schemas/*.gschema.xml "$STAGE/schemas/"
glib-compile-schemas --strict "$STAGE/schemas/"

[ -e "$DEST" ] && mv "$DEST" "$OLD"
mv "$STAGE" "$DEST"
rm -rf "$OLD"   # the running shell keeps its open copy until it restarts

echo "Installed to $DEST"
echo
echo "Log out and back in to load the new version (GNOME Shell can't reload extension code)."
echo "First time? Enable it after logging in with:"
echo "  gnome-extensions enable $UUID"
