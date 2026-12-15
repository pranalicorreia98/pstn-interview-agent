/**
 * Database reachability watchdog.
 *
 * From 2026-12-01 to 2026-12-15 the cluster could not resolve *.supabase.co. Every
 * poll failed with "fetch failed", yet the pod stayed Running/Ready with a green
 * /health for two weeks, so nobody noticed scheduled calls were never dialed.
 *
 * This pings the database on its own timer (the poller skips its query outside
 * business hours, so poll results alone would look stale every night). After
 * DB_UNHEALTHY_AFTER_SECONDS of failures, /ready returns 503 -> the pod shows 0/1
 * READY in `kubectl get pods`, and one loud error is logged. /health (liveness)
 * stays 200: restarting the pod would drop live calls and can't fix the network.
 *
 * Kept identical in clikhire-bot-integration and pstn-interview-agent.
 */
const logger = require('./logger');

const PING_INTERVAL_MS = 60 * 1000;
const PING_TIMEOUT_MS = 10 * 1000;
const UNHEALTHY_AFTER_MS = (parseInt(process.env.DB_UNHEALTHY_AFTER_SECONDS, 10) || 300) * 1000;

const withTimeout = (promise, ms) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
]);

class DbHealth {
  constructor() {
    this.startedAt = Date.now();
    this.lastOkAt = null;
    this.lastErrorAt = null;
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.reportedDown = false;
    this.timer = null;
    this.pingFn = null;
  }

  /** @param {() => Promise<void>} pingFn resolves if the database answered, throws otherwise */
  start(pingFn) {
    if (this.timer) return;
    this.pingFn = pingFn;
    this.check();
    this.timer = setInterval(() => this.check(), PING_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async check() {
    try {
      await withTimeout(this.pingFn(), PING_TIMEOUT_MS);
      this.recordOk();
    } catch (err) {
      this.recordFailure(err);
    }
  }

  recordOk() {
    if (this.reportedDown) {
      logger.info('Database reachable again', {
        downSinceLastOk: this.lastOkAt ? new Date(this.lastOkAt).toISOString() : null,
        failedChecks: this.consecutiveFailures,
      });
    }
    this.lastOkAt = Date.now();
    this.consecutiveFailures = 0;
    this.reportedDown = false;
  }

  recordFailure(err) {
    this.consecutiveFailures += 1;
    this.lastErrorAt = Date.now();
    // supabase-js hides the cause (e.g. getaddrinfo EAI_AGAIN) behind "fetch failed"
    const cause = err && err.cause ? `: ${err.cause.code || err.cause.message}` : '';
    this.lastError = `${(err && err.message) || err}${cause}`;
    if (!this.reportedDown && this.isUnhealthy()) {
      this.reportedDown = true;
      logger.error('DATABASE UNREACHABLE — not polling or saving anything until it recovers; pod marked NOT READY', {
        lastOkAt: this.lastOkAt ? new Date(this.lastOkAt).toISOString() : 'never since start',
        failedChecks: this.consecutiveFailures,
        error: this.lastError,
      });
    }
  }

  isUnhealthy() {
    const since = this.lastOkAt || this.startedAt;
    return this.consecutiveFailures > 0 && Date.now() - since >= UNHEALTHY_AFTER_MS;
  }

  status() {
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    return {
      healthy: !this.isUnhealthy(),
      lastOkAt: iso(this.lastOkAt),
      lastErrorAt: iso(this.lastErrorAt),
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
    };
  }
}

module.exports = new DbHealth();
