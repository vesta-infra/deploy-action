// The few things needed from GitHub's runner. They are plain text and files, so there is no
// package to depend on.
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export function readInputs(env) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
  const runURL =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : ''
  return {
    url: input('url'),
    token: input('token'),
    app: input('app'),
    environment: input('environment'),
    tag: input('tag'),
    reason: input('reason') || runURL,
    commitSHA: input('commit-sha'),
    wait: input('wait') || 'true',
    timeout: input('timeout') || '10m',
  }
}

// A line break would end the command early, and let the rest be read as another one.
const escape = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

export const mask = (secret) => console.log(`::add-mask::${escape(secret)}`)
export const warn = (text) => console.log(`::warning title=Deploy to Vesta::${escape(text)}`)
// Text from the server is indented so that it can never start a command of its own.
export const log = (text) => console.log(`  ${String(text).replace(/[\r\n]+/g, ' ')}`)
export const fail = (text) => {
  console.log(`::error title=Deploy to Vesta::${escape(text)}`)
  process.exitCode = 1
}

export function setOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return
  const end = randomUUID()
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${end}\n${value}\n${end}\n`)
}

export function summary(rows) {
  if (!process.env.GITHUB_STEP_SUMMARY) return
  const cell = (text) =>
    String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')
  const lines = rows.filter(([, value]) => value).map(([name, value]) => `| ${name} | ${cell(value)} |`)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Deploy to Vesta\n\n| | |\n|---|---|\n${lines.join('\n')}\n\n`)
}
