"use strict";

const MAX_BUCKET_ENTRIES = 10000;

function getClientIp(req) {
  const fwd = req?.headers?.["x-forwarded-for"];
  if (fwd) {
    const first = String(fwd).split(",")[0].trim();
    if (first) return first;
  }
  return String(req?.ip || req?.socket?.remoteAddress || "unknown");
}

function defaultUserOrIpKey(req) {
  const userCtx = req?.aiUserContext;
  if (userCtx?.authenticated) {
    const comp = userCtx.compcode || "UNK";
    const id = userCtx.numericUserId || userCtx.userCode || "USER";
    return `user:${comp}:${id}`;
  }
  return `ip:${getClientIp(req)}`;
}

/**
 * Create a bounded-memory Express sliding/fixed-window rate limiter.
 */
function createRateLimiter(options = {}) {
  const windowMs = Math.max(1000, Number(options.windowMs) || 60000);
  const max = Math.max(1, Number(options.max) || 60);
  const name = String(options.name || "default");
  const message = String(options.message || "Too many requests. Please slow down and try again shortly.");
  const keyGenerator = typeof options.keyGenerator === "function" ? options.keyGenerator : defaultUserOrIpKey;

  const buckets = new Map();

  // Periodic background sweep to prevent unbounded memory growth
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, Math.max(30000, windowMs));
  if (sweepTimer.unref) sweepTimer.unref();

  const middleware = (req, res, next) => {
    const now = Date.now();
    const rawKey = `${name}:${String(keyGenerator(req) || "anonymous")}`;

    let entry = buckets.get(rawKey);
    if (!entry || entry.resetAt <= now) {
      if (!entry && buckets.size >= MAX_BUCKET_ENTRIES) {
        // Evict oldest key first (FIFO on Map insertion order)
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(rawKey, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(resetSeconds));

    if (entry.count > max) {
      res.setHeader("Retry-After", String(resetSeconds));
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds: resetSeconds,
      });
    }

    return next();
  };

  middleware._buckets = buckets;
  middleware._reset = () => buckets.clear();
  return middleware;
}

const windowMs = Number(process.env.AI_RATE_LIMIT_WINDOW_MS || 60000);

const publicLivenessRateLimiter = createRateLimiter({
  name: "ai_public_status",
  windowMs,
  max: Number(process.env.AI_PUBLIC_RATE_LIMIT_MAX || 30),
  keyGenerator: (req) => `ip:${getClientIp(req)}`,
  message: "Too many status requests from this IP.",
});

const aiGeneralRateLimiter = createRateLimiter({
  name: "ai_general",
  windowMs,
  max: Number(process.env.AI_RATE_LIMIT_MAX || 60),
  keyGenerator: defaultUserOrIpKey,
  message: "AI API rate limit exceeded. Please try again shortly.",
});

const aiExpensiveRateLimiter = createRateLimiter({
  name: "ai_expensive",
  windowMs,
  max: Number(process.env.AI_EXPENSIVE_RATE_LIMIT_MAX || 20),
  keyGenerator: defaultUserOrIpKey,
  message: "Rate limit exceeded for expensive AI SQL/LLM operations.",
});

module.exports = {
  createRateLimiter,
  publicLivenessRateLimiter,
  aiGeneralRateLimiter,
  aiExpensiveRateLimiter,
};

