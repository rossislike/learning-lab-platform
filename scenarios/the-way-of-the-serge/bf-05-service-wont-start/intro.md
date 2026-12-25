A deploy fails with one line: **`Job for myapp.service failed`**. The line does
not say why. systemd does know why, and this exercise is about getting it to
tell you.

You will install a tiny app, confirm that it works, then break it. Starting from
a working service means that any failure you see is the one you caused.

| Piece | Path |
|---|---|
| App | `/opt/myapp/myapp.sh` |
| App config | `/opt/myapp/myapp.conf` |
| Unit | `/etc/systemd/system/myapp.service` |
| Known-good copy of the unit | `~/myapp.service.good` |

<details>
<summary>What is simulated here</summary>

Lab sessions cannot run the real systemd, so `systemctl`, `journalctl` and
`systemd-analyze verify` are small stand-ins. They cover everything in this
exercise, with the wording and exit codes of real systemd 257. For a command,
option or unit setting that they do not know, they print a line that starts with
`[lab]`. Beyond the exercise, small details can differ from the real thing.

One difference to know about: `User=myapp` has to be a real user, but the app
itself runs as root. You are root too, so `sudo` changes nothing here. The
commands keep it because you need it on a real server.

</details>

Click **START** to begin.
