# The session that scripts/lab-systemd.test.mjs replays against the simulated
# systemd of the BF-05 scenario. session.txt is what real systemd 257 printed.
#
# To record it again, as root in a throwaway Debian 13 machine or privileged
# container that booted systemd, run:
#   hostname lab; bash session.sh --record > session.txt 2>&1
# This adds a user, a service and /opt/myapp to that machine.
#
# The parts do not depend on each other: `session.sh 2` plays only part 2.

R=${LAB_SYSTEMD_ROOT:-}
APP=$R/opt/myapp
UNIT=$R/etc/systemd/system/myapp.service
refuse() { echo "session.sh: $*" >&2; exit 1; }
if [ -n "$R" ]; then
  for tool in systemctl journalctl systemd-analyze; do
    [ "$(type -P "$tool")" = "$R/bin/$tool" ] || refuse "$tool is not the simulated one in $R/bin"
  done
  [[ $(systemctl --version) == *simulated* ]] || refuse "systemctl is not simulated"
else
  [ "${1:-}" = --record ] || refuse "this changes the machine it runs on; read the top of this file"
  shift
  for path in "$APP" "$UNIT"; do [ ! -e "$path" ] || refuse "$path exists; use a fresh machine"; done
fi

GOOD=$(mktemp)
STATE='systemctl show myapp -p Result -p ExecMainStatus -p ExecMainCode -p ActiveState -p SubState -p NeedDaemonReload -p LoadState -p FragmentPath'
r() { echo "\$ $*"; bash -c "$*" 2>&1; echo "[exit $?]"; }
# Long enough for the app to have logged its first line, or to have failed.
settle() { sleep 0.4; }
edit() { sed "$1" "$UNIT" > "$UNIT.new"; cat "$UNIT.new" > "$UNIT"; rm "$UNIT.new"; }
reload() { systemctl daemon-reload 2>/dev/null; }
healthy() {
  cat "$GOOD" > "$UNIT"
  echo 'GREETING=hello' > "$APP/myapp.conf"
  chmod 755 "$APP/myapp.sh"
  reload
  systemctl reset-failed myapp 2>/dev/null
  systemctl restart myapp
  settle
}

[ -n "$R" ] || useradd --system --user-group --no-create-home myapp
mkdir -p "$APP"
echo 'GREETING=hello' > "$APP/myapp.conf"
cat > "$APP/myapp.sh" <<X
#!/usr/bin/env bash
conf=$APP/myapp.conf
if [ ! -r "\$conf" ]; then
  echo "ERROR: cannot read \$conf" >&2
  exit 1
fi
. "\$conf"
echo "myapp started: \$GREETING"
while true; do
  sleep 30
  echo "heartbeat"
done
X
chmod 755 "$APP/myapp.sh"

cat > "$GOOD" <<X
[Unit]
Description=BF-05 practice app

[Service]
Type=exec
User=myapp
WorkingDirectory=$APP
ExecStart=$APP/myapp.sh

[Install]
WantedBy=multi-user.target
X

part_1() {
echo "## no unit yet"
for verb in start stop restart status cat enable disable is-active is-enabled is-failed reset-failed; do r "systemctl $verb myapp"; done
r 'systemctl show myapp -p LoadState,ActiveState,Result'
r 'journalctl -u myapp --no-pager'
r "systemd-analyze verify $UNIT"
r 'systemctl start'
r 'systemd-analyze verify'
r 'journalctl -u'

echo "## a working service"
cat "$GOOD" > "$UNIT"
r 'systemctl status myapp --no-pager'
r 'systemctl daemon-reload'
r 'systemctl start myapp'
settle
r 'systemctl start myapp'
r 'systemctl is-active myapp'
r 'systemctl is-enabled myapp'
r 'journalctl -u myapp -n 5 --no-pager'
r 'systemctl status myapp -l --no-pager'
r "$STATE"
r 'systemctl cat myapp'
r "systemd-analyze verify $UNIT"
r 'systemctl list-units "my*" --no-pager'

echo "## stopped: forgotten, so an edit needs no reload"
r 'systemctl stop myapp'
r 'systemctl is-active myapp'
r 'journalctl -xeu myapp --no-pager'
edit "s|^ExecStart=.*|ExecStart=$APP/myap.sh|"
r 'systemctl status myapp --no-pager'

echo "## 203/EXEC"
r 'systemctl daemon-reload'
r 'systemctl start myapp'
r 'systemctl status myapp -l --no-pager'
r 'systemctl status myapp -n 2 --no-pager'
r 'journalctl -u myapp -n 50 --no-pager'
r 'journalctl -xeu myapp --no-pager | tail -40'
r 'journalctl -u myapp -n 2 -o cat --no-pager'
r 'journalctl -u myapp -n 2 -r --no-pager'
r 'systemctl is-active myapp'
r 'systemctl is-failed myapp'
r "$STATE"
r 'systemctl show myapp --value -p Result'
r 'systemctl show myapp -P Result'
r "systemd-analyze verify $UNIT"
r 'systemctl --failed --no-pager'

echo "## the path is fixed, systemd is not told"
edit "s|^ExecStart=.*|ExecStart=$APP/myapp.sh|"
r 'systemctl start myapp'
r "$STATE"
r 'systemctl cat myapp'
r 'systemctl status myapp --no-pager'
r 'systemctl daemon-reload'
r 'systemctl status myapp --no-pager'
r 'systemctl start myapp'
r 'systemctl is-active myapp'
}

