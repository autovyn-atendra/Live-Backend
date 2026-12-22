/**
 * AutoVyn ERP AI Assistant — LangSmith & Telemetry Gateway Bridge
 * 
 * Re-routes calls to the Unified Telemetry Manager so both LangSmith
 * and Arize Phoenix are traced seamlessly without duplicate code.
 */

const { telemetryManager } = require("../observability/telemetryManager");
const { langsmithAdapter } = require("../observability/adapters/langsmithAdapter");

module.exports = {
  LangSmithService: langsmithAdapter.constructor,
  langsmithService: telemetryManager
};
