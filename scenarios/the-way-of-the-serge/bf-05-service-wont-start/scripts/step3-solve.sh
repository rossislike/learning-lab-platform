#!/usr/bin/env bash
sudo systemctl stop myapp
sudo sed -i 's|^ExecStart=.*|ExecStart=/opt/myapp/myap.sh|' /etc/systemd/system/myapp.service
sudo systemctl daemon-reload
! sudo systemctl start myapp
