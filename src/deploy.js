import { setTimeout as sleep } from 'node:timers/promises'

const REQUEST_TIMEOUT = 30_000
const POLL_EVERY = 5_000

/** An error whose message is written for the person reading the job log. */
class DeployError extends Error {}

export async function run(inputs, actions, { pollEvery = POLL_EVERY } = {}) {
  if (inputs.token) actions.mask(inputs.token)
  let status = 'failed'
  let deploy = {}
  let reason = ''
  try {
    const options = check(inputs)
    if (options.base.protocol === 'http:') {
      actions.warn('The Vesta address uses http, so the token is sent unencrypted. Use https if you can.')
    }
    deploy = await startDeploy(options)
    actions.log(`Vesta accepted the deploy of ${deploy.image || options.tag} to ${options.app} in ${options.environment}.`)
    actions.setOutput('deployment-id', deploy.id)
    actions.setOutput('image', deploy.image ?? '')

    if (options.wait) {
      ;({ status, reason } = await follow(options, deploy, actions, pollEvery))
    } else {
      status = 'accepted'
    }
    report(status, reason, options, actions)
  } catch (error) {
    if (!(error instanceof DeployError)) throw error
    reason = error.message
    actions.fail(reason)
  }
  actions.setOutput('status', status)
  actions.summary([
    ['App', inputs.app],
    ['Environment', inputs.environment],
    ['Image', deploy.image || inputs.tag],
    ['Status', status],
    ['Details', reason],
  ])
}

function report(status, reason, { app, environment, tag, timeout }, actions) {
  const where = `${app} in ${environment}`
  switch (status) {
    case 'running':
      return actions.log(`${tag} is running: ${where}.`)
    case 'accepted':
      return
    case 'stopped':
      return actions.warn(`Vesta saved ${tag} for ${where}, but nothing is running: ${reason || 'the app is stopped'}.`)
    case 'superseded':
      return actions.fail(`Another deploy replaced this one before it finished: ${reason || where}.`)
    case 'timeout':
      return actions.fail(`${tag} was not running after ${timeout.text}: ${where}. Vesta keeps trying; open the app there to see why.`)
    default:
      return actions.fail(`${tag} did not start: ${where}. ${reason || 'Open the app in Vesta to see why.'}`)
  }
}

export function check(inputs) {
  const missing = ['url', 'token', 'app', 'environment', 'tag'].filter((name) => !inputs[name])
  if (missing.length) {
    const hint = missing.includes('token')
      ? ' An empty token usually means the secret is not set, or this run cannot read it, as with a pull request from a fork.'
      : ''
    throw new DeployError(`Missing input: ${missing.join(', ')}.${hint}`)
  }
  let base
  try {
    base = new URL(inputs.url)
  } catch {
    throw new DeployError('The url input is not a web address. Use one like https://vesta.example.com')
  }
  if (!['http:', 'https:'].includes(base.protocol)) {
    throw new DeployError('The url input must start with https:// or http://')
  }
  if (base.username || base.password) {
    throw new DeployError('The url input must not contain a username or password. Use the token input.')
  }
  if (/[^\x21-\x7e]/.test(inputs.token)) {
    throw new DeployError('The token contains spaces or unusual characters. Copy it from Vesta again.')
  }
  // The dashboard's address and the API's are both accepted.
  base = new URL(base.origin + base.pathname.replace(/\/+$/, '').replace(/\/api(\/v1)?$/, ''))

  const wait = { true: true, false: false }[inputs.wait.toLowerCase()]
  if (wait === undefined) throw new DeployError('The wait input must be true or false.')
  return { ...inputs, base, wait, timeout: { text: inputs.timeout, ms: duration(inputs.timeout) } }
}

function duration(text) {
  const [, amount, unit] = /^(\d+)(s|m|h)$/.exec(text) ?? []
  const ms = Number(amount) * { s: 1e3, m: 6e4, h: 36e5 }[unit]
  if (!ms) throw new DeployError(`The timeout "${text}" is not valid. Use a value such as 90s, 10m or 1h.`)
  return ms
}

const endpoint = (base, path) => new URL(base.pathname.replace(/\/$/, '') + path, base.origin)

