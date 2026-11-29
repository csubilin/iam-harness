/**
 * Copy the IAX wasm view output into the IAM package vendor directory at
 * packaging time, or verify an existing copy against the IAX build.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const ROOT = resolve(import.meta.dirname, '..')
const VENDOR = join(ROOT, 'packages', 'iam', 'views', 'vendor')
const VIEWS = ['IamDrawingView', 'IamMiningView']
const SUFFIXES = ['.html', '.js', '.wasm', '.data']
const FILES = VIEWS.flatMap(view => SUFFIXES.map(suffix => view + suffix))

// Emscripten embeds the build machine's absolute .data path as a cache key and a
// run-dependency name; the loader resolves the data file relative to the page.
function portable(file: string, body: Buffer): Buffer {
  if (!file.endsWith('.js')) return body
  return Buffer.from(body.toString('utf8')
    .replace(/(var PACKAGE_NAME=")[^"]*\/([^"/\\]+\.data")/gu, '$1$2')
    .replace(/(datafile_)[^"]*?\/([^"/\\]+\.data)/gu, '$1$2'))
}

const { values } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    source: { type: 'string' },
  },
})
const source = resolve(values.source ?? process.env.IAX_WASM_VIEWS
  ?? join(process.env.IAX_ROOT ?? join(ROOT, '..', 'IAX'), 'build', 'bin', 'wasm', 'views'))

// The vendor copy is C++ build output and is not committed. Packaging refreshes
// it from the IAX build when one is present, and otherwise ships a complete
// local copy; a checkout with neither is the only skip.
if (!existsSync(source)) {
  const absent = FILES.filter(file => !existsSync(join(VENDOR, file)))
  if (values.check || absent.length === 0) {
    console.log(`iam views: skipped, no IAX wasm build at ${source}`)
    process.exit(0)
  }
  throw new Error(`iam views: no IAX wasm build at ${source} and vendor/ is missing ${absent.join(', ')}; `
    + 'build the IAX web target or set IAX_WASM_VIEWS')
}
const missing = FILES.filter(file => !existsSync(join(source, file)))
if (missing.length > 0) throw new Error(`iam views: ${source} is missing ${missing.join(', ')}`)

if (values.check) {
  const stale = FILES.filter((file) => {
    const vendored = join(VENDOR, file)
    return !existsSync(vendored) || !readFileSync(vendored).equals(portable(file, readFileSync(join(source, file))))
  })
  if (stale.length > 0) {
    throw new Error(`iam views: the vendor copy is stale (${stale.join(', ')}); run pnpm run sync:iam-views`)
  }
  console.log(`iam views: ${String(FILES.length)} file(s) match ${source}`)
} else {
  mkdirSync(VENDOR, { recursive: true })
  for (const file of FILES) {
    const destination = join(VENDOR, file)
    const body = readFileSync(join(source, file))
    if (file.endsWith('.js')) writeFileSync(destination, portable(file, body))
    else copyFileSync(join(source, file), destination)
  }
  console.log(`iam views: copied ${String(FILES.length)} file(s) from ${source}`)
}
