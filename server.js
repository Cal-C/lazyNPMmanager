#!/usr/bin/env node
// lazy-npm-manager: zero-dependency local GUI for running/stopping/restarting npm processes.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec } = require('child_process');

const STORE = process.env.LAZYNPM_STORE || path.join(os.homedir(), '.lazynpm.json');
const MAX_LOG = 500;
const procs = new Map(); // id -> { id, nickname, cwd, command, autostart, autorestart, child, log[], startedAt, exitCode, starts, crashes, url, portBusy }

function save() {
  const data = [...procs.values()].map(({ id, nickname, cwd, command, autostart, autorestart }) => ({ id, nickname, cwd, command, autostart, autorestart }));
  fs.writeFileSync(STORE, JSON.stringify(data, null, 2));
}

function load() {
  if (!fs.existsSync(STORE)) return;
  try {
    for (const p of JSON.parse(fs.readFileSync(STORE, 'utf8'))) procs.set(p.id, { ...p, log: [], child: null });
  } catch (e) {
    console.error(`Could not read ${STORE}: ${e.message}`);
  }
}

function pushLog(p, text) {
  for (const line of text.toString().split(/\r?\n/)) {
    if (!line) continue;
    p.log.push(line);
    // shortcut: a URL or error split across two output chunks is missed; fine for dev servers, which print whole lines.
    const plain = line.replace(/\x1b\[[\d;]*m/g, '');
    const url = !p.url && plain.match(/https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+[^\s'"]*/);
    if (url) p.url = url[0].replace('0.0.0.0', 'localhost');
    const busy = !p.portBusy && plain.match(/EADDRINUSE.*?:(\d+)|port (\d+) is (?:already )?in use/i);
    if (busy) notePortBusy(p, +(busy[1] || busy[2]));
  }
  if (p.log.length > MAX_LOG) p.log.splice(0, p.log.length - MAX_LOG);
}

function start(p) {
  if (p.child) return;
  clearTimeout(p.retryTimer); p.retryTimer = null;
  if (!fs.existsSync(p.cwd)) return pushLog(p, `[lazynpm] folder not found: ${p.cwd}`);
  pushLog(p, `[lazynpm] $ ${p.command}`);
  const child = spawn(p.command, { cwd: p.cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true, env: { ...process.env, FORCE_COLOR: '1' } });
  p.child = child;
  p.startedAt = Date.now();
  p.exitCode = null;
  p.starts = (p.starts || 0) + 1;
  p.url = p.portBusy = null;
  child.stdout.on('data', d => pushLog(p, d));
  child.stderr.on('data', d => pushLog(p, d));
  child.on('error', e => pushLog(p, `[lazynpm] ${e.message}`));
  child.on('exit', code => {
    pushLog(p, `[lazynpm] exited with code ${code}`);
    // A user Stop isn't a crash (taskkill makes it exit 1 on Windows), so only record codes from exits on its own.
    if (p.child === child) {
      p.child = null; p.exitCode = child.stoppedByUser ? null : code;
      if (p.exitCode) { p.crashes = (p.crashes || 0) + 1; retry(p); }
    }
  });
}

// Restart on crash, backing off 1s, 2s, 4s, 8s, 16s; a run that lasted 30s+ resets the count, so only crash loops give up.
function retry(p) {
  if (!p.autorestart) return;
  if (Date.now() - p.startedAt > 30000) p.retries = 0;
  p.retries = p.retries || 0;
  if (p.retries >= 5) return pushLog(p, '[lazynpm] crashed 5 times in a row, not restarting again');
  const delay = 1000 * 2 ** p.retries++;
  pushLog(p, `[lazynpm] restarting in ${delay / 1000}s`);
  p.retryTimer = setTimeout(() => start(p), delay);
}

// pid listening on a TCP port, or 0. port is always a number from a regex, so it's safe in the shell command.
function portPid(port) {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return exec(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, (err, out) => resolve(+String(out).trim().split('\n')[0] || 0));
    exec('netstat -ano', { windowsHide: true }, (err, out) => {
      const row = String(out || '').split('\n').map(l => l.trim().split(/\s+/))
        .find(c => c[0] === 'TCP' && c[3] === 'LISTENING' && c[1].endsWith(`:${port}`));
      resolve(row ? +row[4] : 0);
    });
  });
}

async function notePortBusy(p, port) {
  p.portBusy = { port };
  const pid = await portPid(port);
  const holder = pid && (await listAll()).find(x => x.pid === pid);
  if (p.portBusy?.port === port) p.portBusy = { port, pid, command: holder ? short(holder.cmd) || holder.name : '' }; // unless restarted meanwhile
}

// npm spawns children (node, vite, ...) so kill the whole tree, not just the shell.
function stop(p) {
  return new Promise(resolve => {
    clearTimeout(p.retryTimer); p.retryTimer = null;
    const child = p.child;
    if (!child) return resolve();
    child.stoppedByUser = true;
    child.once('exit', () => resolve());
    if (process.platform === 'win32') exec(`taskkill /pid ${child.pid} /T /F`, { windowsHide: true });
    else try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    setTimeout(resolve, 5000); // don't hang the UI if the tree refuses to die
  });
}

// All processes as [{ pid, ppid, name, cmd }].
function listAll() {
  return new Promise(resolve => {
    const cmd = process.platform === 'win32'
      ? 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"'
      : 'ps -A -o pid=,ppid=,args=';
    exec(cmd, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out) => {
      if (err) return resolve([]);
      if (process.platform === 'win32') {
        // PowerShell wraps long lines, putting raw newlines inside JSON strings where spaces were
        let list; try { list = JSON.parse((out || '[]').replace(/[\x00-\x1f]+/g, ' ')); } catch { return resolve([]); }
        return resolve([].concat(list).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' })));
      }
      resolve(out.split('\n').map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
        .map(([, pid, ppid, cmd]) => ({ pid: +pid, ppid: +ppid, name: path.basename(cmd.split(' ')[0]), cmd })));
    });
  });
}

const isNode = name => /^node(\.exe)?$/i.test(name);

// '"C:\Program Files\nodejs\node.exe" "...\npm-cli.js" run dev' -> 'npm run dev'
const short = cmd => cmd
  .replace(/^("[^"]*node(\.exe)?"|\S*node(\.exe)?)\s+/i, 'node ')
  .replace(/^node ("[^"]*(npm|npx)-cli\.js"|\S*(npm|npx)-cli\.js)/i, (m, a, b, c) => b || c)
  .replace(/\s+/g, ' ').trim();

// shortcut: Windows has no cheap way to read another process's cwd, so guess the project folder
// from the first node_modules path in its command lines; the user confirms it in the dialog.
function guessCwd(pid, cmds) {
  try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch {}
  // short() first, so node's/npm's own install paths aren't mistaken for the project; skip npx's cache too.
  for (const c of cmds.map(short)) { const m = c.match(/"?([A-Za-z]:\\[^"]*?|\/[^"\s]*?)[\\/]node_modules[\\/]/); if (m && !/_npx/.test(m[1])) return m[1]; }
  return '';
}

// Node processes that are not this manager (or its npm wrapper) and not descended from something it started.
function externalNode(all, ownPids, selfPid) {
  const byPid = new Map(all.map(p => [p.pid, p]));
  const parent = pid => byPid.get(pid)?.ppid;
  const under = (pid, set) => {
    for (let i = 0; pid && i < 64; i++, pid = parent(pid)) if (set.has(pid)) return true; // i<64 guards against pid-reuse cycles
    return false;
  };
  // `npm start` runs node(npm) -> shell -> node(manager): hide those node ancestors, but walk through shells
  // without hiding them, since a terminal shell's other children aren't ours.
  const own = new Set(ownPids);
  for (let pid = parent(selfPid), i = 0; byPid.has(pid) && i < 8; pid = parent(pid), i++) {
    const p = byPid.get(pid);
    if (isNode(p.name)) own.add(pid);
    else if (!/^(cmd\.exe|sh|bash|dash|zsh)$/i.test(p.name)) break;
  }
  const nodes = all.filter(p => isNode(p.name) && !under(p.pid, own));
  // Show only the top of each tree (e.g. `npm run dev`, not also its vite child); killing it takes the tree.
  const nodePids = new Set(nodes.map(p => p.pid));
  return nodes.filter(p => !under(parent(p.pid), nodePids)).map(({ pid, cmd }) => {
    const children = nodes.filter(c => c.pid !== pid && under(c.pid, new Set([pid]))).map(c => c.cmd);
    return { pid, command: short(cmd), children: children.map(short), cwd: guessCwd(pid, [cmd, ...children]) };
  });
}

async function external() {
  const own = new Set([process.pid, ...[...procs.values()].filter(p => p.child).map(p => p.child.pid)]);
  return externalNode(await listAll(), own, process.pid);
}

function killTree(pid) {
  return new Promise(resolve => {
    if (process.platform === 'win32') return exec(`taskkill /pid ${pid} /T /F`, { windowsHide: true }, () => resolve());
    try { process.kill(pid, 'SIGTERM'); } catch { return resolve(); }
    const t0 = Date.now();
    const poll = setInterval(() => {
      try { process.kill(pid, 0); if (Date.now() - t0 < 5000) return; } catch {}
      clearInterval(poll); resolve();
    }, 100);
  });
}

const startedAt = Date.now();

function view(p) {
  return { id: p.id, nickname: p.nickname, cwd: p.cwd, command: p.command, autostart: !!p.autostart, autorestart: !!p.autorestart,
    running: !!p.child, pid: p.child?.pid, startedAt: p.startedAt, exitCode: p.exitCode, retrying: !!p.retryTimer,
    restarts: Math.max(0, (p.starts || 0) - 1), crashes: p.crashes || 0, url: p.url, portBusy: p.portBusy };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(200, { 'Content-Type': 'image/x-icon' });
    return fs.createReadStream(path.join(__dirname, 'icon.ico')).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/api/procs') return send(200, [...procs.values()].map(view));

  if (req.method === 'GET' && url.pathname === '/api/external') return send(200, await external());
  if (req.method === 'GET' && url.pathname === '/api/self') return send(200, { pid: process.pid, startedAt, cwd: process.cwd(), store: STORE });

  if (req.method === 'GET' && url.pathname === '/api/scripts') {
    // List package.json scripts in a folder so the user can pick one instead of typing.
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(url.searchParams.get('cwd') || '', 'package.json'), 'utf8'));
      return send(200, Object.keys(pkg.scripts || {}));
    } catch { return send(200, []); }
  }

  const logMatch = req.method === 'GET' && url.pathname.match(/^\/api\/procs\/([^/]+)\/log$/);
  if (logMatch) return procs.has(logMatch[1]) ? send(200, procs.get(logMatch[1]).log) : send(404, { error: 'unknown process' });

  if (req.method !== 'POST') return send(404, { error: 'not found' });
  // Block cross-site requests: a random web page must not be able to run commands on this machine.
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return send(403, { error: 'bad origin' });
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return send(403, { error: 'bad host' }); // DNS rebinding
  let body;
  try { body = await readBody(req); } catch { return send(400, { error: 'bad json' }); }

  if (url.pathname === '/api/shutdown') { send(200, { ok: true }); return shutdown(); }
  if (url.pathname === '/api/restart') { send(200, { ok: true }); return restartSelf(); }

  // Only ever kill pids currently in the external node list, never an arbitrary pid.
  const isExternal = async pid => (await external()).some(p => p.pid === pid);

  if (url.pathname === '/api/procs') {
    if (!body.cwd || !body.command) return send(400, { error: 'cwd and command required' });
    // Check before adopting, so we never kill an external process and then fail to restart it.
    if (!fs.existsSync(body.cwd)) return send(400, { error: `folder not found: ${body.cwd}` });
    const adoptPid = Number(body.adoptPid) || 0;
    if (adoptPid && !(await isExternal(adoptPid))) return send(404, { error: 'not an external node process' });
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const p = { id, nickname: body.nickname || path.basename(body.cwd) + ': ' + body.command, cwd: path.resolve(body.cwd), command: body.command, autostart: !!body.autostart, autorestart: !!body.autorestart, log: [], child: null };
    procs.set(id, p);
    save();
    // Adopt = stop the outside copy (freeing its port) and run the same command under the manager.
    if (adoptPid) { await killTree(adoptPid); pushLog(p, `[lazynpm] adopted: stopped outside pid ${adoptPid}`); start(p); }
    return send(200, view(p));
  }

  const ext = url.pathname.match(/^\/api\/external\/(\d+)\/kill$/);
  if (ext) {
    if (!(await isExternal(+ext[1]))) return send(404, { error: 'not an external node process' });
    await killTree(+ext[1]);
    return send(200, { ok: true });
  }

  const m = url.pathname.match(/^\/api\/procs\/([^/]+)\/(\w+)$/);
  const p = m && procs.get(m[1]);
  if (!p) return send(404, { error: 'unknown process' });
  switch (m[2]) {
    case 'start': p.retries = 0; start(p); break;
    case 'stop': await stop(p); break;
    case 'restart': p.retries = 0; await stop(p); start(p); break;
    case 'freeport': { // kill whatever holds the port this process reported busy, then start it
      const pid = p.portBusy && await portPid(p.portBusy.port);
      if (pid === process.pid) return send(400, { error: 'that port is the manager itself' });
      await stop(p);
      if (pid) await killTree(pid);
      p.retries = 0; start(p); break;
    }
    case 'clear': p.log = []; break;
    case 'update':
      for (const k of ['nickname', 'command', 'cwd']) if (typeof body[k] === 'string' && body[k].trim()) p[k] = body[k].trim();
      for (const k of ['autostart', 'autorestart']) if (typeof body[k] === 'boolean') p[k] = body[k];
      save(); break;
    case 'remove': await stop(p); procs.delete(p.id); save(); return send(200, { ok: true });
    default: return send(404, { error: 'unknown action' });
  }
  send(200, view(p));
}

function createServer() {
  return http.createServer((req, res) => handle(req, res).catch(e => { res.writeHead(500); res.end(e.message); }));
}

async function shutdown() {
  await Promise.all([...procs.values()].map(stop));
  process.exit(0);
}

let mainServer = null;

const openBrowser = url => exec(process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open ${url}` : `xdg-open ${url}`, { windowsHide: true });

// Restart = launch a fresh copy (so code changes are picked up) that resumes what was running, then exit.
// The new copy runs in the background, detached from any terminal the old one was started from.
async function restartSelf() {
  const running = [...procs.values()].filter(p => p.child).map(p => p.id);
  await Promise.all([...procs.values()].map(stop));
  if (mainServer) await new Promise(r => { mainServer.close(r); mainServer.closeAllConnections(); });
  const args = process.argv.slice(2).filter(a => a !== '--no-open');
  spawn(process.execPath, [__filename, ...args, '--no-open'], {
    cwd: process.cwd(), detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, LAZYNPM_RESUME: running.join(',') },
  }).unref();
  process.exit(0);
}

if (require.main === module) {
  load();
  const resume = new Set((process.env.LAZYNPM_RESUME || '').split(',').filter(Boolean));
  delete process.env.LAZYNPM_RESUME; // don't leak into managed processes' env
  const port = Number(process.env.PORT) || 4949;
  mainServer = createServer();
  let tries = 0;
  // After a restart the old copy may still be releasing the port for a moment.
  mainServer.on('error', e => {
    if (e.code !== 'EADDRINUSE') throw e;
    // Launched again (e.g. double-clicked) while already running: just show the running one.
    if (!resume.size && !process.argv.includes('--no-open')) { openBrowser(`http://localhost:${port}`); return setTimeout(() => process.exit(0), 1000); }
    if (++tries > 20) throw e;
    setTimeout(() => mainServer.listen(port, '127.0.0.1'), 250);
  });
  mainServer.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log(`lazy-npm-manager running at ${url}  (Ctrl+C stops it and all managed processes)`);
    for (const p of procs.values()) if (p.autostart || resume.has(p.id)) start(p);
    if (!process.argv.includes('--no-open')) openBrowser(url);
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer, procs, stop, externalNode, short, guessCwd };
