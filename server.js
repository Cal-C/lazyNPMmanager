#!/usr/bin/env node
// lazy-npm-manager: zero-dependency local GUI for running/stopping/restarting npm processes.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec } = require('child_process');

const STORE = process.env.LAZYNPM_STORE || path.join(os.homedir(), '.lazynpm.json');
const MAX_LOG = 500;
const procs = new Map(); // id -> { id, nickname, cwd, command, autostart, child, log[], startedAt, exitCode }

function save() {
  const data = [...procs.values()].map(({ id, nickname, cwd, command, autostart }) => ({ id, nickname, cwd, command, autostart }));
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
  for (const line of text.toString().split(/\r?\n/)) if (line) p.log.push(line);
  if (p.log.length > MAX_LOG) p.log.splice(0, p.log.length - MAX_LOG);
}

function start(p) {
  if (p.child) return;
  if (!fs.existsSync(p.cwd)) return pushLog(p, `[lazynpm] folder not found: ${p.cwd}`);
  pushLog(p, `[lazynpm] $ ${p.command}`);
  const child = spawn(p.command, { cwd: p.cwd, shell: true, detached: process.platform !== 'win32', env: { ...process.env, FORCE_COLOR: '0' } });
  p.child = child;
  p.startedAt = Date.now();
  p.exitCode = null;
  child.stdout.on('data', d => pushLog(p, d));
  child.stderr.on('data', d => pushLog(p, d));
  child.on('error', e => pushLog(p, `[lazynpm] ${e.message}`));
  child.on('exit', code => {
    pushLog(p, `[lazynpm] exited with code ${code}`);
    if (p.child === child) { p.child = null; p.exitCode = code; }
  });
}

// npm spawns children (node, vite, ...) so kill the whole tree, not just the shell.
function stop(p) {
  return new Promise(resolve => {
    const child = p.child;
    if (!child) return resolve();
    child.once('exit', () => resolve());
    if (process.platform === 'win32') exec(`taskkill /pid ${child.pid} /T /F`);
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
        return resolve([].concat(JSON.parse(out || '[]')).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' })));
      }
      resolve(out.split('\n').map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
        .map(([, pid, ppid, cmd]) => ({ pid: +pid, ppid: +ppid, name: path.basename(cmd.split(' ')[0]), cmd })));
    });
  });
}

// Node processes that are not this manager and not descended from something it started.
function externalNode(all, ownPids) {
  const parent = new Map(all.map(p => [p.pid, p.ppid]));
  const under = (pid, set) => {
    for (let i = 0; pid && i < 64; i++, pid = parent.get(pid)) if (set.has(pid)) return true; // i<64 guards against pid-reuse cycles
    return false;
  };
  const nodes = all.filter(p => /^node(\.exe)?$/i.test(p.name) && !under(p.pid, ownPids));
  // Show only the top of each tree (e.g. `npm run dev`, not also its vite child); killing it takes the tree.
  const nodePids = new Set(nodes.map(p => p.pid));
  return nodes.filter(p => !under(parent.get(p.pid), nodePids)).map(({ pid, cmd }) => ({
    pid, cmd, children: nodes.filter(c => c.pid !== pid && under(c.pid, new Set([pid]))).map(c => c.cmd),
  }));
}

async function external() {
  const own = new Set([process.pid, ...[...procs.values()].filter(p => p.child).map(p => p.child.pid)]);
  return externalNode(await listAll(), own);
}

function view(p) {
  return { id: p.id, nickname: p.nickname, cwd: p.cwd, command: p.command, autostart: !!p.autostart,
    running: !!p.child, pid: p.child?.pid, startedAt: p.startedAt, exitCode: p.exitCode };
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
  if (req.method === 'GET' && url.pathname === '/api/procs') return send(200, [...procs.values()].map(view));

  if (req.method === 'GET' && url.pathname === '/api/external') return send(200, await external());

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

  if (url.pathname === '/api/procs') {
    if (!body.cwd || !body.command) return send(400, { error: 'cwd and command required' });
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const p = { id, nickname: body.nickname || path.basename(body.cwd) + ': ' + body.command, cwd: path.resolve(body.cwd), command: body.command, autostart: false, log: [], child: null };
    procs.set(id, p);
    save();
    return send(200, view(p));
  }

  const ext = url.pathname.match(/^\/api\/external\/(\d+)\/kill$/);
  if (ext) {
    const pid = +ext[1];
    // Only kill pids that are currently in the external node list, never an arbitrary pid.
    if (!(await external()).some(p => p.pid === pid)) return send(404, { error: 'not an external node process' });
    if (process.platform === 'win32') exec(`taskkill /pid ${pid} /T /F`);
    else try { process.kill(pid, 'SIGTERM'); } catch {}
    return send(200, { ok: true });
  }

  const m = url.pathname.match(/^\/api\/procs\/([^/]+)\/(\w+)$/);
  const p = m && procs.get(m[1]);
  if (!p) return send(404, { error: 'unknown process' });
  switch (m[2]) {
    case 'start': start(p); break;
    case 'stop': await stop(p); break;
    case 'restart': await stop(p); start(p); break;
    case 'clear': p.log = []; break;
    case 'update':
      for (const k of ['nickname', 'command', 'cwd']) if (typeof body[k] === 'string' && body[k].trim()) p[k] = body[k].trim();
      if (typeof body.autostart === 'boolean') p.autostart = body.autostart;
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

if (require.main === module) {
  load();
  const port = Number(process.env.PORT) || 4949;
  createServer().listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log(`lazy-npm-manager running at ${url}  (Ctrl+C stops it and all managed processes)`);
    for (const p of procs.values()) if (p.autostart) start(p);
    if (!process.argv.includes('--no-open')) {
      const opener = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open ${url}` : `xdg-open ${url}`;
      exec(opener);
    }
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer, procs, stop, externalNode };
