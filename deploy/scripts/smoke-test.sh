#!/usr/bin/env bash
set -euo pipefail

CONTROL_URL="${1:-http://127.0.0.1:5000/healthz}"
GATEWAY_HEALTH_URL="${2:-http://127.0.0.1:8080/healthz}"
GATEWAY_METRICS_URL="${3:-http://127.0.0.1:8080/metrics}"

echo "[smoke] control-api health: ${CONTROL_URL}"
curl -fsS "$CONTROL_URL" | tee /tmp/parosat-control-health.json >/dev/null

echo "[smoke] gateway health: ${GATEWAY_HEALTH_URL}"
curl -fsS "$GATEWAY_HEALTH_URL" | tee /tmp/parosat-gateway-health.json >/dev/null

echo "[smoke] gateway metrics: ${GATEWAY_METRICS_URL}"
curl -fsS "$GATEWAY_METRICS_URL" | grep -E "gateway_|process_" >/dev/null

echo "[smoke] ok"
