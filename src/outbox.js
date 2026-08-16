/**
 * Windows that have not made it off the device yet.
 *
 * ── The problem this exists for ───────────────────────────────────────────
 *
 * A server flushes on an interval and gets a clean shutdown signal. A browser
 * gets `visibilitychange` and `sendBeacon`, which hands the request to the
 * browser process to finish after the page is gone.
 *
 * A phone gives you neither. When the user swipes away from the app, iOS grants
 * a few seconds of runtime and then suspends the process mid-flight; a suspended
 * app's in-flight request does not resume, it dies when the app is eventually
 * terminated. And there is no equivalent of `sendBeacon`: nothing in the OS will
 * finish an HTTP request on behalf of an app that is no longer running.
 *
 * So the last window before somebody puts their phone in their pocket — which is
 * to say, most windows — has nowhere to go. Losing it is not a rounding error:
 * the moment before a user abandons a screen is exactly the moment worth having,
 * and on mobile it is the *normal* way a session ends rather than the edge case.
 *
 * The only thing that survives a suspended process is the disk. So a window is
 * written down before it is sent, and anything still written down at the next
 * launch is sent then.
 *
 * ── Persist first, or send first ──────────────────────────────────────────
 *
 * These are the two orderings and they fail differently.
 *
 * Send first, persist on failure: a window is lost every time the OS suspends
 * the process before the request completes. That is not rare — it is the design
 * of the platform, and it would apply to every backgrounded window from every
 * device. A systematic, silent undercount.
 *
 * Persist first, clear on a confirmed 2xx: a window can be delivered twice, but
 * only if the response actually arrived and the process died in the moment
 * between receiving it and clearing the record. That is a genuinely narrow gap,
 * and it does not correlate with anything — unlike the first ordering, which
 * correlates with the single most common event in the app's life.
 *
 * This file takes the second. Elsewhere in this package the argument runs the
 * other way — see the note in requests.js on why `fetch` is not patched — and
 * the difference is magnitude, not principle. There, patching both would have
 * doubled *every* request on *every* device, permanently. Here the exposure is
 * one window, occasionally, on a device that was killed at an unlucky
 * microsecond. Losing every backgrounded window is the worse of these two by a
 * wide margin.
 *
 * ── Why each record carries its own resource ──────────────────────────────
 *
 * What is stored is the exact serialized body, not the measurements. A body
 * carries the service and the release it was produced under, so a window written
 * by version 3.2.0 and replayed after the user updated to 3.2.1 is still
 * attributed to 3.2.0.
 *
 * Getting that wrong would be worse than dropping the data. Release comparison
 * is the entire detector: measurements from the old build filed under the new
 * one make the new release look like whatever the old one was doing, which is
 * both a false negative on any real regression and a false positive on
 * everything else. The replay path is the one place in this agent where stale
 * data and current identity could be joined by accident, so the record is opaque
 * on purpose — there is nothing here that *could* restamp it.
 */

const KEY = 'sixty.outbox.v1'

/** More than this many pending windows and the oldest are dropped. */
const MAX_RECORDS = 20

/**
 * Older than this and a window is dropped unsent.
 *
 * Not a storage limit — the records are small. It is that the detector compares
 * a release against the one before it, and a window from four days ago belongs
 * to a comparison that has already been made and reported on. Delivering it late
 * would silently amend a finding somebody has already read, or resurrect a
 * baseline for a release nobody is running.
 */
const MAX_AGE_MS = 48 * 60 * 60 * 1000

/**
 * @param {object} opts
 * @param {object|Promise<object|null>|null} opts.storage
 *   An AsyncStorage-shaped store, or a promise for one.
 *
 *   Async on purpose, twice over. Every persistent store available on this
 *   platform has an async API, so pretending otherwise would mean the
 *   background handler returns before the write has landed. And resolving
 *   *which* store to use is itself async — it is an optional dependency loaded
 *   at runtime (see lifecycle.js) — while `init()` is called from module scope
 *   in an app's entry file and has no business being awaited there. So the
 *   outbox accepts the promise and every operation waits on it, rather than the
 *   agent's public API becoming async to accommodate a detail of its storage.
 */
export function createOutbox({ storage, onWarn = () => {}, now = () => Date.now() }) {
  let resolved = null
  const store = async () => {
    if (resolved === null) {
      resolved = (await storage) || false
      if (resolved && typeof resolved.getItem !== 'function') resolved = false
    }
    return resolved || null
  }

  /*
   * Reads and writes are serialized through one promise chain.
   *
   * Two flushes overlapping is normal — the interval timer fires while a
   * backgrounding flush is still in flight — and read-modify-write on a shared
   * key from both would lose one of them. The chain makes the whole
   * read/modify/write atomic with respect to this agent, which is the only
   * writer of this key.
   */
  let chain = Promise.resolve()
  const serialize = (fn) => {
    const next = chain.then(fn, fn)
    // A rejection must not poison every subsequent operation.
    chain = next.catch(() => {})
    return next
  }

  const read = async () => {
    try {
      const s = await store()
      if (!s) return []
      const raw = await s.getItem(KEY)
      if (!raw) return []
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch (err) {
      // A corrupt record is dropped rather than retried forever. Whatever wrote
      // it is not going to write it correctly on the next launch either.
      onWarn(`sixty: could not read pending telemetry, discarding it: ${err.message}`)
      return []
    }
  }

  const write = async (records) => {
    try {
      const s = await store()
      if (!s) return
      if (records.length === 0) await s.removeItem?.(KEY)
      else await s.setItem(KEY, JSON.stringify(records))
    } catch (err) {
      onWarn(`sixty: could not persist pending telemetry: ${err.message}`)
    }
  }

  return {
    /**
     * Write a window down before attempting to send it.
     * @returns {Promise<string>} the id to clear once delivery is confirmed
     */
    keep(body) {
      const id = `${now()}.${Math.random().toString(36).slice(2, 10)}`
      return serialize(async () => {
        const records = await read()
        records.push({ id, body, at: now() })
        // Oldest first, so a device that has been offline for a week keeps the
        // windows closest to whatever is wrong with it now.
        await write(records.slice(-MAX_RECORDS))
        return id
      })
    },

    /** Delivery confirmed: the record is no longer owed. */
    clear(id) {
      if (!id) return Promise.resolve()
      return serialize(async () => {
        const records = await read()
        const remaining = records.filter((r) => r.id !== id)
        if (remaining.length !== records.length) await write(remaining)
      })
    },

    /**
     * Everything still owed, oldest first, with expired records dropped.
     *
     * The store is cleared as they are handed over rather than after they are
     * delivered. A replay that fails is re-persisted by the normal `keep` path,
     * and that is better than the alternative — a record that cannot be
     * delivered staying in storage forever, retried on every launch, gradually
     * becoming the only thing the agent does.
     */
    takeAll() {
      return serialize(async () => {
        const records = await read()
        if (records.length === 0) return []
        await write([])
        const cutoff = now() - MAX_AGE_MS
        const fresh = records.filter((r) => r && typeof r.body === 'string' && r.at > cutoff)
        const dropped = records.length - fresh.length
        if (dropped > 0) {
          onWarn(
            `sixty: discarded ${dropped} telemetry window(s) older than 48h — they belong ` +
              `to a release comparison that has already been made.`
          )
        }
        return fresh
      })
    },
  }
}
