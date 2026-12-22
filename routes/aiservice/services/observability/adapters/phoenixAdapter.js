/**
 * AutoVyn ERP AI Assistant — Arize Phoenix Local Observability Adapter
 * 
 * Exports OpenTelemetry / OpenInference traces locally via OTLP/HTTP JSON
 * to Phoenix Server (default http://localhost:6006/v1/traces).
 * 
 * - 100% On-Premise / Local
 * - Zero External Data Egress
 * - Non-blocking async HTTP dispatch with AbortController timeout
 * - Never crashes the host application if Phoenix is offline
 * - Strictly enforces allowlist-based telemetry payloads and HMAC-SHA256 user pseudonymization
 */

const {
  filterAllowlistInputs,
  filterAllowlistOutputs,
  filterAllowlistMetadata,
  categorizeError,
  pseudonymizeUser
} = require("../traceSanitizer");
const { generateTraceId, generateSpanId, calculateCost } = require("../traceContext");

class PhoenixAdapter {
  constructor() {
    this.projectName = process.env.PHOENIX_PROJECT_NAME || process.env.PHOENIX_PROJECT || "autovyn-ai-erp";
    this.endpoint = (process.env.PHOENIX_ENDPOINT || "http://localhost:6006").replace(/\/+$/, "");
    this.timeoutMs = Number(process.env.PHOENIX_TIMEOUT_MS || 2000);
  }

  /**
   * Check whether Arize Phoenix tracing is enabled in environment
   */
  isEnabled() {
    const flag = String(process.env.PHOENIX_ENABLED || process.env.PHOENIX_TRACING || "").toLowerCase();
    return flag === "true" || flag === "1";
  }

  /**
   * Safe no-op span object
   */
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

  /**
   * Convert OpenInference span kind from internal runType
   */
  mapSpanKind(runType = "chain") {
    switch (String(runType).toLowerCase()) {
      case "llm": return "LLM";
      case "retriever": return "RETRIEVER";
      case "tool": return "TOOL";
      case "embedding": return "EMBEDDING";
      case "agent": return "AGENT";
      default: return "CHAIN";
    }
  }

