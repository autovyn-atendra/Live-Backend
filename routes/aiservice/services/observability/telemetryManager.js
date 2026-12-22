/**
 * AutoVyn ERP AI Assistant — Unified Observability Telemetry Manager
 * 
 * Central facade dispatching to LangSmith and Arize Phoenix simultaneously or independently.
 * 
 * Configurable States:
 * 1. Both Enabled
 * 2. LangSmith Enabled, Phoenix Disabled
 * 3. Phoenix Enabled, LangSmith Disabled
 * 4. Both Disabled (0ms No-Op, Zero Overhead)
 * 
 * Never blocks the ERP AI request.
 * Completely failsafe: errors in one platform do not affect the other or the host application.
 */

const { langsmithAdapter } = require("./adapters/langsmithAdapter");
const { phoenixAdapter } = require("./adapters/phoenixAdapter");
const { generateTraceId } = require("./traceContext");

class CompositeSpan {
  constructor(lsSpan, pxSpan, traceId) {
    this.lsSpan = lsSpan;
    this.pxSpan = pxSpan;
    this.traceId = traceId;
    this.isNoop = Boolean((!lsSpan || lsSpan.isNoop) && (!pxSpan || pxSpan.isNoop));
  }

  createSpan(opts) {
    if (this.isNoop) return this;
    const childLs = this.lsSpan && !this.lsSpan.isNoop ? this.lsSpan.createSpan(opts) : null;
    const childPx = this.pxSpan && !this.pxSpan.isNoop ? this.pxSpan.createSpan(opts) : null;
    return new CompositeSpan(childLs, childPx, this.traceId);
  }

  createChild(opts) {
    return this.createSpan(opts);
  }

  async end(opts = {}) {
    if (this.isNoop) return;
    const tasks = [];
    if (this.lsSpan && !this.lsSpan.isNoop) {
      tasks.push(Promise.resolve(this.lsSpan.end(opts)).catch(() => {}));
    }
    if (this.pxSpan && !this.pxSpan.isNoop) {
      tasks.push(Promise.resolve(this.pxSpan.end(opts)).catch(() => {}));
    }
    await Promise.all(tasks).catch(() => {});
  }

  async error(err, opts = {}) {
    if (this.isNoop) return;
    const tasks = [];
    if (this.lsSpan && !this.lsSpan.isNoop) {
      tasks.push(Promise.resolve(this.lsSpan.error(err, opts)).catch(() => {}));
    }
    if (this.pxSpan && !this.pxSpan.isNoop) {
      tasks.push(Promise.resolve(this.pxSpan.error(err, opts)).catch(() => {}));
    }
    await Promise.all(tasks).catch(() => {});
  }
}

class TelemetryManager {
  constructor() {
    this.langsmith = langsmithAdapter;
    this.phoenix = phoenixAdapter;
  }

  /**
   * Check if any observability adapter is currently active
   */
  isEnabled() {
    return this.langsmith.isEnabled() || this.phoenix.isEnabled();
  }

  /**
   * Safe no-op root span
   */
  createNoopTrace() {
    return new CompositeSpan(null, null, null);
  }

  /**
   * Start a root AI interaction trace across all active platforms
   */
  startTrace({
    name = "autovyn_erp_assistant",
    runType = "chain",
    inputs = {},
    metadata = {},
    tags = ["autovyn-erp", "v6-copilot"],
    userContext = null
  }) {
    if (!this.isEnabled()) {
      return this.createNoopTrace();
    }

    const commonTraceId = generateTraceId();

    let lsRun = null;
    let pxRun = null;

    if (this.langsmith.isEnabled()) {
      try {
        lsRun = this.langsmith.startTrace({
          name,
          runType,
          inputs,
          metadata,
          tags,
          userContext
        });
      } catch (_) {}
    }

    if (this.phoenix.isEnabled()) {
      try {
        pxRun = this.phoenix.startTrace({
          name,
          runType,
          inputs,
          metadata,
          userContext,
          traceId: commonTraceId
        });
      } catch (_) {}
    }

    return new CompositeSpan(lsRun, pxRun, commonTraceId);
  }
}

const telemetryManagerInstance = new TelemetryManager();

module.exports = {
  TelemetryManager,
  telemetryManager: telemetryManagerInstance,
  CompositeSpan
};

