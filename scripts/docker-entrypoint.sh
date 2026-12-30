#!/bin/sh
# Omnibus web container entrypoint (dual-DB build).
#
# The datasource setup runs here, in the ENTRYPOINT, so it happens on EVERY start regardless of the
# container command. A fresh deployment therefore needs NO command override — the image self-heals:
# it selects the provider, applies the schema, then hands off to the default command (node server.js).
#
# CAVEAT for in-place image upgrades on platforms that FREEZE a container's command/entrypoint at
# creation (e.g. QNAP Container Station): updating the image keeps the frozen startup from the OLD
# image, so this entrypoint may not run. See UPGRADING.md — recreate the container, or add the
# provider-select step to the command override.
set -e

# PUID/PGID are optional runtime overrides. The web image defaults to the upstream node identity
# (1000:1000); a container already started as non-root keeps its supplied identity by default.
if [ "$(id -u)" -eq 0 ]; then
    PUID=${PUID:-1000}
    PGID=${PGID:-1000}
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
    if [ "$PUID:$PGID" != "1000:1000" ]; then
        # These are image-owned paths that Prisma/Next may write during startup. Never chown /config,
        # /data, or any other mount: bind-mount ownership must be prepared on the host.
        for path in /app/prisma /app/node_modules/.prisma /app/.next/cache /home/node; do
            if [ -e "$path" ]; then chown -R "$PUID:$PGID" "$path"; fi
        done
        chown "$PUID:$PGID" /app/node_modules
        chown "$PUID:$PGID" /app/.next
    fi
    export HOME=/home/node
    export PUID PGID
    # Keep Docker group_add memberships, excluding the root group.
    groups=
    for gid in $(id -G); do
        [ "$gid" = 0 ] || groups="${groups:+$groups,}$gid"
    done
    group_opt=--clear-groups
    if [ -n "$groups" ]; then group_opt="--groups=$groups"; fi
    exec setpriv --reuid="$PUID" --regid="$PGID" "$group_opt" -- /bin/sh "$0" "$@"
fi

if [ "$(id -u)" != "$PUID" ] || [ "$(id -g)" != "$PGID" ]; then
    echo "Container is running as $(id -u):$(id -g), but PUID:PGID is $PUID:$PGID" >&2
    exit 1
fi

cd /app

# 1. Select the datasource provider from DATABASE_URL. SQLite (default) is baked at build time; a
#    postgres:// URL rewrites the Prisma datasource + regenerates the client (scripts/prepare-datasource.mjs).
node /app/scripts/prepare-datasource.mjs

# 2. Apply the schema. Provider-agnostic (no migration files); --skip-generate because
#    prepare-datasource already regenerated the correct client when the provider changed.
node /app/node_modules/prisma/build/index.js db push --schema=/app/prisma/schema.prisma --skip-generate --accept-data-loss

# 3. Hand off to the container command (default: node server.js).
exec "$@"
