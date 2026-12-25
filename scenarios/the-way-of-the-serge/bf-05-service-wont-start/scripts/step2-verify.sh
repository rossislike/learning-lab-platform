#!/usr/bin/env bash
unit=/etc/systemd/system/myapp.service
if [ ! -f "$unit" ]; then
  echo "There is no $unit yet. Run the block that creates it."
  exit 1
fi
# What systemd has loaded, with ExecStart= written the way the unit file has it.
loaded=$(systemctl show myapp -p Type -p User -p WorkingDirectory -p ExecStart -p LoadState -p NeedDaemonReload |
  sed 's/^ExecStart={.* argv\[\]=\(.*\) ; ignore_errors=.*/ExecStart=\1/')
is_loaded() { grep -qxF "$1" <<< "$loaded"; }
if is_loaded NeedDaemonReload=yes; then
  echo "The unit file has changed since systemd read it. Run: sudo systemctl daemon-reload"
  exit 1
fi
for line in Type=exec User=myapp WorkingDirectory=/opt/myapp ExecStart=/opt/myapp/myapp.sh; do
  # The next steps edit these lines with sed, which looks for "KEY=".
  if ! is_loaded "$line" || ! grep -q "^${line%%=*}=" "$unit"; then
    echo "$unit should have a line that says exactly: $line"
    echo "Run the block that creates the file again, then: sudo systemctl daemon-reload"
    exit 1
  fi
done
if ! is_loaded LoadState=loaded; then
  echo "systemd refuses $unit. Run the block that creates it again, then: sudo systemctl daemon-reload"
  exit 1
fi
if ! systemctl is-active --quiet myapp; then
  echo "myapp is not running. Run: sudo systemctl start myapp"
  echo "If it fails, 'systemctl status myapp' says why. A problem with the app itself is fixed by the blocks of step 1."
  exit 1
fi
if ! cmp -s "$unit" ~/myapp.service.good; then
  echo "myapp is running. Now save the good copy: cp $unit ~/myapp.service.good"
  exit 1
fi
