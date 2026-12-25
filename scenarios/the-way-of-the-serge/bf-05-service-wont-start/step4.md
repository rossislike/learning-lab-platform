Pretend you did not cause this. Two questions to answer:

1. Which **exit code** did the service's main process end with?
2. Which **path** is wrong?

Start with the status. `-l` stops systemd from shortening long lines:

```bash
systemctl status myapp -l --no-pager
```

Then the log, which goes further back than the last few lines:

```bash
journalctl -u myapp -n 50 --no-pager
```

See which unit file systemd is using, and ask systemd to check it:

```bash
systemctl cat myapp
systemd-analyze verify /etc/systemd/system/myapp.service
```

Write both answers into `/workspace/diagnosis.txt`, in place of `CODE` and
`PATH`:

```text
echo 'CODE PATH' > /workspace/diagnosis.txt
```

<details>
<summary>Hint</summary>

In the status output, look for `status=` on the `Main PID` line. The word after
the slash names what failed. Then find `Failed at step` in the log: systemd
writes that line when it could not start your app at all, and it names the path.

</details>