part_2() {
echo "## 203/EXEC, not executable"
healthy
chmod 644 "$APP/myapp.sh"
r 'systemctl restart myapp'
r 'journalctl -u myapp -n 6 --no-pager'

echo "## 203/EXEC, missing or no interpreter"
healthy
printf '#!/no/such/interpreter\n' > "$APP/bad.sh"; echo 'echo hi' > "$APP/without.sh"; chmod 755 "$APP/bad.sh" "$APP/without.sh"
for script in bad without; do
  edit "s|^ExecStart=.*|ExecStart=$APP/$script.sh|"; reload
  r 'systemctl restart myapp'
  r 'journalctl -u myapp -n 6 --no-pager'
done

echo "## 200/CHDIR"
healthy
edit "s|^WorkingDirectory=.*|WorkingDirectory=$R/opt/nope|"; reload
r 'systemctl restart myapp'
r "$STATE"
r 'systemctl status myapp --no-pager'
r "systemd-analyze verify $UNIT"

echo "## 217/USER"
healthy
edit 's|^User=.*|User=ghost|'; reload
r 'systemctl restart myapp'
r "$STATE"
r 'systemctl status myapp --no-pager'
r "systemd-analyze verify $UNIT"
}

part_3() {
echo "## 1/FAILURE"
healthy
rm "$APP/myapp.conf"
r 'systemctl restart myapp'
settle
r 'systemctl status myapp --no-pager'
r "$STATE"

echo "## start limit after failures"
for _ in 1 2 3 4; do systemctl start myapp 2>/dev/null; settle; done
r 'systemctl start myapp'
r 'systemctl status myapp --no-pager'
r 'systemctl reset-failed myapp'
r 'systemctl reset-failed myapp'
r "$STATE"

echo "## start limit of a healthy service"
healthy
for _ in 1 2 3 4; do systemctl restart myapp; settle; done
r 'systemctl restart myapp'
r 'systemctl status myapp --no-pager'
r 'systemctl start myapp'
r 'journalctl -u myapp -n 3 -x --no-pager'
r 'systemctl reset-failed'

echo "## reset-failed without a name also resets the counts of healthy services"
healthy
for _ in 1 2 3 4; do systemctl restart myapp; done
r 'systemctl reset-failed'
r 'systemctl restart myapp'
}

part_4() {
echo "## enabled units stay in memory"
healthy
r 'systemctl enable myapp'
r 'systemctl enable myapp'
r 'systemctl is-enabled myapp'
r 'systemctl stop myapp'
r 'systemctl status myapp --no-pager'
edit "s|^ExecStart=.*|ExecStart=$APP/myap.sh|"
r 'systemctl start myapp'
settle
r 'systemctl disable --now myapp'

echo "## Type=simple reports success too early"
edit '/^Type=/d'; reload
r 'systemctl start myapp'
settle
r 'systemctl status myapp --no-pager'

echo "## killed"
healthy
[ "$(systemctl show myapp -P MainPID)" -gt 1 ] && r 'kill -9 $(systemctl show myapp -P MainPID)'
settle
r 'systemctl status myapp --no-pager'

echo "## exits by itself"
healthy
systemctl stop myapp
edit 's|^ExecStart=.*|ExecStart=/bin/sh -c "echo out; exit 0"|'; reload
r 'systemctl start myapp'
settle
r 'journalctl -u myapp -n 4 --no-pager'

echo "## settings systemd refuses"
edit 's|^ExecStart=.*|ExecStart=opt/x|'; reload
r 'systemctl start myapp'
r 'journalctl -u myapp -n 2 --no-pager'
r "systemd-analyze verify $UNIT"
edit '/^ExecStart=/d; /^\[Install\]/d; /^WantedBy=/d'; reload
r 'systemctl start myapp'
r 'journalctl -u myapp -n 1 --no-pager'
r 'systemctl show myapp -p LoadState'
r "systemd-analyze verify $UNIT"
echo 'ExecStart=/bin/true' >> "$UNIT"; reload
r 'systemctl is-enabled myapp'
r 'systemctl enable myapp'

echo "## the unit file is deleted"
healthy
edit "s|^ExecStart=.*|ExecStart=$APP/myap.sh|"; reload
systemctl restart myapp 2>/dev/null
rm "$UNIT"
r 'systemctl start myapp'
r 'systemctl cat myapp'
r 'systemctl daemon-reload'
r 'systemctl status myapp --no-pager -n 0'
r 'systemctl start myapp'
r 'systemctl --failed --no-pager'
r 'systemctl reset-failed myapp'
r 'systemctl status myapp'
}

