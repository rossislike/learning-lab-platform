Three more ways to break the same service. Run one break, find its exit code,
then **reset** before you try the next.

**Reset:**

```bash
sudo cp ~/myapp.service.good /etc/systemd/system/myapp.service
echo 'GREETING=hello' | sudo tee /opt/myapp/myapp.conf
sudo systemctl daemon-reload
sudo systemctl reset-failed myapp
sudo systemctl restart myapp
systemctl is-active myapp
```

**See the code after any break:**

```bash
systemctl show myapp -p Result -p ExecMainStatus
journalctl -u myapp -n 8 --no-pager
```

### The working directory doesn't exist

```bash
sudo sed -i 's|^WorkingDirectory=.*|WorkingDirectory=/opt/nope|' /etc/systemd/system/myapp.service
sudo systemctl daemon-reload
sudo systemctl restart myapp
```

<details>
<summary>What you should find</summary>

**200/CHDIR.** The log line is misleading: `Failed at step CHDIR spawning
/opt/myapp/myapp.sh: No such file or directory`, but `myapp.sh` is fine. The
word after `step` tells you what is really missing.

</details>

### The user doesn't exist

```bash
sudo sed -i 's|^User=.*|User=ghost|' /etc/systemd/system/myapp.service
sudo systemctl daemon-reload
sudo systemctl restart myapp
```

<details>
<summary>What you should find</summary>

**217/USER.** Same pattern: `Failed at step USER`.

</details>

### The app itself fails

```bash
sudo rm /opt/myapp/myapp.conf
sudo systemctl restart myapp
```

<details>
<summary>What you should find</summary>

**1/FAILURE**, and probably **no error** from `systemctl restart`: systemd did
launch the program, and the app quit afterwards. `systemctl status myapp` shows
the failure, and the app's own `ERROR:` line is in the log.

</details>

If you see `Start request repeated too quickly`, you started it too many times
in a few seconds. Run `sudo systemctl reset-failed myapp` and try again.
