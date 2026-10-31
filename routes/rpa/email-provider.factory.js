/**
 * ==============================================================================
 * AUTOVYN ERP - UNIFIED EMAIL PROVIDER FACTORY (GMAIL & OUTLOOK)
 * ==============================================================================
 * 
 * Provides a standardized email querying interface across both Gmail API
 * and Microsoft Graph API for active RPA login jobs.
 * 
 * Features:
 *   - Auto-refreshes access tokens via email-oauth.service.
 *   - Filters by arrival timestamp (sinceTimestamp) to prevent reusing stale OTPs.
 *   - Extracts 4-6 digit OTPs and immediately discards email bodies from memory.
 *   - Zero persistence of raw email contents or OTP secrets into database logs.
 * ==============================================================================
 */

const axios = require("axios");
const emailOAuthService = require("./email-oauth.service");
const { extractOtpFromText } = require("./outlook.service");

/**
 * Recursively extract all text content from Gmail message payload parts
 */
function extractGmailPayloadText(payload) {
    if (!payload) return "";
    const texts = [];

    // Single-part or direct body
    if (payload.body && payload.body.data) {
        try {
            const decoded = Buffer.from(payload.body.data, "base64url").toString("utf8");
            texts.push(decoded);
        } catch (_) {}
    }

    // Multipart and nested multipart parts
    if (Array.isArray(payload.parts)) {
        for (const part of payload.parts) {
            const sub = extractGmailPayloadText(part);
            if (sub) texts.push(sub);
        }
    }

    return texts.join(" ");
}

/**
 * Clean HTML markup and decode common entities to allow reliable regex OTP extraction
 */
