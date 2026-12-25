Correct the path, but leave out the reload **on purpose**:

```bash
sudo sed -i 's|^ExecStart=.*|ExecStart=/opt/myapp/myapp.sh|' /etc/systemd/system/myapp.service
sudo systemctl start myapp
```

It **still fails**, now with a warning that the unit file changed on disk. The
file is right, but systemd is still using the old version that it has in memory.

Compare the two. The file:

```bash
grep ExecStart /etc/systemd/system/myapp.service
```

What systemd just tried to run:

```bash
systemctl status myapp --no-pager
```
