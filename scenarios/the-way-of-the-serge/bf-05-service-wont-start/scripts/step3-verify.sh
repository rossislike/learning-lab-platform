#!/usr/bin/env bash
if systemctl is-active --quiet myapp; then
  echo "myapp is still running. Run all four lines of the block: they stop it, break the path, reload systemd and start it."
  exit 1
fi
# 203 alone is not enough: a program that is not executable ends with it too.
last_failure=$(journalctl -u myapp -o cat --no-pager | grep 'Failed at step' | tail -n 1)
if [ "$(systemctl show myapp -P ExecMainStatus)" != 203 ] ||
  [[ $last_failure != *"step EXEC spawning /opt/myapp/myap.sh: No such file or directory" ]]; then
  echo "myapp is not running, but it has not failed because of the misspelled path yet. Run all four lines of the block."
  echo "If it keeps failing for another reason, repair that first and then run the block."
  bash "$LAB_SCENARIO_DIR/scripts/how-to-reset.sh"
  exit 1
fi