part_5() {
RUN='systemctl show myapp -p ExecStart -p StateChangeTimestamp -p NeedDaemonReload -p ExecMainStatus'
echo "## an enabled unit keeps its old configuration after reset-failed"
healthy
r "$RUN"
systemctl enable myapp 2>/dev/null
edit "s|^ExecStart=.*|ExecStart=$APP/myap.sh|"; reload
r "$RUN"
systemctl restart myapp 2>/dev/null
edit "s|^ExecStart=.*|ExecStart=$APP/myapp.sh|"
r 'systemctl reset-failed myapp'
r 'systemctl status myapp --no-pager'
r "$RUN"
r 'systemctl start myapp'
r 'systemctl stop myapp'
r 'systemctl enable myapp'
r "$RUN"
r 'systemctl reset-failed'
r 'systemctl list-units --all "my*" --no-pager'
r 'systemctl start myapp'
echo >> "$UNIT"
r 'systemctl disable myapp'
echo >> "$UNIT"
r 'systemctl disable myapp'
r 'systemctl show myapp -P NeedDaemonReload'
echo >> "$UNIT"
r 'systemctl stop myapp'
r 'systemctl list-units --all "my*" --no-pager'

echo "## more settings systemd refuses"
healthy
echo 'ExecStart=/bin/true' > "$UNIT.new"; sed "/^ExecStart=/r $UNIT.new" "$UNIT" > "$GOOD.two"; cat "$GOOD.two" > "$UNIT"; rm "$UNIT.new" "$GOOD.two"
r 'systemctl daemon-reload'
r 'systemctl status myapp --no-pager'
r 'systemctl restart myapp'
r 'systemctl list-units "my*" --no-pager'
r "systemd-analyze verify $UNIT"
edit 's|^ExecStart=/bin/true|ExecStart=|'; reload
r 'systemctl start myapp'
healthy
edit 's|^WorkingDirectory=.*|WorkingDirectory=opt/myapp|'; reload
r 'systemctl restart myapp'
r 'journalctl -u myapp -n 2 --no-pager'
r "systemd-analyze verify $UNIT"
healthy
edit "s|^ExecStart=.*|ExecStart=$APP/myap.sh|"; reload
systemctl restart myapp 2>/dev/null
edit '/^ExecStart=/d'; reload
r 'journalctl -u myapp -n 2 --no-pager'
r 'systemctl --failed --no-pager'

echo "## other programs"
healthy
edit "s|^ExecStart=.*|ExecStart=$APP|"; reload
r 'systemctl restart myapp'
r 'journalctl -u myapp -n 5 --no-pager'
r "systemd-analyze verify $UNIT"
edit 's|^ExecStart=.*|ExecStart=sleep 60|'; reload
r 'systemctl start myapp'
r 'systemctl status myapp -n 0 --no-pager'
systemctl stop myapp
edit 's|^ExecStart=.*|ExecStart=/bin/sh -c "echo app-ran; exit 203"|'; reload
r 'systemctl start myapp'
settle
r 'journalctl -u myapp -n 3 --no-pager'
edit 's|exit 203|exit 42|'; reload
r 'systemctl start myapp'
settle
r 'systemctl status myapp --no-pager'

echo "## several services in one command"
healthy
for verb in is-active is-failed is-enabled; do r "systemctl $verb myapp nosuch"; r "systemctl $verb nosuch myapp"; done
r 'systemctl daemon-reload extra'
}

[ $# -gt 0 ] || set -- 1 2 3 4 5
for part in "$@"; do echo "# part $part"; "part_$part"; done
rm -rf "$APP" "$GOOD"
