import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const tag = process.env.TAG
if (!tag) throw new Error('TAG is required to publish a release.')

const artifacts = readdirSync('release-artifacts')
  .filter((name) => !name.startsWith('.') && name.endsWith('.dmg'))
  .sort()
  .map((name) => `release-artifacts/${name}`)
if (artifacts.length === 0) throw new Error('No DMG artifacts found in release-artifacts.')

const args = [
  'release',
  'create',
  tag,
  ...artifacts,
  '--verify-tag',
  '--title',
  `Adit ${tag}`,
  '--notes-file',
  'release-notes.md'
]
if (tag.includes('-')) args.push('--prerelease', '--latest=false')

const result = spawnSync('gh', args, { stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
