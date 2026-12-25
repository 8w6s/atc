# Running ATC on a Linux VPS (Headless Guide)

This guide runs `atc` on a headless Linux server using a single cross-platform codebase, bound to loopback (`127.0.0.1`) by default, with optional `systemd` user service management.

## 1. Prerequisites

`better-sqlite3` is a native addon, so install build tools if no prebuilt binary matches your Node.js version:

- **Ubuntu / Debian**:
  ```bash
  sudo apt-get update && sudo apt-get install -y python3 make g++ curl git
  ```
- **Arch Linux**:
  ```bash
  sudo pacman -S --needed base-devel python git
  ```

Requires **Node.js >= 18**.

## 2. Install

```bash
git clone https://github.com/8w6s/atc.git ~/atc
cd ~/atc
pnpm install --allow-build=better-sqlite3
# or: npm install
```

Ensure strict permissions on the config directory and credential files:

```bash
mkdir -p ~/.config/atc
chmod 700 ~/.config/atc
chmod 600 ~/.config/atc/accounts.json ~/.config/atc/config.json 2>/dev/null || true
```

## 3. Configure Security for Production

Set an API key in `~/.config/atc/config.json` (in production mode `atc` rejects `/v1/*` requests without a configured API key unless `ATC_ALLOW_NO_API_KEY=true` is explicitly set):

```json
{
  "apiKey": "replace-with-a-strong-random-key"
}
```

Keep the daemon bound to loopback:

```bash
export NODE_ENV=production
export ATC_HOST=127.0.0.1
export ATC_PORT=43128
export ATC_OAUTH_HOST=127.0.0.1
```

To use `atc` from your laptop, forward the port over SSH instead of exposing `43128` to the Internet:

```bash
ssh -N -L 43128:127.0.0.1:43128 user@your-vps
```

## 4. Run with systemd (User Service)

```bash
mkdir -p ~/.config/systemd/user
cp ~/atc/deploy/systemd/atc.service ~/.config/systemd/user/atc.service
# Edit WorkingDirectory if you cloned ATC somewhere other than ~/atc
systemctl --user daemon-reload
systemctl --user enable --now atc
```

Common commands:

```bash
systemctl --user status atc
systemctl --user restart atc
systemctl --user stop atc
journalctl --user -u atc -f
```

To keep the user service running after logout:

```bash
sudo loginctl enable-linger "$USER"
```

## 5. Headless OAuth Notes

- `atc` binds the local OAuth callback server to `127.0.0.1` by default (`ATC_OAUTH_HOST=127.0.0.1`). Do not bind it to `0.0.0.0` on a public VPS.
- For remote/headless setups, either use SSH port forwarding for the callback port or configure a custom HTTPS redirect URI (`customRedirectUri`) on a domain you control (matching both `getAuthorizationUrl` and `completeOAuthFlow` / `exchangeCode`).
- Never log authorization codes, PKCE verifiers, refresh tokens, or client secrets.
