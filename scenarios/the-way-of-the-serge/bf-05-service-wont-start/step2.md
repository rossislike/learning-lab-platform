A **unit file** tells systemd how to run the app. Create it:

```bash
sudo tee /etc/systemd/system/myapp.service >/dev/null <<'EOT'
[Unit]
Description=BF-05 practice app

[Service]
Type=exec
User=myapp
WorkingDirectory=/opt/myapp
ExecStart=/opt/myapp/myapp.sh

[Install]
WantedBy=multi-user.target
EOT
```

`Type=exec` matters here. It makes `systemctl start` wait until the program has
actually launched, so a bad path gives you an error straight away. With the
default, `Type=simple`, `systemctl start` can print nothing even though the
service has failed.

Start it:

```bash
sudo systemctl daemon-reload
sudo systemctl start myapp
```

Check that it runs, and read its log:

```bash
systemctl is-active myapp
journalctl -u myapp -n 5 --no-pager
```

You should see `active`, and `myapp started: hello` in the log. When you see
both, save a good copy of the unit:

```bash
cp /etc/systemd/system/myapp.service ~/myapp.service.good
```
