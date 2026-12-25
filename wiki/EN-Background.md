# Run in the background

[中文](ZH-Background.md)

```sh
copilot-relay start --background
```

The relay now runs without a terminal, starts when you log in, and starts again after a crash. There is nothing to write or configure. It works for your own user and needs no administrator rights.

| To | Run |
| --- | --- |
| See whether it runs | `copilot-relay status` |
| Restart it, for example after an upgrade | `copilot-relay restart` |
| End it, now and at the next login | `copilot-relay stop` |
| Bring it back | `copilot-relay start --background` |

Upgrade with `npm install -g copilot-relay@latest`, then `copilot-relay restart`. Until you restart, the old version keeps serving and `status` shows a `version` row. If the relay cannot start after a restart, for example without a network, the job stays and tries again every minute.

Before you uninstall, run `copilot-relay stop`. npm does not remove the job.

## What it does

`start --background` signs in if needed, checks that the port is free, and gives your system one job named `copilot-relay-background`. It then waits until the relay answers. If the relay does not come up within 90 seconds, or ends before that, the command removes the job and prints the reason.

| System | The job | After a crash |
| --- | --- | --- |
| macOS | `~/Library/LaunchAgents/copilot-relay-background.plist` | Starts again, at most once a minute |
| Linux | `~/.config/systemd/user/copilot-relay-background.service` | Starts again after a minute |
| Windows | A task in Task Scheduler that checks once a minute while you are signed in | Starts again within a minute |

The system restarts a relay that has ended. Nothing restarts one that answers slowly, because that would cut every answer in progress. If `status` reports that the relay does not answer, run `copilot-relay restart`.

Retries never stop, so a laptop that wakes without a network recovers by itself. The `login job` row in `status` shows how the last run ended on macOS and Linux.

## Good to know

- **Proxy:** a background job does not see your terminal's variables. With `upstreamProxy: env`, set the proxy's URL in `config.yaml` instead. See [Configuration](EN-Configuration.md).
- **Logs:** use `copilot-relay logs`. The job's own output is not kept on macOS and Windows; on Linux it is also in `journalctl --user -u copilot-relay-background`.
- **Linux without a login:** run `loginctl enable-linger` once, so the relay runs while you are logged out.
- **Linux without systemd:** the command fails and says so. Run `copilot-relay start` under your own service manager.
- **Node moved:** if a Node version manager removed the version the job uses, `status` says `login job broken`. Run `copilot-relay restart`.
- **`npx`:** the job needs a global install, because an `npx` copy can disappear.

## Move from a job you wrote yourself

The command never changes a job it did not make. If it finds one that mentions copilot-relay, it names it and stops. Remove that job, and any health checker for it, then run `copilot-relay start --background`.

```sh
# macOS: use the name of your own file
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.example.copilot-relay.plist
rm ~/Library/LaunchAgents/com.example.copilot-relay.plist

# Linux
systemctl --user disable --now copilot-relay.service
rm ~/.config/systemd/user/copilot-relay.service
```

```powershell
# Windows
Unregister-ScheduledTask -TaskName "copilot-relay"
```

Then run `copilot-relay stop` once, so no old relay holds the port.