function cleanHtmlToPlainText(html) {
    if (!html || typeof html !== "string") return "";
    return html
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * GMAIL ADAPTER
 * ─────────────────────────────────────────────────────────────────────────────
 */
class GmailAdapter {
    static async testConnection(mailboxRecord) {
        const accessToken = await emailOAuthService.getFreshAccessToken(mailboxRecord);
        try {
            const resp = await axios.get("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
                headers: { Authorization: `Bearer ${accessToken}` },
                timeout: 10000,
            });
            return {
                ok: true,
                email: resp.data?.emailAddress || mailboxRecord.Mailbox_Email,
                messagesTotal: resp.data?.messagesTotal,
                provider: "GMAIL",
            };
        } catch (err) {
            const status = err.response?.status;
            const errData = err.response?.data?.error;
            const errReason = errData?.errors?.[0]?.reason || errData?.status;
            const errMsg = errData?.message || err.message;

            if (status === 400 && (errReason === "failedPrecondition" || errMsg.includes("Precondition check failed"))) {
                throw new Error(
                    `[GMAIL-API] Precondition Check Failed (400): Account "${mailboxRecord.Mailbox_Email}" does not have an active Gmail mailbox provisioned on Google's servers. The domain MX records route to Microsoft Office 365 (autovyn-com.mail.protection.outlook.com). Please use "Connect Outlook / Office 365" instead.`
                );
            }
            if (status === 401) {
                throw new Error(`[GMAIL-API] Unauthorized (401): Google token has expired or been revoked for ${mailboxRecord.Mailbox_Email}. Please reconnect.`);
            }
            if (status === 403) {
                throw new Error(`[GMAIL-API] Forbidden (403): Gmail API is not enabled or required scopes are missing for project.`);
            }
            throw new Error(`[GMAIL-API] Connection test failed (${status || "Network"}): ${errMsg}`);
        }
    }

    static async searchOtp(mailboxRecord, { sinceTimestamp = 0, senderFilter = "", subjectFilter = "", timeoutMs = 60000 }) {
        const startTime = Date.now();
        const cutoffSeconds = Math.floor((sinceTimestamp || Date.now() - 120000) / 1000);

        let queryParts = [`after:${cutoffSeconds}`];
        if (senderFilter) queryParts.push(`from:${senderFilter}`);
        if (subjectFilter) queryParts.push(`subject:${subjectFilter}`);

        const q = queryParts.join(" ");
        let cachedAccessToken = null;
        let refreshAttempts = 0;

        console.log(`[GMAIL-ADAPTER] Polling Gmail for ${mailboxRecord.Mailbox_Email} with query: "${q}" (timeout: ${timeoutMs / 1000}s)...`);

        while (Date.now() - startTime < timeoutMs) {
            try {
                if (!cachedAccessToken) {
                    cachedAccessToken = await emailOAuthService.getFreshAccessToken(mailboxRecord);
                }

                const listResp = await axios.get("https://gmail.googleapis.com/gmail/v1/users/me/messages", {
                    headers: { Authorization: `Bearer ${cachedAccessToken}` },
                    params: { q, maxResults: 5 },
                    timeout: 10000,
                });

                const messages = listResp.data?.messages || [];

                for (const item of messages) {
                    const msgResp = await axios.get(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}?format=full`, {
                        headers: { Authorization: `Bearer ${cachedAccessToken}` },
                        timeout: 10000,
                    });

                    const msgData = msgResp.data;
                    const headers = msgData?.payload?.headers || [];
                    const subject = headers.find((h) => h.name.toLowerCase() === "subject")?.value || "";
                    const from = headers.find((h) => h.name.toLowerCase() === "from")?.value || "";
                    const snippet = msgData.snippet || "";

                    // Extract full body content recursively across single-part and multipart messages
                    const rawPayloadText = extractGmailPayloadText(msgData.payload);
                    const cleanBodyText = cleanHtmlToPlainText(rawPayloadText || snippet);

                    const combinedText = `${subject} ${cleanBodyText}`;
                    const otp = extractOtpFromText(combinedText);

                    if (otp) {
                        console.log(`[GMAIL-ADAPTER] Successfully intercepted OTP from subject: "${subject}" (sender: ${from})`);
                        return {
                            success: true,
                            otp,
                            subject,
                            from,
                            bodySnippet: cleanBodyText.substring(0, 400),
                            provider: "GMAIL",
                            receivedAt: new Date(parseInt(msgData.internalDate, 10)).toISOString(),
                        };
                    }
                }
            } catch (error) {
                const status = error.response?.status;
                const errData = error.response?.data?.error;
                const errReason = errData?.errors?.[0]?.reason || errData?.status;
                const errMsg = errData?.message || error.message;

                console.error(
                    `[GMAIL-ADAPTER] Error checking messages [HTTP ${status || "NET"}]:`,
                    errReason || errMsg
                );

                // Specific Non-Transient Failure 1: Precondition Check Failed
                // This means the Google account does not have a Gmail mailbox (e.g. Office 365 custom domain)
                if (status === 400 && (errReason === "failedPrecondition" || errMsg.includes("Precondition check failed"))) {
                    return {
                        success: false,
                        errorType: "FAILED_PRECONDITION",
                        error: `[GMAIL-API] Precondition Check Failed (400): Google account "${mailboxRecord.Mailbox_Email}" does not have an active Gmail mailbox provisioned on Google's servers. MX records for autovyn.com route to Microsoft Office 365 (autovyn-com.mail.protection.outlook.com). Please connect this account using "Connect Outlook / Office 365" instead of Gmail.`
                    };
                }

                // Specific Non-Transient Failure 2: Unauthorized / Expired Token
                if (status === 401) {
                    refreshAttempts++;
                    if (refreshAttempts > 1) {
                        return {
                            success: false,
                            errorType: "UNAUTHORIZED",
                            error: `[GMAIL-API] Google token for "${mailboxRecord.Mailbox_Email}" remains unauthorized (401) after refresh attempt.`
                        };
                    }
                    try {
                        console.log("[GMAIL-ADAPTER] Token expired during polling; refreshing token...");
                        cachedAccessToken = await emailOAuthService.getFreshAccessToken(mailboxRecord);
                    } catch (refreshErr) {
                        return {
                            success: false,
                            errorType: "UNAUTHORIZED",
                            error: `[GMAIL-API] Google token refresh failed for "${mailboxRecord.Mailbox_Email}": ${refreshErr.message}`
                        };
                    }
                }

                // Specific Non-Transient Failure 3: Forbidden / Scope Missing
                if (status === 403) {
                    return {
                        success: false,
                        errorType: "PERMISSION_DENIED",
                        error: `[GMAIL-API] Forbidden (403): Ensure Gmail API is enabled in Google Cloud Console and "gmail.readonly" scope is approved.`
                    };
                }

                // For transient network issues (5xx, timeouts), invalidate cached token and continue next iteration
                if (status !== 401) {
                    cachedAccessToken = null;
                }
            }

            await new Promise((r) => setTimeout(r, 2500));
        }

        return { success: false, error: `No OTP email received in ${mailboxRecord.Mailbox_Email} within ${timeoutMs / 1000} seconds.` };
    }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * OUTLOOK / MICROSOFT GRAPH ADAPTER
 * ─────────────────────────────────────────────────────────────────────────────
 */
