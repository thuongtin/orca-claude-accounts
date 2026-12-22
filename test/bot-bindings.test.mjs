import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import {
  botTokensDir,
  discoverClaudeBots,
  listBotsWithBindings,
  runtimeSettingsDir,
  setBotBinding,
  syncBotOverlays,
  unbindAccountFromAllBots
} from '../lib/bot-bindings.mjs'
import { toPanelSnapshot } from '../lib/snapshot.mjs'

let tempRoot = null

afterEach(async () => {
  delete process.env.CLAUDE_ACCOUNTS_ROOT
  delete process.env.CLAUDE_ACCOUNTS_SECRET_BACKEND
  delete process.env.CLAUDE_ACCOUNTS_SKIP_CHECK
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true })
    tempRoot = null
  }
})

async function setupEnv() {
  tempRoot = await mkdtemp(join(tmpdir(), 'claude-bot-bindings-test-'))
  process.env.CLAUDE_ACCOUNTS_ROOT = tempRoot
  process.env.CLAUDE_ACCOUNTS_SECRET_BACKEND = 'file'
  process.env.CLAUDE_ACCOUNTS_SKIP_CHECK = '1'
  return tempRoot
}

async function writeBot(root, folder, data) {
  const dir = join(root, '.orca', 'bots', folder)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'bot.json'), JSON.stringify(data, null, 2))
}

function makeFakeStoreApi(accounts, tokenMap) {
  return {
    loadMetadata: async () => ({ active: accounts[0]?.id ?? null, accounts }),
    findAccount: (meta, ref) => {
      const found = meta.accounts.find((a) => a.id === ref || a.label.toLowerCase() === String(ref).toLowerCase())
      if (!found) throw new Error(`unknown account "${ref}"`)
      return found
    },
    getAccountToken: async (id) => {
      if (!tokenMap.has(id)) throw new Error(`no stored token for "${id}"`)
      return tokenMap.get(id)
    }
  }
}

test('discoverClaudeBots finds only claude bots and sorts by name', async () => {
  const root = await setupEnv()
  await writeBot(root, 'bot-b', { id: 'id-b', name: 'Support', agent: 'claude' })
  await writeBot(root, 'bot-a', { id: 'id-a', name: 'Rédaction', agent: 'claude' })
  await writeBot(root, 'bot-c', { id: 'id-c', name: 'Codex Bot', agent: 'codex' })
  await mkdir(join(root, '.orca', 'bots', 'no-json'), { recursive: true })

  const bots = await discoverClaudeBots()
  assert.deepEqual(
    bots.map((b) => ({ id: b.id, name: b.name, folder: b.folder })),
    [
      { id: 'id-a', name: 'Rédaction', folder: 'bot-a' },
      { id: 'id-b', name: 'Support', folder: 'bot-b' }
    ]
  )
})

test('setBotBinding writes mode-0600 overlays only for pinned accounts and clears cached runtime settings', async () => {
  const root = await setupEnv()
  await writeBot(root, 'docs', { id: 'bot-docs', name: 'Docs', agent: 'claude' })
  await writeBot(root, 'dev', { id: 'bot-dev', name: 'Dev', agent: 'claude' })

  const accounts = [
    { id: 'acct-1', label: 'Alice' },
    { id: 'acct-2', label: 'Bob' }
  ]
  const tokens = new Map([
    ['acct-1', 'sk-ant-oat01-TOKEN-ONE-123456'],
    ['acct-2', 'sk-ant-oat01-TOKEN-TWO-789012']
  ])
  const api = makeFakeStoreApi(accounts, tokens)

  await setBotBinding('bot-docs', 'Bob', api)

  const tokenFiles = await readdir(botTokensDir())
  assert.deepEqual(tokenFiles, ['acct-2.json'])
  const tokenDirMode = (await stat(botTokensDir())).mode & 0o777
  const tokenFileMode = (await stat(join(botTokensDir(), 'acct-2.json'))).mode & 0o777
  assert.equal(tokenDirMode, 0o700)
  assert.equal(tokenFileMode, 0o600)

  const overlay = JSON.parse(await readFile(join(botTokensDir(), 'acct-2.json'), 'utf8'))
  assert.deepEqual(overlay, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-TOKEN-TWO-789012' } })

  // Simulate cached runtime settings file; update token sync must clear it and refresh overlay.
  await writeFile(join(runtimeSettingsDir(), 'bot-docs-deadbeef.json'), '{}', { mode: 0o600 })
  tokens.set('acct-2', 'sk-ant-oat01-TOKEN-TWO-ROTATED')
  await syncBotOverlays(api)
  const updatedOverlay = JSON.parse(await readFile(join(botTokensDir(), 'acct-2.json'), 'utf8'))
  assert.equal(updatedOverlay.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-TOKEN-TWO-ROTATED')
  assert.deepEqual(await readdir(runtimeSettingsDir()), [])

  // Unbinding removes unused overlay file completely.
  await setBotBinding('bot-docs', null, api)
  assert.deepEqual(await readdir(botTokensDir()), [])
})

test('unbindAccountFromAllBots cascades unbind and cleans overlay files', async () => {
  const root = await setupEnv()
  await writeBot(root, 'docs', { id: 'bot-docs', name: 'Docs', agent: 'claude' })
  const accounts = [{ id: 'acct-work', label: 'Bob' }]
  const tokens = new Map([['acct-work', 'sk-ant-oat01-SECRET-WORK-0001']])
  const api = makeFakeStoreApi(accounts, tokens)

  await setBotBinding('bot-docs', 'acct-work', api)
  assert.ok(existsSync(join(botTokensDir(), 'acct-work.json')))

  const changed = await unbindAccountFromAllBots('acct-work', api)
  assert.equal(changed, true)
  assert.equal(existsSync(join(botTokensDir(), 'acct-work.json')), false)

  const listed = await listBotsWithBindings({ accounts })
  assert.equal(listed[0].accountId, null)
})

test('snapshot exposes only non-sensitive bot binding fields', () => {
  const snapshot = toPanelSnapshot(
    {
      drift: false,
      router: { installed: true, resolverPresent: true, pathReady: true },
      pinnedCounts: { 'acct-2': 1 },
      bots: [
        {
          id: 'bot-docs',
          name: 'Docs',
          folder: '/secret/home/.orca/bots/docs',
          accountId: 'acct-2',
          accountLabel: 'Bob'
        }
      ],
      accounts: [
        {
          id: 'acct-2',
          slot: 1,
          label: 'Bob',
          active: false,
          tokenUpdatedAt: '2026-12-21T00:00:00.000Z',
          daysLeft: 365,
          email: 'hidden@example.com',
          orgId: 'org-hidden',
          secretBackend: 'file'
        }
      ]
    },
    10
  )
  const serialized = JSON.stringify(snapshot)
  for (const leak of ['/secret/home', 'hidden@example.com', 'org-hidden', 'sk-ant', 'secretBackend']) {
    assert.ok(!serialized.includes(leak), `snapshot leaked ${leak}`)
  }
  assert.deepEqual(snapshot.bots, [{ id: 'bot-docs', name: 'Docs', accountId: 'acct-2', accountLabel: 'Bob' }])
  assert.deepEqual(snapshot.router, { installed: true, ready: true })
  assert.equal(snapshot.accounts[0].pinnedCount, 1)
})
