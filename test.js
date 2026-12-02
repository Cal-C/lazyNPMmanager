// Self-check: add a process, start it, see its output, restart, stop, remove. Run: npm test
const assert = require('assert');
const os = require('os');
const path = require('path');
process.env.LAZYNPM_STORE = path.join(os.tmpdir(), `lazynpm-test-${process.pid}.json`);
const { createServer, externalNode, short, guessCwd, procs, stop } = require('./server');
const { spawn } = require('child_process');

// Filtering: manager (1), its `npm start` wrapper (0 -> 2 -> 3 -> 1), and anything under a managed shell (10)
// are hidden; the terminal (4) above the wrapper and its other children (40) are not; non-node processes neither.
assert.deepEqual(externalNode([
  { pid: 4, ppid: 0, name: 'bash.exe', cmd: 'terminal' },
  { pid: 40, ppid: 4, name: 'node', cmd: 'other thing in same terminal' },
  { pid: 2, ppid: 4, name: 'node.exe', cmd: 'npm start' },
  { pid: 3, ppid: 2, name: 'cmd.exe', cmd: 'shell' },
  { pid: 1, ppid: 3, name: 'node.exe', cmd: 'manager' },
  { pid: 10, ppid: 1, name: 'cmd.exe', cmd: 'npm run dev' },
  { pid: 11, ppid: 10, name: 'node.exe', cmd: 'vite' },
  { pid: 20, ppid: 0, name: 'node', cmd: 'other app' },
  { pid: 21, ppid: 20, name: 'cmd.exe', cmd: 'shell' },
  { pid: 22, ppid: 21, name: 'node', cmd: 'child of other app (hidden, killed with its parent)' },
  { pid: 30, ppid: 0, name: 'chrome.exe', cmd: 'chrome' },
], new Set([1, 10]), 1).map(p => p.pid), [40, 20]);

