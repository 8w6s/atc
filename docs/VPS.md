# Running ATC on a VPS (exposed)

ATC binds `127.0.0.1` by default. To serve Claude Code from other machines,
run it on a VPS behind TLS with a strong API key. Anyone who can reach the
proxy with the key spends your Google accounts' quota, so treat the key like
a password.

## 1. Install and log in

```bash
npm i -g --allow-scripts=better-sqlite3 @8w6s/atc
atc init
atc login          # repeat per Google account
atc models 1       # sanity check the catalog loads
```

Login needs a browser callback on the VPS. Easiest: log in on your own
machine first, then copy `~/.config/atc/accounts.json` to the VPS
(`scp ~/.config/atc/accounts.json user@vps:~/.config/atc/`), or SSH with
port forwarding (`ssh -L 51121:localhost:51121 user@vps`) and open the
printed authorization URL locally.

## 2. Set a strong API key and bind

ATC refuses to bind beyond loopback unless `apiKey` is at least 16
characters and not the local default.

```bash
# ~/.config/atc/config.json
{
  "apiKey": "<long-random-secret>",
  "bindHost": "127.0.0.1",
  "port": 43128
}
```

Keep `bindHost` on loopback and let the reverse proxy be the only public
listener. Direct exposure is possible with `"bindHost": "0.0.0.0"` or
`ATC_HOST=0.0.0.0`, but then traffic is plain HTTP; only do that inside a
private network (Tailscale/WireGuard), where binding the tailnet IP is ideal.

## 3. systemd service

```ini
# /etc/systemd/system/atc.service
[Unit]
Description=ATC Antigravity to Claude proxy
After=network-online.target

[Service]
User=atc
Environment=NODE_ENV=production
ExecStart=/usr/bin/atc start --log
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now atc
journalctl -u atc -f
```

## 4. TLS reverse proxy (Caddy)

```
atc.example.com {
    reverse_proxy 127.0.0.1:43128
}
```

Caddy provisions HTTPS automatically. Control endpoints (`/reload`,
`/account-limits`, stats, shutdown) reject forwarded requests, so they stay
unreachable through the reverse proxy;
only `/v1/*` is reachable remotely, and it requires the API key
(`Authorization: Bearer <key>` or `x-api-key`).

## 5. Point Claude Code at it

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://atc.example.com",
    "ANTHROPIC_API_KEY": "<long-random-secret>",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5-5-high",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5-high",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "gemini-3.1-flash-lite"
  }
}
```

## Hardening checklist

- Firewall: only 443 (and SSH) public; 43128 stays loopback.
- Rotate the API key if it leaks; it is the only credential clients need.
- `accounts.json` holds Google refresh tokens — file permissions `600`,
  never commit or share it.
- Watch quota in the dashboard over SSH (`atc`) rather than exposing it.
