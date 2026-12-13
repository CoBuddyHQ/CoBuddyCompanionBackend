#!/bin/sh
set -e

echo "================================================="
echo " CoBuddy Companion Backend — Container Starting  "
echo " Environment: ${NODE_ENV:-development}           "
echo "================================================="
echo ""

# Install packages and generate the client at image build time. A production
# restart must not need registry access or change the locked dependency tree.
if [ "$NODE_ENV" = "production" ]; then
  if [ ! -x node_modules/.bin/prisma ] || [ ! -f node_modules/.prisma/client/index.js ]; then
    echo "ERROR: Prisma CLI or generated client missing from the runtime image." >&2
    exit 1
  fi
  echo "Applying reviewed database migrations..."
  ./node_modules/.bin/prisma migrate deploy
else
  if [ ! -x node_modules/.bin/prisma ]; then
    npm ci
  fi
  ./node_modules/.bin/prisma generate
  ./node_modules/.bin/prisma db push
fi
echo "Starting Companion API..."
exec node dist/main
