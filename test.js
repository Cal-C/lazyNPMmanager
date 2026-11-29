// Self-check: add a process, start it, see its output, restart, stop, remove. Run: npm test
const assert = require('assert');
const os = require('os');
const path = require('path');
process.env.LAZYNPM_STORE = path.join(os.tmpdir(), `lazynpm-test-${process.pid}.json`);
const { createServer, externalNode, procs, stop } = require('./server');
const { spawn } = require('child_process');

// Filtering: manager (1) and anything under a managed shell (10) are hidden; non-node processes too.
assert.deepEqual(externalNode([
  { pid: 1, ppid: 0, name: 'node.exe', cmd: 'manager' },
  { pid: 10, ppid: 1, name: 'cmd.exe', cmd: 'npm run dev' },
  { pid: 11, ppid: 10, name: 'node.exe', cmd: 'vite' },
  { pid: 20, ppid: 0, name: 'node', cmd: 'other app' },
  { pid: 21, ppid: 20, name: 'cmd.exe', cmd: 'shell' },
  { pid: 22, ppid: 21, name: 'node', cmd: 'child of other app (hidden, killed with its parent)' },
  { pid: 30, ppid: 0, name: 'chrome.exe', cmd: 'chrome' },
], new Set([1, 10])), [{ pid: 20, cmd: 'other app', children: ['child of other app (hidden, killed with its parent)'] }]);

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
  assert.equal((await post(`/api/procs/${p.id}/stop`)).running, false);

  const evil = await fetch(base + `/api/procs/${p.id}/start`, { method: 'POST', headers: { Origin: 'http://evil.com' } });
  assert.equal(evil.status, 403, 'cross-site requests blocked');

  // A node process started outside the manager shows up and can be killed; managed ones don't show.
  // Launched via a middle process that exits, so it isn't a descendant of this test (= the manager).
  const launcher = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});c.unref();console.log(c.pid)`;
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

  await post(`/api/procs/${p.id}/remove`);
  assert.equal((await get('/api/procs')).length, 0);
  require('fs').rmSync(process.env.LAZYNPM_STORE, { force: true });
  console.log('all checks passed');
  server.close();
})().catch(async e => {
  console.error(e);
  await Promise.all([...procs.values()].map(stop)); // don't leave test processes running on failure
  process.exit(1);
});
