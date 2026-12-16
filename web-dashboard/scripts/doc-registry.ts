// v45.37 — export the document registry the server uses to enforce the delete guardrails.
//
// The 13 demo contracts live in src/data.ts (frontend). The server must NOT trust the
// browser's claim that a document is expired, so it reads its own copy of the metadata
// from data/doc-registry.json. This script generates that file from data.ts.
//
//   npm run registry:export   → (re)write data/doc-registry.json
//   npm run registry:check    → exit 1 if the JSON is out of sync with data.ts (run before commits/builds)
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contracts, ARCHIVE_FILE_CONF, DEMO_TODAY } from '../src/data.ts'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'doc-registry.json')

// Archive copies are stored without the "NN_" source prefix (e.g. 08_Legacy_… → Legacy_…).
function archiveFileFor(filePath: string): string | null {
  const base = filePath.split('/').pop() || ''
  const stripped = base.replace(/^\d+_/, '')
  if (ARCHIVE_FILE_CONF[stripped]) return stripped
  const stem = stripped.replace(/\.md$/, '')
  return Object.keys(ARCHIVE_FILE_CONF).find((k) => k.startsWith(stem)) ?? null
}

const registry = {
  _generated_by: 'scripts/doc-registry.ts — do not edit by hand; run `npm run registry:export`',
  demo_today: DEMO_TODAY,
  documents: contracts.map((c) => ({
    num: c.num,
    name: c.displayName,
    type: c.type,
    expiryDate: c.expiryDate || null,
    retentionYears: c.retentionYears,
    confidentiality: c.confidentiality,
    sourceFile: c.filePath,                 // relative to public/
    archiveFile: archiveFileFor(c.filePath), // file name under data/archive/** (may exist in several folders)
  })),
}
const json = JSON.stringify(registry, null, 1) + '\n'

if (process.argv.includes('--check')) {
  const current = existsSync(OUT) ? readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '' // tolerate CRLF checkouts
  if (current !== json) {
    console.error('✗ data/doc-registry.json is out of sync with src/data.ts — run `npm run registry:export`')
    process.exit(1)
  }
  console.log(`✓ doc-registry.json in sync (${registry.documents.length} documents)`)
} else {
  writeFileSync(OUT, json)
  console.log(`wrote ${OUT} (${registry.documents.length} documents)`)
}
