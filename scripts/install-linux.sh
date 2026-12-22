#!/usr/bin/env bash
# Run once as root on the runner VM, NOT in an Actions job.
set -euo pipefail
if [[ $EUID != 0 ]]; then echo "Run using sudo." >&2; exit 1; fi
runner_user="${1:?Usage: sudo bash scripts/install-linux.sh RUNNER_SERVICE_USER [ABSOLUTE_NODE_PATH]}"
node_path="${2:-$(command -v node || true)}"
[[ "$runner_user" =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ ]] || { echo "Invalid service user" >&2; exit 1; }
[[ "$(id -u "$runner_user")" != 0 ]] || { echo "Use a non-root runner service account." >&2; exit 1; }
[[ "$node_path" =~ ^/[a-zA-Z0-9_./-]+$ ]] && [[ -x "$node_path" ]] || { echo "Install Node.js machine-wide and specify its absolute path." >&2; exit 1; }
runuser -u "$runner_user" -- "$node_path" -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)'
root=/opt/github-runner-dashboard
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# A stable supervisor runs as the same unprivileged account that receives updates.
install -d -m 0750 -o "$runner_user" -g "$(id -gn "$runner_user")" "$root" "$root/releases"
install -m 0644 -o "$runner_user" -g "$(id -gn "$runner_user")" "$script_dir/supervisor.mjs" "$script_dir/deployment.mjs" "$root/"
cat > /etc/systemd/system/github-runner-dashboard.service <<UNIT
[Unit]
Description=GitHub Runner Dashboard supervisor
After=network.target
[Service]
Type=simple
User=$runner_user
WorkingDirectory=$root
ExecStart=$node_path $root/supervisor.mjs $root
Restart=always
RestartSec=5
NoNewPrivileges=true
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now github-runner-dashboard.service
systemctl restart github-runner-dashboard.service
echo "Supervisor installed. Push the first release tag after both VMs are bootstrapped."
