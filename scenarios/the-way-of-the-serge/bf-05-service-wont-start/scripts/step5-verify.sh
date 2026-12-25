#!/usr/bin/env bash
unit=/etc/systemd/system/myapp.service
commands=$(sed -nE 's/^[[:space:]]*ExecStart[[:space:]]*=[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p' "$unit" 2>/dev/null)
if [ "$commands" != /opt/myapp/myapp.sh ]; then
  echo "$unit should have one ExecStart= line, and it should say: ExecStart=/opt/myapp/myapp.sh"
  echo "Run the sed command. If the file is missing or has other damage: sudo cp ~/myapp.service.good $unit"
  exit 1
fi

if systemctl is-active --quiet myapp; then
  # Reloading early skips the lesson, but it is not wrong.
  [ "$(systemctl show myapp -P NeedDaemonReload)" = no ] && exit 0
  echo "myapp is running, but from an older version of the unit file."
  echo "Run: sudo systemctl daemon-reload && sudo systemctl restart myapp"
  exit 1
fi

status=$(systemctl show myapp -P ExecMainStatus)
last_failure=$(journalctl -u myapp -o cat --no-pager | grep 'Failed at step' | tail -n 1)
if [ "$status" = 203 ] && [[ $last_failure == *"spawning /opt/myapp/myap.sh:"* ]]; then
  # Failing on the old path after the file was repaired is the point of this step.
  failed_at=$(date -d "$(systemctl show myapp -P StateChangeTimestamp)" +%s)
  [ "$failed_at" -ge "$(stat -c %Y "$unit")" ] && exit 0
elif [ "$status" != 0 ]; then
  echo "The ExecStart= line is right, but myapp fails for another reason. 'systemctl status myapp' says which."
  bash "$LAB_SCENARIO_DIR/scripts/how-to-reset.sh"
  exit 1
fi
echo "The file is right. Now try to start the service without a reload: sudo systemctl start myapp"
exit 1
