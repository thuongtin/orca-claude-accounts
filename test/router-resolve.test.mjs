import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import {
  extractBotIdFromArgs,
  extractBotIdFromCwd,
  resolveMergedSettingsPath,
  shouldBypassInvocation
} from '../lib/router-resolve.mjs'

const WRAPPER = new URL('../bin/claude-router-wrapper.zsh', import.meta.url).pathname
const RESOLVER = new URL('../lib/router-resolve.mjs', import.meta.url).pathname

let tempRoot = null

afterEach(async () => {
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true })
    tempRoot = null
  }
})

async function createFixture() {
  tempRoot = await mkdtemp(join(tmpdir(), 'claude-router-test-'))
  const cfgDir = join(tempRoot, '.config', 'orca-claude-accounts')
  const tokensDir = join(cfgDir, 'bot-tokens')
  const botDir = join(tempRoot, '.orca', 'bots', 'docs-bot-test')
  const devDir = join(tempRoot, '.orca', 'bots', 'dev-bot-test')
  await mkdir(tokensDir, { recursive: true, mode: 0o700 })
  await mkdir(botDir, { recursive: true })
  await mkdir(devDir, { recursive: true })

  await writeFile(join(botDir, 'bot.json'), JSON.stringify({ id: 'bot-docs-1', name: 'Docs Test', agent: 'claude' }))
  await writeFile(join(devDir, 'bot.json'), JSON.stringify({ id: 'bot-dev-1', name: 'Dev Test', agent: 'claude' }))
  await writeFile(
    join(cfgDir, 'bot-bindings.json'),
    JSON.stringify({
      version: 1,
      bindings: {
        'bot-docs-1': { accountId: 'acct-work', botName: 'Docs Test', folder: 'docs-bot-test', updatedAt: '2026-12-22T00:00:00.000Z' }
      }
    }),
    { mode: 0o600 }
  )
  await writeFile(
    join(tokensDir, 'acct-work.json'),
    JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-TEST-SECRET-ROUTER-999' } }),
    { mode: 0o600 }
  )
  return { root: tempRoot, cfgDir, botDir, devDir }
}

test('shouldBypassInvocation skips utility subcommands and flags', () => {
  for (const arg of ['--version', '-v', '--help', '-h', 'update', 'setup-token', 'login', 'mcp']) {
    assert.equal(shouldBypassInvocation([arg]), true, arg)
  }
  assert.equal(shouldBypassInvocation(['--output-format', 'stream-json']), false)
})

test('extractBotIdFromArgs handles both = and two-arg forms and stops at --', () => {
  assert.equal(
    extractBotIdFromArgs(['--add-dir=/Users/x/Library/Application Support/orca/bot-linked-skills/uuid-123']),
    'uuid-123'
  )
  assert.equal(
    extractBotIdFromArgs(['--add-dir', '/Users/x/bot-linked-skills/uuid-456/']),
    'uuid-456'
  )
  assert.equal(
    extractBotIdFromArgs(['--', '--add-dir=/Users/x/bot-linked-skills/ignored']),
    null
  )
})

test('extractBotIdFromCwd matches ~/.orca/bots/<folder> via bot.json', async () => {
  const { root, botDir } = await createFixture()
  assert.equal(extractBotIdFromCwd(botDir, root, {}), 'bot-docs-1')
  assert.equal(extractBotIdFromCwd(join(botDir, 'subdir'), root, {}), 'bot-docs-1')
  assert.equal(extractBotIdFromCwd('/tmp/unrelated', root, {}), null)
})

