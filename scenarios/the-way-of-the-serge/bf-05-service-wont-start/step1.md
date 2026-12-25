Create the user that the service will run as. It is a system user: it cannot log
in, and it has no home directory.

```bash
sudo useradd --system --user-group --no-create-home --shell /usr/bin/nologin myapp
```

Create the app's directory and its config:

```bash
sudo mkdir -p /opt/myapp
echo 'GREETING=hello' | sudo tee /opt/myapp/myapp.conf
```

Now the app. It reads its config, logs a line, then logs a heartbeat every 30
seconds:

```bash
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
```

Make it executable:

```bash
sudo chmod 755 /opt/myapp/myapp.sh
```
