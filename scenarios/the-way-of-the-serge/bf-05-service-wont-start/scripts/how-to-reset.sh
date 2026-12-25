#!/usr/bin/env bash
# Printed by the verify scripts when something else than the exercise is broken.
cat <<'EOT'
To get back to a working service:
  sudo cp ~/myapp.service.good /etc/systemd/system/myapp.service
  echo 'GREETING=hello' | sudo tee /opt/myapp/myapp.conf
  sudo chmod 755 /opt/myapp /opt/myapp/myapp.sh
  sudo systemctl daemon-reload
  sudo systemctl reset-failed myapp
  sudo systemctl restart myapp
If the restart fails, 'systemctl status myapp' says why.
EOT
