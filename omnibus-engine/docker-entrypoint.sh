#!/bin/sh
set -eu

# The engine image defaults to root for compatibility. Set PUID/PGID to run it as a host user.
if [ "$(id -u)" -eq 0 ]; then
    PUID=${PUID:-0}
    PGID=${PGID:-0}
else
    PUID=${PUID:-$(id -u)}
    PGID=${PGID:-$(id -g)}
fi
for identity in "$PUID" "$PGID"; do
    case "$identity" in
        ''|*[!0-9]*|0?*) echo "PUID and PGID must be decimal IDs without leading zeros" >&2; exit 1 ;;
    esac
    if ! [ "$identity" -le 2147483647 ]; then
        echo "PUID and PGID must fit in a signed 32-bit integer" >&2
        exit 1
    fi
done

if [ "$(id -u)" -eq 0 ] && [ "$(id -u):$(id -g)" != "$PUID:$PGID" ]; then
    # Keep Docker group_add memberships, excluding the root group.
    groups=
    for gid in $(id -G); do
        [ "$gid" = 0 ] || groups="${groups:+$groups,}$gid"
    done
    group_opt=--clear-groups
    if [ -n "$groups" ]; then group_opt="--groups=$groups"; fi
    exec setpriv --reuid="$PUID" --regid="$PGID" "$group_opt" -- "$@"
fi

if [ "$(id -u)" != "$PUID" ] || [ "$(id -g)" != "$PGID" ]; then
    echo "Container is running as $(id -u):$(id -g), but PUID:PGID is $PUID:$PGID" >&2
    exit 1
fi

exec "$@"