assert.equal(short(String.raw`"C:\Program Files\nodejs\node.exe" "C:\Program Files\nodejs/node_modules/npm/bin/npm-cli.js" run dev`), 'npm run dev');
assert.equal(short(String.raw`"C:\Program Files\nodejs\\node.exe"  "C:\Program Files\nodejs\node_modules\npm\bin\npx-cli.js" "@playwright/mcp@latest"`), 'npx "@playwright/mcp@latest"');
assert.equal(short('/usr/bin/node /usr/lib/node_modules/npm/bin/npm-cli.js start'), 'npm start');
assert.equal(short('node server.js'), 'node server.js');
assert.equal(guessCwd(-1, ['npm run dev', String.raw`"node" "E:\hobby\app\node_modules\.bin\..\vite\bin\vite.js"`]), String.raw`E:\hobby\app`);
assert.equal(guessCwd(-1, ['node server.js']), '');
assert.equal(guessCwd(-1, [String.raw`"C:\Program Files\nodejs\node.exe" "C:\Program Files\nodejs/node_modules/npm/bin/npm-cli.js" run dev`, 'node tick.js']), '', "npm's own path is not the project");

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (u, b = {}) => fetch(base + u, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json());
  const get = u => fetch(base + u).then(r => r.json());

  const p = await post('/api/procs', { cwd: __dirname, command: 'node -e "console.log(\'hi\'); setInterval(()=>{}, 1000)"', nickname: 'tester' });
  assert.equal(p.nickname, 'tester');
  assert.equal((await post(`/api/procs/${p.id}/start`)).running, true);
  await sleep(800);
  assert.ok((await get(`/api/procs/${p.id}/log`)).includes('hi'), 'output captured');

  const before = (await get('/api/procs'))[0].pid;
  const after = await post(`/api/procs/${p.id}/restart`);
  assert.ok(after.running && after.pid !== before, 'restart gives a new process');

  assert.equal((await post(`/api/procs/${p.id}/update`, { nickname: 'renamed' })).nickname, 'renamed');
  const stopped = await post(`/api/procs/${p.id}/stop`);
  assert.equal(stopped.running, false);
  assert.equal(stopped.exitCode, null, 'a user Stop is not reported as a crash');

  const crasher = await post('/api/procs', { cwd: __dirname, command: 'node -e "process.exit(3)"' });
  await post(`/api/procs/${crasher.id}/start`);
  await sleep(1500);
  assert.equal((await get('/api/procs')).find(x => x.id === crasher.id).exitCode, 3, 'a real crash keeps its exit code');
  await post(`/api/procs/${crasher.id}/remove`);

  const looper = await post('/api/procs', { cwd: __dirname, command: 'node -e "process.exit(3)"', autorestart: true });
  await post(`/api/procs/${looper.id}/start`);
  await sleep(2500);
  const lv = (await get('/api/procs')).find(x => x.id === looper.id);
  assert.ok(lv.crashes >= 2 && lv.restarts >= 1, 'autorestart restarts a crashed process');
  await post(`/api/procs/${looper.id}/remove`);

  // A process that prints its URL, then fails because the port is taken (here: by this test = the manager).
  const port = server.address().port;
  const clash = await post('/api/procs', { cwd: __dirname, command: `node -e "console.log('Local: http://0.0.0.0:${port}/'); require('http').createServer().listen(${port}, '127.0.0.1')"` });
  await post(`/api/procs/${clash.id}/start`);
  let cv;
  for (let i = 0; i < 40 && !cv?.portBusy?.pid; i++) { await sleep(250); cv = (await get('/api/procs')).find(x => x.id === clash.id); }
  assert.equal(cv.url, `http://localhost:${port}/`, 'URL picked up from output');
  assert.equal(cv.portBusy.port, port, 'busy port detected');
  assert.equal(cv.portBusy.pid, process.pid, 'port holder found');
  assert.ok((await post(`/api/procs/${clash.id}/freeport`)).error, 'never kills the manager to free a port');
  await post(`/api/procs/${clash.id}/remove`);

  const evil = await fetch(base + `/api/procs/${p.id}/start`, { method: 'POST', headers: { Origin: 'http://evil.com' } });
  assert.equal(evil.status, 403, 'cross-site requests blocked');

  // A node process started outside the manager shows up and can be killed; managed ones don't show.
  // Launched via a middle process that exits, so it isn't a descendant of this test (= the manager).
  // The outsider runs a script file, not `node -e ...`: its recorded command line has no quotes, and adopting
  // re-runs it through a shell, where `>` in `()=>{}` would redirect into a stray file.
  const keepalive = path.join(os.tmpdir(), 'lazynpm-keepalive.js');
  require('fs').writeFileSync(keepalive, 'setInterval(() => {}, 1000);');
  const launcher = `const c=require('child_process').spawn(process.execPath,[${JSON.stringify(keepalive)}],{detached:true,stdio:'ignore'});c.unref();console.log(c.pid)`;
  const outsiderPid = await new Promise(r => { const l = spawn(process.execPath, ['-e', launcher]); l.stdout.on('data', d => r(+d)); });
  await post(`/api/procs/${p.id}/start`);
  await sleep(800);
  const managedPid = (await get('/api/procs'))[0].pid;
  let ext = await get('/api/external');
  assert.ok(ext.some(e => e.pid === outsiderPid), 'outside process listed');
  assert.ok(!ext.some(e => e.pid === process.pid || e.pid === managedPid), 'own processes not listed');
  assert.ok((await post(`/api/external/${outsiderPid}/kill`)).ok);
  await sleep(1000);
  assert.throws(() => process.kill(outsiderPid, 0), 'outside process killed');
  assert.equal((await fetch(base + '/api/external/4/kill', { method: 'POST' })).status, 404, 'arbitrary pid refused');

  // Adopt: a bad folder is refused without killing anything; a good one replaces the outside copy with a managed one.
  const outsider2 = await new Promise(r => { const l = spawn(process.execPath, ['-e', launcher]); l.stdout.on('data', d => r(+d)); });
  await sleep(300);
  const cmd = (await get('/api/external')).find(e => e.pid === outsider2).command;
  assert.ok((await post('/api/procs', { cwd: path.join(os.tmpdir(), 'lazynpm-missing-folder'), command: cmd, adoptPid: outsider2 })).error);
  process.kill(outsider2, 0); // still alive
  const adopted = await post('/api/procs', { cwd: __dirname, command: cmd, adoptPid: outsider2, nickname: 'adopted' });
  assert.ok(adopted.running, 'adopted process runs under the manager');
  assert.throws(() => process.kill(outsider2, 0), 'outside copy stopped');
  assert.ok((await post('/api/procs', { cwd: __dirname, command: cmd, adoptPid: 4 })).error, 'arbitrary pid not adoptable');
  await post(`/api/procs/${adopted.id}/remove`);

  await post(`/api/procs/${p.id}/remove`);
  assert.equal((await get('/api/procs')).length, 0);
  server.close();

  // Restart: a real manager process replaces itself with a new one that resumes what was running.
  const rport = 20000 + Math.floor(Math.random() * 20000);
  const rbase = `http://127.0.0.1:${rport}`;
  spawn(process.execPath, [path.join(__dirname, 'server.js'), '--no-open'], { env: { ...process.env, PORT: rport }, stdio: 'ignore' });
  const rget = async u => { for (let i = 0; i < 60; i++) { try { return await (await fetch(rbase + u)).json(); } catch { await sleep(250); } } throw new Error('manager did not come up'); };
  const rpost = (u, b = {}) => fetch(rbase + u, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json());
  const oldSelf = await rget('/api/self');
  const rp = await rpost('/api/procs', { cwd: __dirname, command: 'node -e "setInterval(()=>{}, 1000)"' });
  await rpost(`/api/procs/${rp.id}/start`);
  await rpost('/api/restart').catch(() => {});
  let newSelf;
  for (let i = 0; i < 60; i++) { newSelf = await rget('/api/self').catch(() => null); if (newSelf && newSelf.pid !== oldSelf.pid) break; await sleep(250); }
  assert.notEqual(newSelf.pid, oldSelf.pid, 'new manager process after restart');
  assert.ok((await rget('/api/procs')).find(x => x.id === rp.id).running, 'running process resumed after restart');
  await rpost('/api/shutdown').catch(() => {});

  require('fs').rmSync(process.env.LAZYNPM_STORE, { force: true });
  console.log('all checks passed');
})().catch(async e => {
  console.error(e);
  await Promise.all([...procs.values()].map(stop)); // don't leave test processes running on failure
  process.exit(1);
});