  /**
   * Build standard OTLP Attribute structure
   */
  buildOtlpAttributes(rawAttrs = {}) {
    const attrs = [];
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "string") {
        attrs.push({ key: k, value: { stringValue: v } });
      } else if (typeof v === "number") {
        if (Number.isInteger(v)) {
          attrs.push({ key: k, value: { intValue: String(v) } });
        } else {
          attrs.push({ key: k, value: { doubleValue: v } });
        }
      } else if (typeof v === "boolean") {
        attrs.push({ key: k, value: { boolValue: v } });
      } else {
        try {
          attrs.push({ key: k, value: { stringValue: JSON.stringify(v) } });
        } catch (_) {}
      }
    }
    return attrs;
  }

  /**
   * Dispatch OTLP/HTTP JSON payload to Phoenix in the background
   */
  async exportSpans(spans = []) {
    if (!this.isEnabled() || !Array.isArray(spans) || spans.length === 0) return;

    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: this.buildOtlpAttributes({
              "service.name": "autovyn-erp-ai",
              "project.name": this.projectName,
              "telemetry.sdk.language": "nodejs",
              "telemetry.sdk.name": "autovyn-phoenix-adapter"
            })
          },
          scopeSpans: [
            {
              scope: {
                name: "autovyn.ai.observability",
                version: "6.0.0"
              },
              spans
            }
          ]
        }
      ]
    };

    const targetUrl = `${this.endpoint}/v1/traces`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify(otlpPayload),
        signal: controller.signal
      }).catch((err) => {
        if (process.env.PHOENIX_DEBUG === "true") {
          console.warn("[Arize Phoenix] Network dispatch notice:", err.message);
        }
      }).finally(() => {
        clearTimeout(timer);
      });
    } catch (err) {
      if (process.env.PHOENIX_DEBUG === "true") {
        console.warn("[Arize Phoenix] Export failed:", err.message);
      }
    }
  }

  /**
   * Start a root Phoenix trace
   */
  startTrace({
    name = "autovyn_erp_request",
    runType = "chain",
    inputs = {},
    metadata = {},
    userContext = null,
    traceId = null,
    options = {}
  }) {
    if (!this.isEnabled()) return this.createNoopSpan();

    const tId = traceId || generateTraceId();
    const sId = generateSpanId();
    const startTimeMs = Date.now();
    const sanitizedInputs = filterAllowlistInputs(inputs, options);
    const traceMetadata = filterAllowlistMetadata(metadata, userContext, options);

    const spanObj = {
      traceId: tId,
      spanId: sId,
      parentSpanId: null,
      name,
      runType,
      startTimeMs,
      inputs: sanitizedInputs,
      metadata: traceMetadata,
      userContext
    };

    return {
      id: sId,
      traceId: tId,
      isNoop: false,
      createSpan: (opts) => this.createSpan(spanObj, opts),
      createChild: (opts) => this.createSpan(spanObj, opts),
      end: (endOpts) => this.endSpan(spanObj, endOpts),
      error: (err, endOpts) => this.errorSpan(spanObj, err, endOpts)
    };
  }

  /**
   * Create a child span
   */
  createSpan(parentSpan, {
    name = "operation",
    runType = "tool",
    inputs = {},
    metadata = {},
    options = {}
  } = {}) {
    if (!this.isEnabled() || !parentSpan || parentSpan.isNoop) return this.createNoopSpan();

    const sId = generateSpanId();
    const startTimeMs = Date.now();
    const sanitizedInputs = filterAllowlistInputs(inputs, options);
    const childMeta = filterAllowlistMetadata(metadata, null, options);

    const childObj = {
      traceId: parentSpan.traceId,
      spanId: sId,
      parentSpanId: parentSpan.spanId,
      name,
      runType,
      startTimeMs,
      inputs: sanitizedInputs,
      metadata: {
        ...childMeta,
        ...(parentSpan.metadata || {})
      },
      userContext: parentSpan.userContext
    };

    return {
      id: sId,
      traceId: parentSpan.traceId,
      isNoop: false,
      createSpan: (opts) => this.createSpan(childObj, opts),
      createChild: (opts) => this.createSpan(childObj, opts),
      end: (endOpts) => this.endSpan(childObj, endOpts),
      error: (err, endOpts) => this.errorSpan(childObj, err, endOpts)
    };
  }

  /**
   * Complete span and dispatch OTLP span to Phoenix
   */
  async endSpan(spanObj, { outputs = {}, metadata = {}, usage = null, options = {} } = {}) {
    if (!spanObj || spanObj.isNoop) return;

    const endTimeMs = Date.now();
    const sanitizedOutputs = filterAllowlistOutputs(outputs, options);
    const sanitizedMeta = filterAllowlistMetadata(metadata, null, options);
    const combinedMeta = {
      ...(spanObj.metadata || {}),
      ...sanitizedMeta
    };

    const promptTokens = usage?.prompt_tokens || usage?.promptTokens || combinedMeta.prompt_tokens || 0;
    const completionTokens = usage?.completion_tokens || usage?.completionTokens || combinedMeta.completion_tokens || 0;
    const totalTokens = usage?.total_tokens || usage?.totalTokens || (promptTokens + completionTokens);
    const modelName = combinedMeta.model || "gpt-4o-mini";
    const estimatedCost = calculateCost(modelName, promptTokens, completionTokens);

    const openInferenceAttributes = {
      "openinference.span.kind": this.mapSpanKind(spanObj.runType),
      "input.value": JSON.stringify(spanObj.inputs || {}),
      "input.mime_type": "application/json",
      "output.value": JSON.stringify(sanitizedOutputs || {}),
      "output.mime_type": "application/json",
      "user.id": combinedMeta.userPseudonym || "usr_anonymous",
      "llm.model_name": modelName,
      "llm.token_count.prompt": promptTokens,
      "llm.token_count.completion": completionTokens,
      "llm.token_count.total": totalTokens,
      "llm.cost_usd": estimatedCost,
      ...combinedMeta
    };

    const otlpSpan = {
      traceId: spanObj.traceId,
      spanId: spanObj.spanId,
      parentSpanId: spanObj.parentSpanId || undefined,
      name: spanObj.name,
      kind: spanObj.parentSpanId ? 1 : 2, // 1 = INTERNAL, 2 = SERVER (root)
      startTimeUnixNano: (BigInt(spanObj.startTimeMs) * 1000000n).toString(),
      endTimeUnixNano: (BigInt(endTimeMs) * 1000000n).toString(),
      attributes: this.buildOtlpAttributes(openInferenceAttributes),
      status: {
        code: 1 // Status.OK
      }
    };

    // Dispatch in the background without awaiting in the caller's thread
    this.exportSpans([otlpSpan]).catch(() => {});
  }

  /**
   * Record failure on span
   */
  async errorSpan(spanObj, error, { outputs = {}, metadata = {}, options = {} } = {}) {
    if (!spanObj || spanObj.isNoop) return;

    const endTimeMs = Date.now();
    const errCategory = categorizeError(error);
    const sanitizedOutputs = filterAllowlistOutputs({ ...outputs, error_category: errCategory }, options);
    const sanitizedMeta = filterAllowlistMetadata({ ...metadata, error_category: errCategory }, null, options);
    const combinedMeta = {
      ...(spanObj.metadata || {}),
      ...sanitizedMeta
    };

    const openInferenceAttributes = {
      "openinference.span.kind": this.mapSpanKind(spanObj.runType),
      "input.value": JSON.stringify(spanObj.inputs || {}),
      "input.mime_type": "application/json",
      "output.value": JSON.stringify(sanitizedOutputs || {}),
      "output.mime_type": "application/json",
      "user.id": combinedMeta.userPseudonym || "usr_anonymous",
      "error.message": errCategory,
      ...combinedMeta
    };

    const otlpSpan = {
      traceId: spanObj.traceId,
      spanId: spanObj.spanId,
      parentSpanId: spanObj.parentSpanId || undefined,
      name: spanObj.name,
      kind: spanObj.parentSpanId ? 1 : 2,
      startTimeUnixNano: (BigInt(spanObj.startTimeMs) * 1000000n).toString(),
      endTimeUnixNano: (BigInt(endTimeMs) * 1000000n).toString(),
      attributes: this.buildOtlpAttributes(openInferenceAttributes),
      status: {
        code: 2, // Status.ERROR
        message: errCategory
      }
    };

    this.exportSpans([otlpSpan]).catch(() => {});
  }
}

const phoenixAdapterInstance = new PhoenixAdapter();

module.exports = {
  PhoenixAdapter,
  phoenixAdapter: phoenixAdapterInstance
};
