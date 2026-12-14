#!/bin/sh
set -e

# Emit only fixed stage labels. App Service may retain platform events without
# container stdout. Never write configuration or database output to this file.
stage() {
  echo "Companion startup: $1"
  if [ -n "${WEBSITE_SITE_NAME:-}" ] && [ -d /home/LogFiles ]; then
    (umask 077; printf '%s\n' "$1" > /home/LogFiles/companion-startup.log) 2>/dev/null || :
  fi
}

echo "================================================="
echo " CoBuddy Companion Backend — Container Starting  "
echo " Environment: ${NODE_ENV:-development}           "
echo "================================================="
echo ""

# Install packages and generate the client at image build time. A production
# restart must not need registry access or change the locked dependency tree.
if [ "$NODE_ENV" = "production" ] || [ -n "${WEBSITE_SITE_NAME:-}" ]; then
  # A hosted deployment must never use the development schema synchronizer.
  export NODE_ENV=production
  stage checking-runtime
  if [ ! -x node_modules/.bin/prisma ] || [ ! -f node_modules/.prisma/client/index.js ]; then
    echo "ERROR: Prisma CLI or generated client missing from the runtime image." >&2
    stage missing-runtime
    exit 40
  fi
  stage migrating
  if ! result=$(./node_modules/.bin/prisma migrate deploy 2>&1); then
    # Keep connection details out of the logs. Distinguish common startup
    # failures even on plans that expose only the container exit code.
    case "$result" in
      *P3009*) stage previous-migration-failed; exit 41 ;;
      *P3018*) stage migration-failed; exit 42 ;;
      *P3005*) stage missing-baseline; exit 43 ;;
      *P1000*) stage db-auth; exit 44 ;;
      *P1001*|*P1002*|*P1017*) stage db-unreachable; exit 45 ;;
      *P1010*) stage db-permission; exit 46 ;;
      *P1012*) stage schema-config; exit 47 ;;
      *) stage migration-error; exit 48 ;;
    esac
  fi
  unset result
else
  if [ ! -x node_modules/.bin/prisma ]; then
    npm ci
  fi
  ./node_modules/.bin/prisma generate
  ./node_modules/.bin/prisma db push
fi
stage starting-api
exec node dist/main
