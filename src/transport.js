/**
 * Getting a window off a device that is about to be suspended.
 *
 * The durability argument is in outbox.js. This file is the part that runs on
 * the wire: write the window down, try to send it, and only forget it once the
 * collector has said it arrived.
 *
 * ── There is no beacon here ───────────────────────────────────────────────
 *
 * The browser agent's final send goes through `navigator.sendBeacon`, which
 * works because the *browser process* outlives the page and finishes the request
 * on its behalf. Nothing on iOS or Android will do that for an app. When the
 * process is suspended the socket goes with it, so the only thing that survives
 * is what was written to disk first.
 *
 * ── Why this agent always carries a key ───────────────────────────────────
 *
 * The browser agent's preferred mode holds no credential at all: it posts to the
 * application's own origin and a proxy there attaches the key server-side. Three
 * properties fall out of that, and the important one is structural rather than a
 * promise — because no request from a user's device ever reaches the collector,
 * there is no visitor IP to discard. None was ever sent.
 *
 * A mobile app has no origin of its own. Every device talks to the network
 * directly, so that arrangement is simply unavailable and this agent ships a
 * public key: write-only, pinned to one service, and useless for reading
 * anything. What cannot be recovered is the IP property. An app whose company
 * already runs an API can point `endpoint` at their own host and proxy from
 * there, which restores it exactly; an app that does not, cannot, and the
 * honest thing is to say so rather than to describe the weaker arrangement in
 * the stronger one's language.
 */

const TIMEOUT_MS = 15_000

/**
 * @param {object} opts
 * @param {string|null} opts.apiKey  public key (sixty_pk_…)
 * @param {object} opts.outbox       durable store; see outbox.js
 */
export function createTransport({ apiKey = null, outbox, onWarn = () => {} } = {}) {
  return async function reactNativeTransport({ url, headers, body }) {
    /*
     * Written down before the request starts, on every flush rather than only
     * on the backgrounding one.
     *
     * The interval flush looks safe — the app is in the foreground, the request
     * will finish — right up until the user switches away one tick after it
     * started, which is a coin flip rather than a rare event. There is no flush
     * on this platform that is reliably not the last one.
     */
    const id = await outbox.keep(body)

    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: timeoutSignal(TIMEOUT_MS),
      })
    } catch (err) {
      // Kept for the next launch. No warning here: the Exporter rate-limits and
      // reports transport failures already, and being offline is the normal
      // state of a phone rather than an incident.
      throw err
    }

    /*
     * Cleared only on a 2xx.
     *
     * A 4xx is the collector refusing this payload — a key that was revoked, a
     * body it cannot parse — and retrying it on every launch until it expires
     * would be a device beating on a door that is never going to open. But that
     * is what the 48-hour expiry in outbox.js is for, and the alternative,
     * discarding on any non-ok response, throws away every window sent during a
     * collector outage that happened to return 503.
     */
    if (res.ok) await outbox.clear(id)

    return {
      ok: res.ok,
      status: res.status,
      text: () => res.text().catch(() => ''),
    }
  }
}

/**
 * Send whatever the last run could not.
 *
 * Deliberately not routed through the transport above, which would persist each
 * record a second time on its way out. These bodies are already durable; they
 * are being taken *out* of storage, and a failure puts them back through the
 * normal path rather than duplicating them.
 *
 * Sent oldest first and one at a time. A device coming back from a week offline
 * has up to twenty of these, and firing them concurrently at the moment the app
 * launches would compete with the app's own first screen for the radio — which
 * is precisely the kind of harm an observability agent has no right to do.
 */
export async function replayOutbox({ url, headers, outbox, onWarn = () => {} }) {
  let records
  try {
    records = await outbox.takeAll()
  } catch (err) {
    onWarn(`sixty: could not read pending telemetry: ${err.message}`)
    return 0
  }
  if (!records.length) return 0

  let delivered = 0
  for (const record of records) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: record.body,
        signal: timeoutSignal(TIMEOUT_MS),
      })
      if (res.ok) {
        delivered++
        continue
      }
      // Refused rather than undelivered. Putting it back would mean retrying a
      // rejected payload on every launch for two days.
      if (res.status >= 400 && res.status < 500) continue
      await outbox.keep(record.body)
    } catch {
      // Still offline. Back it goes, and the age check will eventually retire it.
      await outbox.keep(record.body)
    }
  }
  return delivered
}

/**
 * `AbortSignal.timeout` is not present on every Hermes build this package
 * supports, and a missing static on a global is the kind of thing that throws at
 * the first flush on one OS version and nowhere else.
 */
function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
    if (typeof AbortController === 'function') {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), ms)
      timer?.unref?.()
      return controller.signal
    }
  } catch {
    /* a runtime with no abort support sends without a timeout */
  }
  return undefined
}
