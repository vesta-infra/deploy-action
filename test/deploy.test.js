import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, run } from '../src/deploy.js'
import { readInputs } from '../src/actions.js'

const TOKEN = 'vst_secret-token'
const STATUS = '/api/v1/apps/web/deployments/d1?environment=staging&tag=abc'
const accepted = { id: 'd1', image: 'ghcr.io/acme/web:abc', statusUrl: STATUS }

/** Vesta, answering the deploy and then each status request in turn; the last one repeats. */
async function vesta(t, { deploy = [202, accepted], statuses = [[200, { status: 'running' }]], prefix = '' } = {}) {
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body && JSON.parse(body) })
    const turn = requests.filter((r) => r.method === 'GET').length - 1
    const [code, reply, headers] = req.method === 'POST' ? deploy : statuses[Math.min(turn, statuses.length - 1)]
    if (code === 'drop') return req.socket.destroy()
    res.writeHead(code, headers).end(typeof reply === 'string' ? reply : JSON.stringify(reply))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}${prefix}`, requests }
}

async function deployTo(url, inputs = {}) {
  const got = { masked: [], warnings: [], errors: [], logs: [], outputs: {}, summary: [] }
  await run(
    { url, token: TOKEN, app: 'web', environment: 'staging', tag: 'abc', reason: 'r', commitSHA: 'c1', wait: 'true', timeout: '10s', ...inputs },
    {
      mask: (s) => got.masked.push(s),
      warn: (s) => got.warnings.push(s),
      fail: (s) => got.errors.push(s),
      log: (s) => got.logs.push(s),
      setOutput: (k, v) => (got.outputs[k] = v),
      summary: (rows) => got.summary.push(...rows),
    },
    { pollEvery: 5 },
  )
  const { masked, ...shown } = got
  assert.ok(!JSON.stringify(shown).includes(TOKEN), 'the token was printed')
  return got
}

test('waits until the new version is running', async (t) => {
  const v = await vesta(t, { statuses: [[200, { status: 'deploying' }], [200, { status: 'deploying' }], [200, { status: 'running' }]] })
  const got = await deployTo(v.url)
  assert.deepEqual(got.errors, [])
  assert.deepEqual(got.outputs, { 'deployment-id': 'd1', image: accepted.image, status: 'running' })
  assert.deepEqual(got.masked, [TOKEN])
  assert.equal(v.requests.length, 4)
  assert.equal(v.requests[0].url, '/api/v1/apps/web/deploy')
  assert.deepEqual(v.requests[0].body, { environment: 'staging', tag: 'abc', reason: 'r', commitSHA: 'c1' })
  assert.ok(v.requests.every((r) => r.auth === `Bearer ${TOKEN}`))
  assert.equal(v.requests[1].url, STATUS)
})

test('works when Vesta is served under a path', async (t) => {
  const v = await vesta(t, { prefix: '/vesta/' })
  assert.equal((await deployTo(v.url)).outputs.status, 'running')
  assert.deepEqual(v.requests.map((r) => r.url), ['/vesta/api/v1/apps/web/deploy', '/vesta' + STATUS])
})

for (const [status, reason, expected] of [
  ['failed', 'ImagePullBackOff: not found', /did not start.*ImagePullBackOff: not found/],
  ['superseded', 'staging has since been given the tag v3', /Another deploy replaced.*v3/],
]) {
  test(`fails the job when the deploy is ${status}`, async (t) => {
    const v = await vesta(t, { statuses: [[200, { status, reason }]] })
    const got = await deployTo(v.url)
    assert.match(got.errors.join(), expected)
    assert.equal(got.outputs.status, status)
  })
}

test('passes with a warning when the app is stopped', async (t) => {
  const v = await vesta(t, { statuses: [[200, { status: 'stopped', reason: 'the app is asleep' }]] })
  const got = await deployTo(v.url)
  assert.deepEqual(got.errors, [])
  assert.match(got.warnings.join(), /nothing is running: the app is asleep/)
})

test('fails when time runs out', async (t) => {
  const v = await vesta(t, { statuses: [[200, { status: 'deploying' }]] })
  const got = await deployTo(v.url, { timeout: '1s' })
  assert.match(got.errors.join(), /not running after 1s/)
  assert.equal(got.outputs.status, 'timeout')
})

test('does not wait when told not to', async (t) => {
  const v = await vesta(t)
  const got = await deployTo(v.url, { wait: 'false' })
  assert.equal(got.outputs.status, 'accepted')
  assert.equal(v.requests.length, 1)
})

test('passes with a warning on a Vesta that cannot report', async (t) => {
  for (const options of [
    { deploy: [202, { ...accepted, statusUrl: '/api/v1/apps/web/deployments/d1' }] },
    { statuses: [[404, '404 page not found']] },
  ]) {
    const got = await deployTo((await vesta(t, options)).url)
    assert.deepEqual(got.errors, [])
    assert.equal(got.outputs.status, 'accepted')
    assert.match(got.warnings.join(), /Upgrade Vesta/)
  }
})

test('keeps waiting through short failures, and says so once', async (t) => {
  const v = await vesta(t, { statuses: [[502, '<html>'], [502, '<html>'], ['drop'], [429, {}], [200, { status: 'running' }]] })
  const got = await deployTo(v.url)
  assert.equal(got.outputs.status, 'running')
  assert.equal(got.logs.filter((l) => l.includes('(502)')).length, 1)
})

test('stops waiting when it is refused', async (t) => {
  const v = await vesta(t, { statuses: [[403, { message: 'no' }]] })
  assert.match((await deployTo(v.url)).errors.join(), /accepted, but its status could not be read \(403\). no/)
})

for (const [name, reply, expected] of [
  ['a bad request', [400, { message: 'environment "x" not found on app web' }], /refused.*environment "x" not found/],
  ['a bad token', [401, { message: 'invalid token' }], /expired or been deleted/],
  ['no permission', [403, { message: 'scope' }], /needs the deploy scope/],
  ['an unknown app', [404, { message: 'app not found' }], /no app called web/],
  ['a wrong address', [404, 'not found'], /No Vesta API was found/],
  ['a login page', [200, '<html>login</html>'], /status 200/],
  ['an unrelated 202', [202, 'ok'], /did not answer like Vesta/],
  ['a server error', [500, { message: 'boom' }], /status 500. Vesta said: boom/],
]) {
  test(`explains ${name}`, async (t) => {
    const v = await vesta(t, { deploy: reply })
    const got = await deployTo(v.url)
    assert.match(got.errors.join(), expected)
    assert.equal(got.outputs.status, 'failed')
    assert.equal(v.requests.length, 1)
  })
}

test('sends the deploy once, even when the answer is lost', async (t) => {
  const v = await vesta(t, { deploy: ['drop'] })
  assert.match((await deployTo(v.url)).errors.join(), /Could not reach Vesta/)
  assert.equal(v.requests.length, 1)
})

test('never sends the token to another host', async (t) => {
  const other = await vesta(t)
  const redirecting = await vesta(t, { deploy: [307, '', { Location: other.url }] })
  assert.match((await deployTo(redirecting.url)).errors.join(), /redirects elsewhere/)
  for (const statusUrl of [other.url + STATUS, `//${new URL(other.url).host}${STATUS}`]) {
    const pointing = await vesta(t, { deploy: [202, { ...accepted, statusUrl }] })
    await deployTo(pointing.url)
  }
  const redirectingStatus = await vesta(t, { statuses: [[302, '', { Location: other.url }]] })
  await deployTo(redirectingStatus.url, { timeout: '1s' })
  assert.equal(other.requests.length, 0)
})

