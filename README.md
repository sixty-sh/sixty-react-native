# @sixty-sh/react-native

Drift detection for React Native: API shape and latency, client errors, runaway
renders and effect loops, per screen.

## Install

```bash
npm install @sixty-sh/react-native
```

```js
// your entry file, before anything else
import { init, composeRelease } from '@sixty-sh/react-native'

init({
  key: 'sixty_pk_…',
  service: 'orders-app',
  release: composeRelease({ version: '3.2.1', build: '417', updateId }),
})
```

```js
// babel.config.js
module.exports = {
  presets: ['module:@react-native/babel-preset'],
  plugins: ['@sixty-sh/react-native/babel'],
}
```

```js
// wherever your NavigationContainer is
import { createNavigationTracker } from '@sixty-sh/react-native/navigation'
const tracker = createNavigationTracker()

<NavigationContainer onReady={tracker.onReady} onStateChange={tracker.onStateChange}>
```

## The network is the signal

A mobile app is a rendering layer over an API, so nearly everything that breaks
shows up there first — and the shape of what comes back matters more here than on
a server. An endpoint that starts returning ten times the rows costs a server
some heap and a few milliseconds; it costs a phone the user's cellular data,
their battery, and eventually the process, because the OS kills an app that grows
rather than letting it. `rows` and `payload` are performance signals on a server
and reliability signals on a device.

**The Babel plugin is one line because Metro is Babel.** The same transform the
Node agent uses, pointed at this package's runtime. It buys `fanout` — one screen
went from 3 requests to 17 — and `runaway`, which is a function called far more
often than it was, unchanged per call. That is what an effect with an unstable
dependency looks like from the outside: the render loop that flattens a battery,
and the one defect here that no crash reporter can see. The static pass comes
with it, and `effect_loop` and `missing_cleanup` are React rules rather than DOM
rules, so they apply unchanged.

**Crashes are counted apart from errors.** On a server an uncaught exception
loses one request. On a phone it closes the application while somebody is holding
it. Those are not degrees of one measurement, and averaging them together is how
the serious one gets lost. `app_starts` is recorded as the denominator, because
"fourteen crashes" is not a number anyone can act on and "fourteen in nine
thousand launches" is.

## What the platform takes away

There is no proxy here, so there is no structural IP privacy of the kind
[`@sixty-sh/browser`](https://github.com/sixty-sh/sixty-browser) gets from
posting to your own origin. Use a public key, scoped to one service.

## Exports

| specifier | what it is |
|---|---|
| `@sixty-sh/react-native` | `init()`, `composeRelease()` |
| `@sixty-sh/react-native/babel` | the Metro/Babel plugin |
| `@sixty-sh/react-native/navigation` | `createNavigationTracker()` |

## Tests

```bash
node --test "test/*.test.js"
```

## Documentation

[docs.sixty.sh](https://docs.sixty.sh)

## License

MIT
