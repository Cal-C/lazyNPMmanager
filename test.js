// Self-check: add a process, start it, see its output, restart, stop, remove. Run: npm test
const assert = require('assert');
const os = require('os');
const path = require('path');
process.env.LAZYNPM_STORE = path.join(os.tmpdir(), `lazynpm-test-${process.pid}.json`);
const { createServer } = require('./server');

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

  await post(`/api/procs/${p.id}/remove`);
  assert.equal((await get('/api/procs')).length, 0);
  require('fs').rmSync(process.env.LAZYNPM_STORE, { force: true });
  console.log('all checks passed');
  server.close();
})().catch(e => { console.error(e); process.exit(1); });
