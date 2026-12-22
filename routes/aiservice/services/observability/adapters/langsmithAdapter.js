/**
 * AutoVyn ERP AI Assistant — LangSmith Observability Adapter
 * 
 * Exports traces to LangSmith Cloud using official RunTree SDK.
 * Strictly enforces allowlist-based telemetry payloads and HMAC-SHA256 user pseudonymization.
 */

const {
  filterAllowlistInputs,
  filterAllowlistOutputs,
  filterAllowlistMetadata,
  categorizeError,
  pseudonymizeUser
} = require("../traceSanitizer");
const { calculateCost } = require("../traceContext");

let DefaultRunTree = null;
try {
  const langsmithMod = require("langsmith");
  DefaultRunTree = langsmithMod.RunTree;
} catch (_) {
  DefaultRunTree = null;
}

class LangSmithAdapter {
  constructor(options = {}) {
    this.projectName = process.env.LANGSMITH_PROJECT || "autovyn-erp-ai";
    this.endpoint = process.env.LANGSMITH_ENDPOINT || "https://api.smith.langchain.com";
    this.RunTreeClass = options.RunTreeClass || DefaultRunTree;
  }

  isEnabled() {
    const tracingFlag = String(process.env.LANGSMITH_TRACING || process.env.LANGSMITH_ENABLED || "").toLowerCase() === "true";
    const hasApiKey = Boolean(process.env.LANGSMITH_API_KEY && process.env.LANGSMITH_API_KEY.trim());
    return Boolean(this.RunTreeClass && tracingFlag && hasApiKey);
  }

  createNoopSpan() {
    return {
      id: null,
      name: "noop",
      isNoop: true,
      createChild: () => this.createNoopSpan(),
      createSpan: () => this.createNoopSpan(),
      end: () => Promise.resolve(),
      error: () => Promise.resolve()
    };
  }

  startTrace({
    name = "autovyn_erp_request",
    runType = "chain",
    inputs = {},
    metadata = {},
    tags = ["autovyn-erp", "v6-copilot"],
    userContext = null,
    options = {}
  }) {
    if (!this.isEnabled()) return this.createNoopSpan();

    try {
      const sanitizedInputs = filterAllowlistInputs(inputs, options);
      const traceMetadata = filterAllowlistMetadata(metadata, userContext, options);

      const rootRun = new this.RunTreeClass({
        name,
        run_type: runType,
        inputs: sanitizedInputs,
        project_name: this.projectName,
        extra: {
          metadata: traceMetadata
        },
        tags: Array.isArray(tags) ? tags.filter(t => typeof t === "string" && !t.includes(":") && t.length < 30) : ["autovyn-erp"]
      });

      if (typeof rootRun.postRun === "function") {
        rootRun.postRun().catch(() => {});
      }

      return {
        id: rootRun.id || "ls-root",
        runTree: rootRun,
        isNoop: false,
        createSpan: (spanOpts) => this.createSpan({ runTree: rootRun }, spanOpts),
        createChild: (spanOpts) => this.createSpan({ runTree: rootRun }, spanOpts),
        end: (endOpts) => this.endSpan(rootRun, endOpts),
        error: (err, endOpts) => this.errorSpan(rootRun, err, endOpts)
      };
    } catch (_) {
      return this.createNoopSpan();
    }
  }

  createSpan(parentRun, {
    name = "operation",
    runType = "tool",
    inputs = {},
    metadata = {},
    tags = [],
    options = {}
  } = {}) {
    if (!this.isEnabled() || !parentRun || parentRun.isNoop || !parentRun.runTree?.createChild) {
      return this.createNoopSpan();
    }

    try {
      const childRun = parentRun.runTree.createChild({
        name,
        run_type: runType,
        inputs: filterAllowlistInputs(inputs, options),
        extra: {
          metadata: filterAllowlistMetadata(metadata, null, options)
        },
        tags: Array.isArray(tags) ? tags.filter(t => typeof t === "string" && t.length < 30) : []
      });

      if (typeof childRun.postRun === "function") {
        childRun.postRun().catch(() => {});
      }

      return {
        id: childRun.id || "ls-child",
        runTree: childRun,
        isNoop: false,
        createSpan: (spanOpts) => this.createSpan({ runTree: childRun }, spanOpts),
        createChild: (spanOpts) => this.createSpan({ runTree: childRun }, spanOpts),
        end: (endOpts) => this.endSpan(childRun, endOpts),
        error: (err, endOpts) => this.errorSpan(childRun, err, endOpts)
      };
    } catch (_) {
      return this.createNoopSpan();
    }
  }

  async endSpan(runTree, { outputs = {}, metadata = {}, usage = null, options = {} } = {}) {
    if (!runTree || !runTree.end) return;

    try {
      const sanitizedOutputs = filterAllowlistOutputs(outputs, options);
      const sanitizedMeta = filterAllowlistMetadata(metadata, null, options);

      if (usage) {
        const promptTokens = usage.prompt_tokens || usage.promptTokens || 0;
        const completionTokens = usage.completion_tokens || usage.completionTokens || 0;
        sanitizedMeta.prompt_tokens = promptTokens;
        sanitizedMeta.completion_tokens = completionTokens;
        sanitizedMeta.total_tokens = promptTokens + completionTokens;
        sanitizedMeta.estimated_cost_usd = calculateCost(sanitizedMeta.model || "gpt-4o-mini", promptTokens, completionTokens);
      }

      if (sanitizedMeta && Object.keys(sanitizedMeta).length > 0) {
        runTree.extra = runTree.extra || {};
        runTree.extra.metadata = {
          ...(runTree.extra.metadata || {}),
          ...sanitizedMeta
        };
      }

      await runTree.end(sanitizedOutputs);
      if (typeof runTree.patchRun === "function") {
        await runTree.patchRun();
      }
    } catch (_) {}
  }

  async errorSpan(runTree, error, { outputs = {}, metadata = {}, options = {} } = {}) {
    if (!runTree || !runTree.end) return;

    try {
      const errCategory = categorizeError(error);
      const sanitizedOutputs = filterAllowlistOutputs({ ...outputs, error_category: errCategory }, options);
      const sanitizedMeta = filterAllowlistMetadata({ ...metadata, error_category: errCategory }, null, options);

      if (sanitizedMeta && Object.keys(sanitizedMeta).length > 0) {
        runTree.extra = runTree.extra || {};
        runTree.extra.metadata = {
          ...(runTree.extra.metadata || {}),
          ...sanitizedMeta
        };
      }

      await runTree.end(sanitizedOutputs, errCategory);
      if (typeof runTree.patchRun === "function") {
        await runTree.patchRun();
      }
    } catch (_) {}
  }
}

const langsmithAdapterInstance = new LangSmithAdapter();

module.exports = {
  LangSmithAdapter,
  langsmithAdapter: langsmithAdapterInstance
};
