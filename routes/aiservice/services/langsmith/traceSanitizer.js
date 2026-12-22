/**
 * AutoVyn ERP AI Assistant — LangSmith Trace Sanitizer (Bridge)
 * 
 * Re-exports the centralized trace sanitizer to maintain exact parity
 * between LangSmith and Arize Phoenix and prevent divergence.
 */

module.exports = require("../observability/traceSanitizer");
