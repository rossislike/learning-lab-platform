#!/usr/bin/env bash
set -euo pipefail
sudo useradd --system --user-group --no-create-home --shell /usr/bin/nologin myapp
sudo mkdir -p /opt/myapp
echo 'GREETING=hello' | sudo tee /opt/myapp/myapp.conf
sudo tee /opt/myapp/myapp.sh >/dev/null <<'EOT'
#!/usr/bin/env bash
conf=/opt/myapp/myapp.conf
if [ ! -r "$conf" ]; then
  echo "ERROR: cannot read $conf" >&2
  exit 1
fi
. "$conf"
echo "myapp started: $GREETING"
while true; do
  sleep 30
  echo "heartbeat"
done
EOT
sudo chmod 755 /opt/myapp/myapp.sh