test('resolveMergedSettingsPath merges inline JSON and file-based --settings', async () => {
  const { root, cfgDir, botDir, devDir } = await createFixture()

  // Unbound bot passes through
  assert.equal(resolveMergedSettingsPath({ cwd: devDir, args: ['--model', 'claude-sonnet-5-5'], homeDir: root, configDir: cfgDir }), null)

  // Inline JSON merge preserves Orca flags and injects token
  const mergedInline = resolveMergedSettingsPath({
    cwd: botDir,
    args: ['--settings', '{"fastMode":false,"precomputeCompactionEnabled":false}', '--model', 'claude-opus-5-5'],
    homeDir: root,
    configDir: cfgDir
  })
  assert.ok(mergedInline)
  assert.equal((await stat(mergedInline)).mode & 0o777, 0o600)
  const parsedInline = JSON.parse(await readFile(mergedInline, 'utf8'))
  assert.deepEqual(parsedInline, {
    fastMode: false,
    precomputeCompactionEnabled: false,
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-TEST-SECRET-ROUTER-999' }
  })

  // File-based --settings merge
  const callerFile = join(root, 'caller-settings.json')
  await writeFile(callerFile, JSON.stringify({ fastMode: true, env: { FOO: 'bar' } }))
  const mergedFile = resolveMergedSettingsPath({
    cwd: '/tmp',
    args: [`--add-dir=/x/bot-linked-skills/bot-docs-1`, `--settings=${callerFile}`],
    homeDir: root,
    configDir: cfgDir
  })
  const parsedFile = JSON.parse(await readFile(mergedFile, 'utf8'))
  assert.deepEqual(parsedFile, {
    fastMode: true,
    env: { FOO: 'bar', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-TEST-SECRET-ROUTER-999' }
  })

  // router.log never contains tokens
  const logText = await readFile(join(cfgDir, 'router.log'), 'utf8')
  assert.ok(!logText.includes('sk-ant-'))
  assert.match(logText, /pinned bot=bot-docs-1 account=acct-work merged=true/)
})

test('zsh wrapper preserves spaces, -- sentinel, exit code, and inherited FD 7 without leaking token in argv', async () => {
  const { root, cfgDir, botDir, devDir } = await createFixture()
  const fakeBin = join(root, 'fake-claude.mjs')
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
let fd7 = ''
try { fd7 = readFileSync(7, 'utf8') } catch (e) { fd7 = 'ERR:' + e.code }
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), fd7 }))
`,
    { mode: 0o755 }
  )
  await chmod(fakeBin, 0o755)

  const env = {
    ...process.env,
    CLAUDE_ACCOUNTS_ROOT: root,
    ORCA_CLAUDE_REAL_BIN: fakeBin,
    ORCA_CLAUDE_ROUTER_RESOLVER: RESOLVER
  }

  // Test pinned bot invocation with spaces in --add-dir, inline --settings, literal --settings after --, and FD 7 payload
  const pyCheck = spawnSync(
    'python3',
    [
      '-c',
      `
import json, os, subprocess, sys
r, w = os.pipe()
os.write(w, b"FD7_SENTINEL_PAYLOAD")
os.close(w)
def put_fd7():
    if r != 7:
        os.dup2(r, 7)
        os.close(r)
    os.set_inheritable(7, True)
cmd = [
    sys.argv[1],
    "--add-dir=/Users/x/Application Support/orca/bot-linked-skills/bot-docs-1",
    "--settings", '{"fastMode":false,"precomputeCompactionEnabled":false}',
    "--",
    "--settings",
    "literal-after-dd"
]
out = subprocess.check_output(cmd, env=os.environ, cwd=sys.argv[2], preexec_fn=put_fd7, close_fds=False, text=True)
os.close(r)
print(out)
`,
      WRAPPER,
      botDir
    ],
    { env, encoding: 'utf8' }
  )
  assert.equal(pyCheck.status, 0, pyCheck.stderr)
  const payload = JSON.parse(pyCheck.stdout)
  assert.equal(payload.fd7, 'FD7_SENTINEL_PAYLOAD')
  assert.equal(payload.argv[0], '--add-dir=/Users/x/Application Support/orca/bot-linked-skills/bot-docs-1')
  assert.equal(payload.argv[1], '--settings')
  assert.ok(payload.argv[2].includes(join(cfgDir, 'runtime-settings')))
  assert.deepEqual(payload.argv.slice(3), ['--', '--settings', 'literal-after-dd'])
  assert.ok(!payload.argv.join(' ').includes('sk-ant-'))

  const mergedContent = JSON.parse(await readFile(payload.argv[2], 'utf8'))
  assert.equal(mergedContent.fastMode, false)
  assert.equal(mergedContent.precomputeCompactionEnabled, false)
  assert.equal(mergedContent.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-TEST-SECRET-ROUTER-999')

  // Unbound bot passes exact args unchanged
  const unbound = spawnSync(WRAPPER, ['--settings', '{"fastMode":false}', '--model', 'sonnet'], {
    cwd: devDir,
    env,
    encoding: 'utf8'
  })
  assert.equal(unbound.status, 0, unbound.stderr)
  const unboundPayload = JSON.parse(unbound.stdout)
  assert.deepEqual(unboundPayload.argv, ['--settings', '{"fastMode":false}', '--model', 'sonnet'])
})
