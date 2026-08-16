/**
 * This package has to load on Hermes, which is a stricter bar than the browser's
 * and a much stricter one than core's.
 *
 * Three separate things are being prevented, and they fail in three different
 * ways:
 *
 *   Node builtins       survive bundling as a hard error. Loud, at least.
 *   DOM APIs            are simply absent. `document.addEventListener` throws at
 *                       runtime, on a device, in whichever code path the QA pass
 *                       did not walk. This is the one that copying a file from
 *                       @sixty-sh/browser would introduce, and it is the reason
 *                       this test exists at all.
 *   `react-native`      imported statically makes every module here unloadable
 *                       under plain Node — which is where these tests run, so a
 *                       signal that acquired one would stop being tested and
 *                       nobody would notice which.
 *
 * babel.js is excluded from the last two. It runs in Node, inside Metro's
 * transformer, at build time, and is never part of a bundle.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const BUILD_TIME_ONLY = new Set(['babel.js'])

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const all = readdirSync(SRC)
  .filter((f) => f.endsWith('.js'))
  .map((f) => [f, stripComments(readFileSync(join(SRC, f), 'utf8'))])

const shipped = all.filter(([f]) => !BUILD_TIME_ONLY.has(f))

test('every shipped module is free of Node-only globals and builtins', () => {
  assert.ok(shipped.length >= 8, 'expected to find the agent modules')

  const FORBIDDEN = [
    [/\bfrom\s+['"]node:/, 'a `node:` builtin import'],
    [/\brequire\s*\(/, 'a CommonJS require'],
    [/\bBuffer\b/, 'the Node `Buffer` global'],
    [/\bprocess\s*\./, 'the Node `process` global'],
    [/\b__dirname\b|\b__filename\b/, 'a CommonJS path global'],
  ]

  for (const [file, code] of shipped) {
    for (const [pattern, what] of FORBIDDEN) {
      const match = pattern.exec(code)
      assert.equal(match, null, `${file} uses ${what}: ${match?.[0]}`)
    }
  }
})

/**
 * The failure this package is most likely to acquire.
 *
 * Most of these modules began as their browser equivalents, and the browser
 * equivalents are full of `document`, `addEventListener` and `location`. A line
 * carried across during a port compiles, bundles, ships, and throws the first
 * time that code path runs on somebody's phone.
 */
test('no shipped module reaches for a DOM API that does not exist here', () => {
  const BANNED = [
    [/\bdocument\s*\./, '`document`'],
    [/\bwindow\s*\./, '`window`'],
    [/\blocation\s*\./, '`location`'],
    [/\bhistory\s*\./, '`history`'],
    [/\bnavigator\s*\./, '`navigator`, including sendBeacon'],
    [/\bMutationObserver\b/, '`MutationObserver`'],
    [/\bPerformanceObserver\b/, '`PerformanceObserver`'],
    // Bare addEventListener is the global one — i.e. window's. Calling it on an
    // object (`this.addEventListener` on an XHR) is fine and is how requests.js
    // works, so the pattern is anchored to a statement boundary.
    [/(^|[^.\w])addEventListener\s*\(/m, 'the global `addEventListener`'],
  ]

  for (const [file, code] of shipped) {
    for (const [pattern, what] of BANNED) {
      const match = pattern.exec(code)
      assert.equal(match, null, `${file} uses ${what} — there is no DOM on this platform`)
    }
  }
})

test('nothing shipped imports react-native statically', () => {
  for (const [file, code] of shipped) {
    const match = /\bfrom\s+['"]react-native['"]/.exec(code)
    assert.equal(
      match,
      null,
      `${file} imports react-native at module scope; resolve it at runtime instead ` +
        `(see lifecycle.js) so this package still loads under Node`
    )
  }
})

/**
 * The privacy boundary is one implementation, shared with the browser agent.
 *
 * A second copy of `normalizeMessage` here would be a second answer to "does an
 * interpolated email address leave the device", and the weaker of the two would
 * become the real guarantee the moment somebody patched one and not the other.
 */
test('message normalization is imported from core, never redefined', () => {
  for (const [file, code] of all) {
    const match = /function\s+normalizeMessage\b/.exec(code)
    assert.equal(match, null, `${file} defines its own normalizeMessage; import @sixty-sh/core/redact`)
  }
})

test('every shipped module actually loads outside React Native', async () => {
  // The static scan above cannot see a top-level `globalThis.something.x` that
  // throws on evaluation. Importing each one proves the package is loadable in
  // an environment with no device, which is what makes the rest of these tests
  // possible at all.
  for (const [file] of shipped) {
    await import(join(SRC, file))
  }
})
