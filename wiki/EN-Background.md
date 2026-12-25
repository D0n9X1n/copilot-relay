# Run in the background

[中文](ZH-Background.md)

```sh
copilot-relay start --background
```

The relay now runs without a terminal, starts when you log in, and starts again after a crash. It
needs no configuration and no administrator rights, and it is only for your own user.

- `copilot-relay status` shows whether it runs.
- `copilot-relay restart` restarts it. Do this after `npm install -g copilot-relay@latest`: until
  then the old version keeps serving.
- `copilot-relay stop` ends it, also for the next login. **Run this before you uninstall**, because
  npm does not remove the job.

## What it does

The command signs in if needed, checks that the port is free, and gives your system one job named
`copilot-relay-background`. If the relay ends or does not answer within 90 seconds, the command
removes the job and prints the reason.

| System | The job | After a crash |
| --- | --- | --- |
| macOS | `~/Library/LaunchAgents/copilot-relay-background.plist` | Starts again, at most once a minute |
| Linux | `~/.config/systemd/user/copilot-relay-background.service` | Starts again after a minute |
| Windows | A task in Task Scheduler that checks once a minute while you are signed in | Starts again within a minute |

Retries never stop, so a laptop that wakes without a network recovers by itself. A relay that runs
but does not answer is not restarted, because that would cut every answer in progress; run
`copilot-relay restart`. On macOS and Linux, the `login job` row in `status` says how the last run
ended.

## Its name

The relay runs as `copilot-relay`, not `node`, so you can find it among other Node programs:

| System | Where it says `copilot-relay` | Where it does not |
| --- | --- | --- |
| macOS | Activity Monitor, `ps`, and **Login Items** in System Settings, which may list it under Node.js Foundation | `top` says `node` |
| Linux | `ps`, `top`, `htop` | |
| Windows | **Details** in Task Manager and `tasklist`, as `copilot-relay.exe` | **Processes** in Task Manager shows Node's own description, "Node.js JavaScript Runtime" |

If your computer blocks programs in your own folder, the relay runs as `node` instead.

The job runs Node through a link in `~/.copilot-relay/background`. On Windows that can be a copy of
Node, about 100 MB; run `copilot-relay restart` after a Node upgrade there, or the job keeps the old
Node. `copilot-relay stop` removes the link.

## Good to know

- **Proxy:** the job does not see your terminal's variables. Set the proxy's URL in `upstreamProxy`,
  not `env`; see [Configuration](EN-Configuration.md).
- **Logs:** use `copilot-relay logs`. On Linux, `journalctl --user -u copilot-relay-background` also
  has the job's output; macOS and Windows do not keep it.
- **Linux while logged out:** run `loginctl enable-linger` once.
- **Linux without systemd:** the command fails. Run `copilot-relay start` under your own service
  manager.
- **`login job broken` in `status`:** the Node version the job uses is gone. Run
  `copilot-relay restart`.
- **`npx`:** the job needs a global install, because an `npx` copy can disappear.

## Move from a job you wrote yourself

The command never changes a job it did not make. If it finds one that mentions copilot-relay, it
names it and stops. Remove that job and any health check you wrote for it, using your own names:

```sh
# macOS
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.example.copilot-relay.plist
rm ~/Library/LaunchAgents/com.example.copilot-relay.plist
# Linux
systemctl --user disable --now copilot-relay.service
rm ~/.config/systemd/user/copilot-relay.service
# Windows, in PowerShell
Unregister-ScheduledTask -TaskName "copilot-relay"
```

Then run `copilot-relay stop`, which frees the port, and `copilot-relay start --background`.
