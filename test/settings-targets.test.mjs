import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { publicMessage } from '../lib/accounts-api.mjs'
import * as store from '../lib/store.mjs'

const KEY = store.TOKEN_ENV_KEY
const FIRST = 'sk-ant-oat01-first'
const SECOND = 'sk-ant-oat01-second'
let root

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'claude-settings-targets-test-'))
  process.env.CLAUDE_ACCOUNTS_ROOT = root
  process.env.CLAUDE_ACCOUNTS_SECRET_BACKEND = 'file'
  process.env.CLAUDE_ACCOUNTS_SKIP_CHECK = '1'
})

afterEach(async () => {
  delete process.env.CLAUDE_ACCOUNTS_ROOT
  delete process.env.CLAUDE_ACCOUNTS_SECRET_BACKEND
  delete process.env.CLAUDE_ACCOUNTS_SKIP_CHECK
  await rm(root, { recursive: true, force: true })
})

const profileFile = (name) => join(store.orcaProfilesDir(), name, 'home', 'settings.json')
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))
const modeOf = async (path) => (await stat(path)).mode & 0o777

async function put(path, value, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
  await chmod(path, mode)
}

test('profile folders are inside the test root', () => {
  assert.ok(store.orcaProfilesDir().startsWith(root))
})

test('Use and Default login change only the token in ~/.claude and every profile', async () => {
  const other = { env: { OTHER: '1' }, model: 'x' }
  await put(store.claudeSettingsPath(), other)
  await put(profileFile('a'), { env: { [KEY]: 'sk-ant-oat01-stale' }, hooks: {} })
  await put(profileFile('b'), { theme: 'dark' })
  await mkdir(dirname(profileFile('no-settings')), { recursive: true })
  await store.addAccount('one', FIRST)

  await store.useAccount('one')
  assert.deepEqual(await readJson(store.claudeSettingsPath()), { env: { OTHER: '1', [KEY]: FIRST }, model: 'x' })
  assert.deepEqual(await readJson(profileFile('a')), { env: { [KEY]: FIRST }, hooks: {} })
  assert.deepEqual(await readJson(profileFile('b')), { theme: 'dark', env: { [KEY]: FIRST } })
  assert.equal(existsSync(profileFile('no-settings')), false)

  await store.useNone()
  assert.deepEqual(await readJson(store.claudeSettingsPath()), other)
  assert.deepEqual(await readJson(profileFile('a')), { hooks: {} })
  assert.deepEqual(await readJson(profileFile('b')), { theme: 'dark' })
})

test('updating the token of the account in use reaches the profiles', async () => {
  await put(profileFile('a'), {})
  await store.addAccount('one', FIRST)
  await store.useAccount('one')
  await store.updateToken('one', SECOND)
  assert.equal((await readJson(profileFile('a'))).env[KEY], SECOND)
})

test('file permissions are kept, and a token is not left readable by others', { skip: process.platform === 'win32' }, async () => {
  await put(profileFile('a'), {}, 0o600)
  await put(profileFile('b'), {}, 0o644)
  await put(profileFile('c'), { env: { [KEY]: FIRST } }, 0o644)
  await store.useNone()
  assert.equal(await modeOf(profileFile('c')), 0o644)
  await store.addAccount('one', FIRST)
  await store.useAccount('one')
  assert.equal(await modeOf(profileFile('a')), 0o600)
  assert.equal(await modeOf(profileFile('b')), 0o600)

  // Applying the same account again repairs a file that was opened up.
  await chmod(profileFile('a'), 0o644)
  await chmod(store.claudeSettingsPath(), 0o644)
  await store.useAccount('one')
  assert.equal(await modeOf(profileFile('a')), 0o600)
  assert.equal(await modeOf(store.claudeSettingsPath()), 0o600)
})

test('a profile linked to ~/.claude/settings.json stays a link', { skip: process.platform === 'win32' }, async () => {
  await put(store.claudeSettingsPath(), {})
  await mkdir(dirname(profileFile('a')), { recursive: true })
  await symlink(store.claudeSettingsPath(), profileFile('a'))
  await store.addAccount('one', FIRST)
  await store.useAccount('one')
  assert.equal((await readJson(profileFile('a'))).env[KEY], FIRST)
  assert.equal((await store.status()).orcaProfiles, 0)
})

test('a broken profile file stops the switch before any file changes', async () => {
  await put(store.claudeSettingsPath(), { model: 'x' })
  await put(profileFile('a'), {})
  await put(profileFile('b'), '{oops')
  await store.addAccount('one', FIRST)
  const failure = await store.useAccount('one').then(() => null, (error) => error)
  assert.match(failure.message, /is not valid JSON/)
  assert.equal(publicMessage(failure), "An Orca profile's settings.json is not valid JSON; fix it before switching accounts")
  assert.deepEqual(await readJson(store.claudeSettingsPath()), { model: 'x' })
  assert.deepEqual(await readJson(profileFile('a')), {})
  assert.equal((await store.loadMetadata()).active, null)
  const snapshot = await store.status()
  assert.deepEqual([snapshot.drift, snapshot.orcaDrift, snapshot.orcaProfiles], [true, 1, 2])
})

test('status reports Orca profiles that are on another account', async () => {
  await put(profileFile('a'), {})
  await store.addAccount('one', FIRST)
  await store.useAccount('one')
  assert.equal((await store.status()).drift, false)

  await put(profileFile('b'), { env: { [KEY]: SECOND } })
  const snapshot = await store.status()
  assert.deepEqual(
    [snapshot.drift, snapshot.personalDrift, snapshot.orcaDrift, snapshot.orcaProfiles],
    [true, false, 1, 2]
  )
  assert.deepEqual(await store.readSettingsTokens(), { personal: FIRST, profiles: [FIRST, SECOND] })
})
