#!/usr/bin/env bash
sudo sed -i 's|^ExecStart=.*|ExecStart=/opt/myapp/myapp.sh|' /etc/systemd/system/myapp.service
# It has to fail: systemd still has the old path in memory.
! sudo systemctl start myapp
