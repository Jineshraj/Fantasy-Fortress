/**
 * In-process async mutex to serialize Sheets/Supabase write operations.
 * Note: single-instance lock only — multi-instance deployments would need
 * an external distributed lock (e.g. Supabase advisory lock).
 */
export class AsyncMutex {
  constructor() {
    this._locked = false
    this._queue = []
  }

  get isLocked() {
    return this._locked
  }

  async runExclusive(fn) {
    await this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }

  acquire() {
    if (!this._locked) {
      this._locked = true
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this._queue.push(resolve)
    })
  }

  release() {
    if (this._queue.length > 0) {
      const next = this._queue.shift()
      next()
    } else {
      this._locked = false
    }
  }
}

export const pipelineMutex = new AsyncMutex()
