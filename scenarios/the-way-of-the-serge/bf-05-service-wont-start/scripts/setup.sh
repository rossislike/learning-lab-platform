#!/usr/bin/env bash
# Installs the simulated systemd (../systemd) and what else a session container
# lacks. It writes to system directories, so it refuses to run anywhere else:
# only a session container has a root that may not hold any capability.
set -euo pipefail
: "${LAB_SCENARIO_DIR:?}"
if [ "$(id -u)" != 0 ] || ! grep -qs '^CapBnd:[[:space:]]*0*$' /proc/self/status; then
  echo "This scenario changes system files. It runs only in a lab container, as root without capabilities."
  exit 1
fi

bin=/usr/local/bin
mkdir -p /etc/systemd/system
[ -e /usr/bin/nologin ] || ln -s /usr/sbin/nologin /usr/bin/nologin

for tool in systemctl journalctl systemd-analyze; do
  cat > "$bin/$tool" <<EOT
#!/bin/sh
exec node "$LAB_SCENARIO_DIR/systemd/main.mjs" $tool "\$@"
EOT
done

cat > "$bin/sudo" <<'EOT'
#!/bin/sh
# You are already root in this lab.
case "${1:-}" in
  "" | -*) echo "[lab] sudo is only simulated in this lab: sudo COMMAND [ARGUMENT...]" >&2; exit 1 ;;
esac
exec "$@"
EOT

# A session pod's root may not write /etc/shadow. useradd has added the user by
# the time it finds out, but it stops there, before it creates the user's group.
cat > "$bin/useradd" <<'EOT'
#!/usr/bin/env bash
{ errors=$(/usr/sbin/useradd "$@" 2>&1 >&3); } 3>&1
status=$?
if [ "$status" = 1 ] && [[ $errors == *"failure while writing changes to /etc/shadow"* ]]; then
  IFS=: read -r name _ _ gid _ < <(tail -n 1 /etc/passwd)
  getent group "$gid" >/dev/null || echo "$name:x:$gid:" >> /etc/group
  errors=$(grep -v /etc/shadow <<< "$errors")
  status=0
fi
[ -z "$errors" ] || printf '%s\n' "$errors" >&2
exit "$status"
EOT

chmod 755 "$bin"/{systemctl,journalctl,systemd-analyze,sudo,useradd}
systemctl daemon-reload
