#!/usr/bin/env bash
app=/opt/myapp/myapp.sh
if ! id myapp >/dev/null 2>&1; then
  echo "There is no user called myapp yet. Run the useradd command."
  exit 1
fi
if ! grep -qs '^GREETING=' /opt/myapp/myapp.conf; then
  echo "/opt/myapp/myapp.conf is missing, or has no GREETING= line. Run the block that writes it."
  exit 1
fi
if [ ! -f "$app" ]; then
  echo "There is no $app yet. Run the block that creates it."
  exit 1
fi
if [ ! -r "$app" ] || [ ! -x "$app" ]; then
  echo "$app needs to be readable and executable. Run: sudo chmod 755 $app"
  exit 1
fi
# A script that was pasted only in part has a loop without an end.
if ! head -n 1 "$app" | grep -q '^#!' || ! grep -q 'myapp started:' "$app" || ! grep -q heartbeat "$app" || ! bash -n "$app" 2>/dev/null; then
  echo "$app is incomplete. Run the block that creates it again, all of it."
  exit 1
fi
