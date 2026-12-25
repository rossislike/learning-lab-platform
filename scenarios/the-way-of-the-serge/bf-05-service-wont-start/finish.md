You took a service from "Job failed" to a cause, and then to a fix.

| Exit code | What failed | Look at |
|---|---|---|
| `203/EXEC` | The program was not found, or is not executable | `ExecStart=`, `chmod`, the `#!` line |
| `200/CHDIR` | The working directory | `WorkingDirectory=` |
| `217/USER` | The user | `User=` |
| `1` | The app started, then quit | The app's own lines in `journalctl` |

systemd uses codes from 200 up when it cannot start your app. An app can exit
with the same numbers, so check the log: `Failed at step` means that systemd
failed, before your app ran.

Two habits to keep:

- Read `systemctl status` and `journalctl -u` **before** you change anything.
- After you edit a unit: `daemon-reload`, then start or restart.

<details>
<summary>Cleaning up on a real server</summary>

This session is thrown away when it ends. If you did the exercise on a server of
your own, remove it with:

```text
sudo systemctl stop myapp
sudo rm -f /etc/systemd/system/myapp.service
sudo systemctl daemon-reload
sudo systemctl reset-failed myapp 2>/dev/null
sudo rm -rf /opt/myapp
sudo userdel myapp
rm -f ~/myapp.service.good
```

</details>
