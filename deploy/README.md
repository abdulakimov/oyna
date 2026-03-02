# Deployment Notes (/opt/parosat)

## systemd install
1. Copy units:
   - `sudo cp /opt/parosat/deploy/systemd/parosat-control-api.service /etc/systemd/system/`
   - `sudo cp /opt/parosat/deploy/systemd/parosat-gateway.service /etc/systemd/system/`
2. Copy env templates and fill secrets:
   - `sudo cp /opt/parosat/deploy/env/control-api.env.example /opt/parosat/deploy/env/control-api.env`
   - `sudo cp /opt/parosat/deploy/env/gateway.env.example /opt/parosat/deploy/env/gateway.env`
3. Reload/start:
   - `sudo systemctl daemon-reload`
   - `sudo systemctl enable --now parosat-control-api parosat-gateway`

## hard limits and restart policy
- `LimitNOFILE=262144`
- `Restart=always`
- `RestartSec=2s`
- services run as unprivileged `parosat` user

## journald guidance
- Recommended `/etc/systemd/journald.conf`:
  - `Storage=persistent`
  - `SystemMaxUse=2G`
  - `MaxRetentionSec=14day`
  - `RateLimitIntervalSec=30s`
  - `RateLimitBurst=10000`
- Apply: `sudo systemctl restart systemd-journald`
- Inspect logs:
  - `journalctl -u parosat-control-api -f`
  - `journalctl -u parosat-gateway -f`

## firewall guidance
- Public ingress:
  - allow TCP `80` and `443` to Nginx
- Agent data-plane:
  - allow TCP `9000` to gateway
  - enforce token auth in gateway (already required by protocol)
  - optionally restrict `9000` by known agent CIDRs/IP allowlist

Example (UFW):
- `sudo ufw allow 80/tcp`
- `sudo ufw allow 443/tcp`
- `sudo ufw allow 9000/tcp`
- optional allowlist:
  - `sudo ufw delete allow 9000/tcp`
  - `sudo ufw allow from 203.0.113.10 to any port 9000 proto tcp`

## smoke test
- Run: `bash /opt/parosat/deploy/scripts/smoke-test.sh`