async function startDeploy(options) {
  const { base, app, environment, tag, reason, commitSHA } = options
  const url = endpoint(base, `/api/v1/apps/${encodeURIComponent(app)}/deploy`)
  let reply
  try {
    reply = await request(options, url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment, tag, reason, commitSHA }),
    })
  } catch (error) {
    // Not sent again: Vesta may have received it.
    throw new DeployError(`Could not reach Vesta at ${base.origin}: ${why(error)}. The runner must be able to open this address.`)
  }
  if (reply.status >= 300 && reply.status < 400) {
    throw new DeployError(`${base.origin} redirects elsewhere (${reply.status}). The token is not sent on. Put the final address in the url input.`)
  }
  if (reply.status !== 202) throw new DeployError(refusal(reply, options))
  if (!reply.json?.id) throw new DeployError(`${base.origin} did not answer like Vesta does. Check the url input.`)
  return reply.json
}

function refusal({ status, json }, { app, environment }) {
  const said = typeof json?.message === 'string' ? ` Vesta said: ${json.message}` : ''
  switch (status) {
    case 400:
      return `Vesta refused the deploy.${said}`
    case 401:
      return `The token was not accepted. It may have expired or been deleted.${said}`
    case 403:
      return `This token may not deploy ${app} to ${environment}. It needs the deploy scope, and its owner a role that can deploy there.${said}`
    case 404:
      return json ? `Vesta has no app called ${app}.${said}` : 'No Vesta API was found at this address. Check the url input.'
    default:
      return `The deploy request failed with status ${status}.${said}`
  }
}

async function follow(options, deploy, actions, pollEvery) {
  const { base, timeout } = options
  let url
  try {
    // Vesta answers with a path from the root of its own address.
    url = new URL(deploy.statusUrl, base.origin)
    if (deploy.statusUrl.startsWith('/')) url = endpoint(base, deploy.statusUrl)
  } catch {
    url = null
  }
  // Older versions give an address that carries no environment and leads nowhere.
  if (!url?.searchParams.has('environment')) return cannotWait(actions)
  if (url.origin !== base.origin) {
    throw new DeployError('Vesta gave a status address on another host. The token is not sent there.')
  }

  actions.log(`Waiting up to ${timeout.text} for it to run.`)
  const deadline = Date.now() + timeout.ms
  let seen = ''
  while (Date.now() < deadline) {
    let trouble = ''
    try {
      const { status, json } = await request(options, url, {}, deadline - Date.now())
      if (status === 200 && typeof json?.status === 'string') {
        if (json.status !== 'deploying') return { status: json.status, reason: json.reason ?? '' }
        trouble = json.reason ?? ''
      } else if (status === 404 && !json) {
        return cannotWait(actions)
      } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new DeployError(`The deploy was accepted, but its status could not be read (${status}). ${json?.message ?? ''}`.trim())
      } else {
        trouble = `Could not read the status (${status}). Trying again.`
      }
    } catch (error) {
      if (error instanceof DeployError) throw error
      trouble = `Could not read the status: ${why(error)}. Trying again.`
    }
    if (trouble && trouble !== seen) actions.log(trouble)
    seen = trouble
    await sleep(Math.max(0, Math.min(pollEvery, deadline - Date.now())))
  }
  return { status: 'timeout', reason: `not running after ${timeout.text}` }
}

function cannotWait(actions) {
  const reason = 'This version of Vesta cannot report on a deploy. Upgrade Vesta to have the job wait for the new version to run.'
  actions.warn(`The deploy was accepted. ${reason}`)
  return { status: 'accepted', reason }
}

async function request({ token }, url, init, limit = REQUEST_TIMEOUT) {
  const reply = await fetch(url, {
    ...init,
    headers: { ...init.headers, Accept: 'application/json', Authorization: `Bearer ${token}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(Math.max(1, Math.min(limit, REQUEST_TIMEOUT))),
  })
  const text = await reply.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    // A proxy's error page, or something that is not Vesta.
  }
  return { status: reply.status, json }
}

function why(error) {
  if (error.name === 'TimeoutError') return 'no answer in time'
  return error.cause?.code ?? error.cause?.message ?? error.message
}
