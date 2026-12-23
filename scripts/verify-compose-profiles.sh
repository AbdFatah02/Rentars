#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "Validating root dev Compose profile..."
docker compose -f docker-compose.yml -f docker-compose.override.yml config -q

echo "Validating integration Compose profile..."
docker compose -f docker-compose.yml -f docker-compose.integration.yml config -q

echo "Validating backend dev Compose profile..."
(cd apps/backend && docker compose -f docker-compose.yml config -q)

echo "Validating web dev Compose profile..."
(cd apps/web && docker compose -f docker-compose.yml config -q)

echo "Validating backend prod-like Compose profile..."
docker compose -f apps/backend/docker-compose.prod.yml config -q

echo "Validating staging Compose profile..."
docker compose -f infra/docker-compose.staging.yml config -q

echo "All Compose profiles validated successfully."
