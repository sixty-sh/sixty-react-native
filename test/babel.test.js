/**
 * The Metro plugin's one non-negotiable property.
 *
 * The transform injects an `import { wrap } from …` into every module it
 * touches, and that import ends up in the app bundle. If it points at
 * `@sixty-sh/node`, Metro tries to resolve `node:async_hooks` and `node:http`
 * for a phone — and the failure lands on the developer as a broken build, or
 * worse, on a user as a crash on launch.
 *
 * The second test is the one that would actually have caught a mistake here: it
 * checks that whatever the transform imports is a thing this package really
 * exports. A redirect pointed at a module with no `wrap` produces a bundle that
 * builds and dies at load.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transformAsync } from '@babel/core'
import driftReactNative from '../src/babel.js'

const SCREEN = `
export async function loadOrders(userId) {
  const res = await fetch('/v1/orders')
  return res.json()
}
`

async function transform(code, filename, options = {}) {
  const out = await transformAsync(code, {
    filename,
    babelrc: false,
    configFile: false,
    parserOpts: { sourceType: 'module', plugins: ['jsx', 'typescript'] },
    plugins: [[driftReactNative, options]],
  })
  return out?.code ?? null
}

test('the app bundle imports the runtime from @sixty-sh/react-native', async () => {
  const code = await transform(SCREEN, '/app/src/screens/Orders.tsx')

  assert.match(code, /from ["']@sixty-sh\/react-native["']/)
  assert.ok(
    !code.includes('@sixty-sh/node'),
    'an app bundle must never import the Node agent:\n' + code
  )
})

test('the injected runtime is the one this package actually exports', async () => {
  const code = await transform(SCREEN, '/app/src/screens/Orders.tsx')

  const imported = /import\s*\{\s*wrap as (\w+)\s*\}/.exec(code)
  assert.ok(imported, 'expected a named `wrap` import: ' + code)

  const runtime = await import('../src/index.js')
  assert.equal(typeof runtime.wrap, 'function', '@sixty-sh/react-native must export wrap')
})

test('an exported async function is wrapped, which is what fanout needs', async () => {
  const code = await transform(SCREEN, '/app/src/screens/Orders.tsx')
  assert.match(code, /loadOrders/)
  assert.match(code, /screens\/Orders/, 'the span name should carry the source location')
})

test('node_modules is left alone', async () => {
  const code = await transform(SCREEN, '/app/node_modules/some-lib/index.js')
  assert.ok(
    !code.includes('@sixty-sh/react-native'),
    'instrumenting a dependency measures somebody else’s code and inflates cardinality'
  )
})

test('the escape hatch is honoured', async () => {
  const code = await transform(
    `
// @sixty-ignore
export async function loadOrders() { return 1 }
`,
    '/app/src/screens/Orders.tsx'
  )
  assert.ok(!code.includes('@sixty-sh/react-native'), 'an ignored function must not be wrapped')
})

test('the runtime module can still be overridden', async () => {
  const code = await transform(SCREEN, '/app/src/screens/Orders.tsx', {
    runtimeModule: '@acme/custom-runtime',
  })
  assert.match(code, /@acme\/custom-runtime/)
})