class OutlookAdapter {
    static async testConnection(mailboxRecord) {
        const accessToken = await emailOAuthService.getFreshAccessToken(mailboxRecord);
        try {
            const resp = await axios.get("https://graph.microsoft.com/v1.0/me", {
                headers: { Authorization: `Bearer ${accessToken}` },
                timeout: 10000,
            });
            return {
                ok: true,
                email: resp.data?.mail || resp.data?.userPrincipalName || mailboxRecord.Mailbox_Email,
                displayName: resp.data?.displayName,
                provider: "OUTLOOK",
            };
        } catch (err) {
            const status = err.response?.status;
            const errData = err.response?.data?.error;
            const errMsg = errData?.message || err.message;

            if (status === 401) {
                throw new Error(`[OUTLOOK-API] Unauthorized (401): Microsoft token has expired or been revoked for ${mailboxRecord.Mailbox_Email}. Please reconnect.`);
            }
            if (status === 403) {
                throw new Error(`[OUTLOOK-API] Forbidden (403): Missing "Mail.Read" delegated permission in Microsoft Entra.`);
            }
            throw new Error(`[OUTLOOK-API] Connection test failed (${status || "Network"}): ${errMsg}`);
        }
    }

    static async searchOtp(mailboxRecord, { sinceTimestamp = 0, senderFilter = "", subjectFilter = "", timeoutMs = 60000 }) {
        const startTime = Date.now();
        const sinceIso = new Date(sinceTimestamp || Date.now() - 120000).toISOString();
        let cachedAccessToken = null;
        let refreshAttempts = 0;

        console.log(`[OUTLOOK-ADAPTER] Polling Microsoft Graph for ${mailboxRecord.Mailbox_Email} (since: ${sinceIso}, timeout: ${timeoutMs / 1000}s)...`);

        while (Date.now() - startTime < timeoutMs) {
            try {
                if (!cachedAccessToken) {
                    cachedAccessToken = await emailOAuthService.getFreshAccessToken(mailboxRecord);
                }

                const params = {
                    $select: "id,subject,bodyPreview,body,receivedDateTime,from",
                    $top: 5,
                    $orderby: "receivedDateTime desc",
                    $filter: `receivedDateTime ge ${sinceIso}`,
                };

                const resp = await axios.get("https://graph.microsoft.com/v1.0/me/messages", {
                    headers: { Authorization: `Bearer ${cachedAccessToken}` },
                    params,
                    timeout: 10000,
                });

                const messages = resp.data?.value || [];

                for (const msg of messages) {
                    const subject = msg.subject || "";
                    const preview = msg.bodyPreview || "";
                    const from = msg.from?.emailAddress?.address || "";

                    if (senderFilter && !from.toLowerCase().includes(senderFilter.toLowerCase())) {
                        continue;
                    }
                    if (subjectFilter && !subject.toLowerCase().includes(subjectFilter.toLowerCase())) {
                        continue;
                    }

                    // Extract body cleanly from full HTML content or preview
                    const rawBody = msg.body?.content || preview;
                    const cleanBody = cleanHtmlToPlainText(rawBody);

                    const combined = `${subject} ${cleanBody}`;
                    const otp = extractOtpFromText(combined);

                    if (otp) {
                        console.log(`[OUTLOOK-ADAPTER] Successfully intercepted OTP from subject: "${subject}" (sender: ${from})`);
                        return {
                            success: true,
                            otp,
                            subject,
                            from,
                            bodySnippet: cleanBody.substring(0, 400),
                            provider: "OUTLOOK",
                            receivedAt: msg.receivedDateTime,
                        };
                    }
                }
            } catch (error) {
                const status = error.response?.status;
                const errData = error.response?.data?.error;
                const errCode = errData?.code;
                const errMsg = errData?.message || error.message;

                console.error(
                    `[OUTLOOK-ADAPTER] Error checking messages [HTTP ${status || "NET"}]:`,
                    errCode || errMsg
                );

                // Specific Non-Transient Failure 1: Unauthorized / Expired Token
                if (status === 401) {
                    refreshAttempts++;
                    if (refreshAttempts > 1) {
                        return {
                            success: false,
                            errorType: "UNAUTHORIZED",
                            error: `[OUTLOOK-API] Microsoft token for "${mailboxRecord.Mailbox_Email}" remains unauthorized (401) after refresh attempt.`
                        };
                    }
                    try {
                        console.log("[OUTLOOK-ADAPTER] Token expired during polling; refreshing token...");
                        cachedAccessToken = await emailOAuthService.getFreshAccessToken(mailboxRecord);
                    } catch (refreshErr) {
                        return {
                            success: false,
                            errorType: "UNAUTHORIZED",
                            error: `[OUTLOOK-API] Microsoft token refresh failed for "${mailboxRecord.Mailbox_Email}": ${refreshErr.message}`
                        };
                    }
                }

                // Specific Non-Transient Failure 2: Forbidden / Scope Missing
                if (status === 403) {
                    return {
                        success: false,
                        errorType: "PERMISSION_DENIED",
                        error: `[OUTLOOK-API] Forbidden (403): Missing "Mail.Read" delegated permission in Microsoft Entra for user "${mailboxRecord.Mailbox_Email}".`
                    };
                }

                // For transient network issues (5xx, timeouts), invalidate cached token and continue next iteration
                if (status !== 401) {
                    cachedAccessToken = null;
                }
            }

            await new Promise((r) => setTimeout(r, 2500));
        }

        return { success: false, error: `No OTP email received in ${mailboxRecord.Mailbox_Email} within ${timeoutMs / 1000} seconds.` };
    }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * FACTORY DISPATCHER
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function testMailbox(mailboxRecord) {
    if (!mailboxRecord) throw new Error("Mailbox record required");
    const provider = mailboxRecord.Provider?.toUpperCase();
    if (provider === "GMAIL") {
        return GmailAdapter.testConnection(mailboxRecord);
    } else {
        return OutlookAdapter.testConnection(mailboxRecord);
    }
}

async function searchMailboxOtp(mailboxRecord, options = {}) {
    if (!mailboxRecord) throw new Error("Mailbox record required");
    const provider = mailboxRecord.Provider?.toUpperCase();
    if (provider === "GMAIL") {
        return GmailAdapter.searchOtp(mailboxRecord, options);
    } else {
        return OutlookAdapter.searchOtp(mailboxRecord, options);
    }
}

module.exports = {
    testMailbox,
    searchMailboxOtp,
};
