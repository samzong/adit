import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

function fixture(t, version) {
  const root = mkdtempSync(join(tmpdir(), 'adit-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  for (const script of ['check-release-tag.mjs', 'prepare-release-notes.mjs', 'publish-release.mjs']) {
    copyFileSync(new URL(script, import.meta.url), join(root, 'scripts', script))
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }))
  return {
    root,
    run(script, tag, extraEnv = {}) {
      const env = { ...process.env, ...extraEnv }
      delete env.GITHUB_REF_NAME
      if (tag !== undefined) {
        env.GITHUB_REF_NAME = tag
        env.TAG = tag
      }
      return spawnSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, env, encoding: 'utf8' })
    }
  }
}

test('the release gate accepts stable and supported prerelease tags', (t) => {
  for (const version of ['0.2.1', '0.2.1-alpha.1', '0.2.1-beta.2', '0.2.1-rc.10']) {
    const f = fixture(t, version)
    assert.equal(f.run('check-release-tag.mjs', `v${version}`).status, 0)
  }
})

test('the release gate rejects invalid tags even when the manifest matches', (t) => {
  for (const version of ['0.2.1-foo.1', '0.2.1-rc.01', '01.2.0', '0.2.1-fix.1', '0.2.1+build.1']) {
    const f = fixture(t, version)
    assert.equal(f.run('check-release-tag.mjs', `v${version}`).status, 1)
  }
})

test('the release gate rejects a missing tag and a manifest mismatch', (t) => {
  const f = fixture(t, '0.2.1')
  assert.equal(f.run('check-release-tag.mjs').status, 1)
  assert.equal(f.run('check-release-tag.mjs', 'v0.2.2').status, 1)
})

test('release notes contain only the selected changes and the unsigned launch instructions', (t) => {
  const f = fixture(t, '0.2.1-rc.1')
  writeFileSync(
    join(f.root, 'CHANGELOG.md'),
    '## [0.2.1-rc.1] (2026-11-25)\n\n### Fixes\n\n* Keep selected outputs.\n\n## [0.2.0] (2026-06-24)\n\n* Old change.\n'
  )
  const result = f.run('prepare-release-notes.mjs')
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Keep selected outputs\./)
  assert.match(result.stdout, /Gatekeeper.*Finder.*Open/)
  assert.doesNotMatch(result.stdout, /Old change/)
})

test('release notes reject missing, empty, and heading-only version sections', (t) => {
  const f = fixture(t, '0.2.1')
  for (const changelog of [
    '## [0.2.0] (2026-06-24)\n\n* Old change.\n',
    '## [0.2.1] (2026-11-25)\n',
    '## [0.2.1] (2026-11-25)\n\n### Fixes\n'
  ]) {
    writeFileSync(join(f.root, 'CHANGELOG.md'), changelog)
    assert.equal(f.run('prepare-release-notes.mjs').status, 1)
  }
})

test('publication preserves release arguments and keeps candidates out of the stable channel', (t) => {
  const f = fixture(t, '0.2.1')
  const bin = join(f.root, 'bin')
  const capture = join(f.root, 'gh-args.json')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync(process.env.GH_CAPTURE, JSON.stringify({ args: process.argv.slice(2), repo: process.env.GH_REPO }))
process.exit(Number(process.env.GH_EXIT_CODE || 0))
`
  )
  chmodSync(join(bin, 'gh'), 0o755)
  mkdirSync(join(f.root, 'release-artifacts'))
  for (const name of ['Adit arm64.dmg', 'Adit-x64.dmg', 'ignored.zip', '.hidden.dmg']) {
    writeFileSync(join(f.root, 'release-artifacts', name), '')
  }
  writeFileSync(join(f.root, 'release-notes.md'), 'Selected release notes.')
  const env = { PATH: `${bin}:${process.env.PATH}`, GH_CAPTURE: capture, GH_REPO: 'samzong/adit' }
  for (const version of ['0.2.1-alpha.1', '0.2.1-beta.2', '0.2.1-rc.10', '0.2.1']) {
    const tag = `v${version}`
    const result = f.run('publish-release.mjs', tag, env)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), {
      args: [
        'release',
        'create',
        tag,
        'release-artifacts/Adit arm64.dmg',
        'release-artifacts/Adit-x64.dmg',
        '--verify-tag',
        '--title',
        `Adit ${tag}`,
        '--notes-file',
        'release-notes.md',
        ...(version.includes('-') ? ['--prerelease', '--latest=false'] : [])
      ],
      repo: 'samzong/adit'
    })
  }
  assert.equal(f.run('publish-release.mjs', 'v0.2.1', { ...env, GH_EXIT_CODE: '7' }).status, 7)
})

test('git-cliff changelog lifecycle supports candidate progression and unchanged stable promotion', (t) => {
  const f = fixture(t, '0.2.0')
  copyFileSync(new URL('../cliff.toml', import.meta.url), join(f.root, 'cliff.toml'))
  function run(command, args) {
    const result = spawnSync(command, args, {
      cwd: f.root,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8'
    })
    assert.equal(result.status, 0, `${command} ${args.join(' ')}: ${result.error || result.stderr}`)
    return result
  }
  function git(...args) {
    return run('git', args)
  }
  t.diagnostic(run('git-cliff', ['--version']).stdout.trim())
  git('init', '--initial-branch=main', '--template=')
  git('config', 'user.name', 'Release Test')
  git('config', 'user.email', 'release-test@example.com')
  git('add', '.')
  git('commit', '-m', 'feat: initial local notes')
  for (const version of ['0.2.0', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1']) {
    writeFileSync(join(f.root, 'package.json'), JSON.stringify({ version }))
    run('git-cliff', ['--tag', `v${version}`, '--output', 'CHANGELOG.md'])
    const notes = f.run('prepare-release-notes.mjs')
    assert.equal(notes.status, 0, `${version}: ${notes.stderr}`)
    assert.ok(notes.stdout.startsWith(`## [${version}] (`), notes.stdout)
    if (version === '0.2.0') {
      assert.match(notes.stdout, /initial local notes/)
    } else {
      assert.match(notes.stdout, /keep selected provider results/)
      assert.doesNotMatch(notes.stdout, /initial local notes/)
    }
    t.diagnostic(`v${version}: changelog generation and notes extraction passed`)
    git('add', 'package.json', 'CHANGELOG.md')
    git('commit', '-m', `chore(release): prepare v${version}`)
    git('tag', `v${version}`)
    if (version === '0.2.0') git('commit', '--allow-empty', '-m', 'feat: keep selected provider results')
  }
})
