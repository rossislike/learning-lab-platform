#!/usr/bin/env bash
set -euo pipefail
sudo tee /etc/systemd/system/myapp.service >/dev/null <<'EOT'
[Unit]
Description=BF-05 practice app

[Service]
Type=exec
User=myapp
WorkingDirectory=/opt/myapp
ExecStart=/opt/myapp/myapp.sh

[Install]
WantedBy=multi-user.target
EOT
sudo systemctl daemon-reload
sudo systemctl start myapp
cp /etc/systemd/system/myapp.service ~/myapp.service.good
