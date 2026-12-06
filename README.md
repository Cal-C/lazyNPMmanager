# lazy-npm-manager

A tiny local GUI for your npm processes. No dependencies — just Node.

- Add any command (`npm run dev`, `npm start`, ...) in any project folder; pick from that folder's `package.json` scripts
- Start / Stop / Restart, or Start all / Stop all
- Give each process a nickname
- Live output (last 500 lines), with follow + clear
- Autostart chosen processes when the manager launches
- Restart on crash (optional, per process), backing off 1s → 16s and giving up after 5 crashes in a row
- **Open** button for the first `http://localhost:…` URL a process prints
- When a start fails with "port in use", shows which process holds the port, with **Free port & start**
- Browser notification when a process crashes while the tab is in the background
- Uptime, restart count and crash count on each process
- See every other node/npm process running on your machine (ones the manager didn't start), with what it spawned, and kill it
- **Make managed**: take over an outside process. It is stopped and the same command restarted under the manager, so you get its output and controls (on Windows you confirm the project folder, since it can only be guessed)
- The manager lists itself at the top, with **Restart** (picks up code changes and resumes whatever was running; the new copy runs in the background) and **Shut down**
- Black-and-white art deco look; color only for status (green running, red crashed)
- Stops the whole process tree (so `npm run dev` doesn't leave a stray server behind)

## Run

```sh
git clone https://github.com/Cal-C/lazyNPMmanager
cd lazyNPMmanager
npm start
```

On Windows, `powershell -File shortcut.ps1` puts a **lazy npm manager** shortcut (sleepy guy icon) on your Desktop: double-click to launch, or to reopen the page if it's already running.

It opens http://localhost:4949. Use `PORT=5000` to change the port and `--no-open` to skip opening the browser.
Your process list is saved to `~/.lazynpm.json`. Ctrl+C stops the manager and everything it started.

The server only listens on 127.0.0.1 and rejects cross-site requests.

## Test

```sh
npm test
```
