/**
 * AutoVyn ERP AI Assistant — Common Trace Context & Cost Telemetry
 * 
 * Standardized data models conforming to W3C TraceContext and OpenInference.
 */

const crypto = require("crypto");

/**
 * Generate 32-character hex traceId (16 bytes, W3C standard)
 */
const generateTraceId = () => {
  return crypto.randomBytes(16).toString("hex");
};

/**
 * Generate 16-character hex spanId (8 bytes, W3C standard)
 */
const generateSpanId = () => {
  return crypto.randomBytes(8).toString("hex");
};

/**
 * Pricing rates per 1,000,000 tokens (USD)
 */
const MODEL_PRICING = {
  "gpt-4o-mini": { inputRate: 0.150, outputRate: 0.600 },
  "gpt-4o": { inputRate: 2.500, outputRate: 10.000 },
  "gpt-4-turbo": { inputRate: 10.000, outputRate: 30.000 },
  "text-embedding-3-small": { inputRate: 0.020, outputRate: 0.000 },
  "text-embedding-3-large": { inputRate: 0.130, outputRate: 0.000 },
  default: { inputRate: 0.150, outputRate: 0.600 }
};

/**
 * Calculate estimated cost in USD based on model and token counts
 */
const calculateCost = (modelName, promptTokens = 0, completionTokens = 0) => {
  const normModel = String(modelName || "").toLowerCase().trim();
  const pricing = MODEL_PRICING[normModel] || MODEL_PRICING.default;
  const inputCost = (Number(promptTokens || 0) / 1000000) * pricing.inputRate;
  const outputCost = (Number(completionTokens || 0) / 1000000) * pricing.outputRate;
  return Number((inputCost + outputCost).toFixed(7));
};

module.exports = {
  generateTraceId,
  generateSpanId,
  calculateCost,
  MODEL_PRICING
};

