Now cause the incident. This misspells the `ExecStart` path: `myapp.sh` becomes
`myap.sh`.

```bash
sudo systemctl stop myapp
sudo sed -i 's|^ExecStart=.*|ExecStart=/opt/myapp/myap.sh|' /etc/systemd/system/myapp.service
sudo systemctl daemon-reload
sudo systemctl start myapp
```

You should see `Job for myapp.service failed…`. Don't fix anything yet.
