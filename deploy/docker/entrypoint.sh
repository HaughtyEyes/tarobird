#!/bin/sh
set -eu
umask 077
if [ "$#" = 1 ] && [ "$1" = run ]; then
  set -- /usr/local/bin/node /app/deploy/docker/host.mjs
else
  set -- /app/bin/tarobot.mjs "$@"
fi
# PIDs are local to each container. One image entrypoint owns this home at
# a time. For administration use docker compose exec in that same container.
exec /usr/bin/flock --nonblock --no-fork /home/node "$@"
