#!/bin/sh
# Double-clickable launcher: starts the server and opens the browser.
exec node "$(dirname "$0")/scripts/launch.js" "$@"