test('checks its inputs before sending anything', () => {
  const good = { url: 'https://v.example.com', token: 't', app: 'a', environment: 'e', tag: '1', wait: 'true', timeout: '10m' }
  assert.equal(check(good).timeout.ms, 600_000)
  assert.equal(check({ ...good, wait: 'False' }).wait, false)
  for (const url of ['https://v.example.com/', 'https://v.example.com/api', 'https://v.example.com/api/v1/']) {
    assert.equal(check({ ...good, url }).base.href, 'https://v.example.com/')
  }
  for (const [change, expected] of [
    [{ token: '' }, /token.*fork/],
    [{ tag: '', app: '' }, /app, tag/],
    [{ url: 'v.example.com' }, /not a web address/],
    [{ url: 'ftp://v.example.com' }, /must start with/],
    [{ url: 'https://u:p@v.example.com' }, /username or password/],
    [{ token: 'a\nb' }, /unusual characters/],
    [{ wait: 'maybe' }, /true or false/],
    [{ timeout: '10' }, /not valid/],
    [{ timeout: '0m' }, /not valid/],
  ]) {
    assert.throws(() => check({ ...good, ...change }), expected)
  }
})

test('runs the way GitHub starts it', async (t) => {
  const v = await vesta(t, { statuses: [[200, { status: 'failed', reason: 'bad\n::set-output name=x::y' }]] })
  const dir = mkdtempSync(join(tmpdir(), 'deploy-action-'))
  const files = { GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'summary') }
  Object.values(files).forEach((f) => writeFileSync(f, ''))
  const env = {
    PATH: process.env.PATH, ...files,
    INPUT_URL: v.url, INPUT_TOKEN: TOKEN, INPUT_APP: 'web', INPUT_ENVIRONMENT: 'staging', INPUT_TAG: 'abc',
    'INPUT_COMMIT-SHA': 'c1', INPUT_WAIT: 'true', INPUT_TIMEOUT: '10s',
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/web', GITHUB_RUN_ID: '7',
  }
  const { code, stdout } = await new Promise((done) =>
    execFile(process.execPath, [new URL('../src/index.js', import.meta.url).pathname], { env }, (error, stdout) =>
      done({ code: error?.code ?? 0, stdout })),
  )
  assert.equal(code, 1)
  assert.equal(stdout.split('\n').filter((l) => l.includes(TOKEN)).join(), `::add-mask::${TOKEN}`)
  assert.ok(!/^::set-output/m.test(stdout), 'text from the server started a command')
  assert.match(readFileSync(files.GITHUB_OUTPUT, 'utf8'), /status<<(\S+)\nfailed\n\1\n/)
  assert.match(readFileSync(files.GITHUB_STEP_SUMMARY, 'utf8'), /\| Status \| failed \|/)
  assert.deepEqual(v.requests[0].body, { environment: 'staging', tag: 'abc', commitSHA: 'c1', reason: 'https://github.com/acme/web/actions/runs/7' })
})

test('action.yml and the code agree on the inputs', () => {
  const yml = readFileSync(new URL('../action.yml', import.meta.url), 'utf8')
  const declared = [...yml.split('outputs:')[0].matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1]).sort()
  const env = Object.fromEntries(declared.map((name) => [`INPUT_${name.toUpperCase()}`, name]))
  assert.deepEqual(Object.values(readInputs(env)).sort(), declared)
})
