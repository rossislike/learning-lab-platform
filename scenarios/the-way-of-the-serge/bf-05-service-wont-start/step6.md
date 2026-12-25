Tell systemd to read its unit files again, then start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl start myapp
```

```bash
systemctl is-active myapp
```

`active`: the incident is over.

Forgetting `daemon-reload` after editing a unit is the most common mistake with
systemd. When a fix "doesn't work", check this first.
