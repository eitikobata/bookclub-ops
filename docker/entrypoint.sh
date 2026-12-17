#!/bin/sh
set -e

./node_modules/.bin/prisma migrate deploy

if [ "$SEED_ON_START" = "true" ]; then
  node dist/seed.js
fi

if [ -n "$STRIPE_SECRET_KEY" ]; then
  node dist/stripe-sync.js || echo "stripe sync failed, starting anyway"
fi

exec node dist/main.js
