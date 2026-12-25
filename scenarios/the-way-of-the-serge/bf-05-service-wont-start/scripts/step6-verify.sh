#!/usr/bin/env bash
# What systemd has loaded, with ExecStart= written the way the unit file has it.
loaded=$(systemctl show myapp -p User -p WorkingDirectory -p ExecStart -p LoadState -p NeedDaemonReload |
  sed 's/^ExecStart={.* argv\[\]=\(.*\) ; ignore_errors=.*/ExecStart=\1/')
is_loaded() { grep -qxF "$1" <<< "$loaded"; }
if is_loaded NeedDaemonReload=yes; then
  echo "systemd is still using the old unit file. Run: sudo systemctl daemon-reload"
  exit 1
fi
if ! is_loaded LoadState=loaded || ! is_loaded User=myapp || ! is_loaded WorkingDirectory=/opt/myapp || ! is_loaded ExecStart=/opt/myapp/myapp.sh; then
  echo "The unit file is not the working one from step 2. Compare it with ~/myapp.service.good."
  bash "$LAB_SCENARIO_DIR/scripts/how-to-reset.sh"
  exit 1
fi
if ! systemctl is-active --quiet myapp; then
  status=$(systemctl show myapp -P ExecMainStatus)
  last_failure=$(journalctl -u myapp -o cat --no-pager | grep 'Failed at step' | tail -n 1)
  if [ "$status" = 0 ] || { [ "$status" = 203 ] && [[ $last_failure == *"spawning /opt/myapp/myap.sh:"* ]]; }; then
    echo "myapp is not running yet. Run: sudo systemctl start myapp"
    echo "If it was started too often, run this first: sudo systemctl reset-failed myapp"
  else
    echo "The unit file is right, but myapp does not run. 'systemctl status myapp' says why."
    bash "$LAB_SCENARIO_DIR/scripts/how-to-reset.sh"
  fi
  exit 1
fi
if ! tr '\0' '\n' < "/proc/$(systemctl show myapp -P MainPID)/cmdline" | grep -qxF /opt/myapp/myapp.sh; then
  echo "The unit file is right, but the service that is running was started before you changed it."
  echo "Run: sudo systemctl restart myapp"
  exit 1
fi
