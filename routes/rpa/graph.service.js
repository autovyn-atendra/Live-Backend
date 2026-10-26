const axios = require("axios");

// In-memory token cache
let cachedToken = null;
let tokenExpiresAt = 0;

/**
 * Read and validate Microsoft Graph configuration
 */
function getGraphConfig() {
    const tenantId = process.env.MS_TENANT_ID;
    const clientId = process.env.MS_CLIENT_ID;
    const clientSecret = process.env.MS_CLIENT_SECRET;
    const mailbox = process.env.MS_MAILBOX;

    return {
        tenantId,
        clientId,
        clientSecret,
        mailbox,
        senderFilter: process.env.MS_SENDER_FILTER || "",
        subjectFilter: process.env.MS_SUBJECT_FILTER || "",
        unreadOnly: process.env.MS_UNREAD_ONLY !== "false",
        markAsReadOnSuccess: process.env.MS_MARK_AS_READ !== "false",
        processedCategory: process.env.MS_PROCESSED_CATEGORY || "RPA_PROCESSED",
    };
}

/**
 * Check if Microsoft Graph credentials are configured
 */
function isConfigured() {
    const { tenantId, clientId, clientSecret, mailbox } = getGraphConfig();
    return Boolean(tenantId && clientId && clientSecret && mailbox);
}

/**
 * Get an OAuth2 access token using client credentials flow
 */
async function getAccessToken() {
    const { tenantId, clientId, clientSecret } = getGraphConfig();

    if (!tenantId || !clientId || !clientSecret) {
        throw new Error("[GRAPH-SERVICE] Missing MS_TENANT_ID, MS_CLIENT_ID, or MS_CLIENT_SECRET in environment.");
    }

    const now = Date.now();
    // Return cached token if valid for at least 5 more minutes
    if (cachedToken && tokenExpiresAt > now + 300 * 1000) {
        return cachedToken;
    }

    const tokenEndpoint = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
    const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://graph.microsoft.com/.default",
        grant_type: "client_credentials",
    });

    try {
        const response = await axios.post(tokenEndpoint, params.toString(), {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            timeout: 15000,
        });

        const data = response.data;
        cachedToken = data.access_token;
        const expiresInMs = (data.expires_in || 3600) * 1000;
        tokenExpiresAt = now + expiresInMs;

        return cachedToken;
    } catch (err) {
        const errorDesc = err.response?.data?.error_description || err.message;
        throw new Error(`[GRAPH-SERVICE] Failed to acquire access token: ${errorDesc}`);
    }
}

/**
 * Generic Graph API request wrapper with rate limit & retry handling
 */
async function callGraphApi(endpoint, options = {}, retries = 2) {
    const token = await getAccessToken();
    const url = endpoint.startsWith("https://") ? endpoint : `https://graph.microsoft.com/v1.0/${endpoint.replace(/^\//, "")}`;

    try {
        const response = await axios({
            url,
            method: options.method || "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/json",
                ...options.headers,
            },
            data: options.data,
            params: options.params,
            timeout: options.timeout || 30000,
        });

        return response.data;
    } catch (err) {
        // Handle HTTP 429 Too Many Requests
        if (err.response?.status === 429 && retries > 0) {
            const retryAfterSec = parseInt(err.response.headers["retry-after"], 10) || 5;
            console.warn(`[GRAPH-SERVICE] 429 Rate limited. Retrying after ${retryAfterSec}s...`);
            await new Promise((r) => setTimeout(r, retryAfterSec * 1000));
            return callGraphApi(endpoint, options, retries - 1);
        }

        const graphError = err.response?.data?.error?.message || err.message;
        throw new Error(`[GRAPH-SERVICE] Graph API Error (${options.method || "GET"} ${endpoint}): ${graphError}`);
    }
}

/**
 * Fetch eligible messages from the target mailbox
 */
async function fetchEligibleMessages() {
    const config = getGraphConfig();
    if (!config.mailbox) {
        throw new Error("[GRAPH-SERVICE] MS_MAILBOX environment variable is not configured.");
    }

    const filterParts = ["hasAttachments eq true"];

    if (config.unreadOnly) {
        filterParts.push("isRead eq false");
    }

    const queryParams = {
        $filter: filterParts.join(" and "),
        $select: "id,subject,from,hasAttachments,receivedDateTime,isRead,categories",
        $top: 25,
        $orderby: "receivedDateTime asc",
    };

    const endpoint = `users/${encodeURIComponent(config.mailbox)}/messages`;
    const response = await callGraphApi(endpoint, { params: queryParams });
    const messages = response.value || [];

    // Local in-memory filtering for sender and subject (OData can be restrictive on sender fields)
    return messages.filter((msg) => {
        const sender = msg.from?.emailAddress?.address?.toLowerCase() || "";
        const subject = msg.subject || "";

        // Check sender filter
        if (config.senderFilter) {
            const allowedSenders = config.senderFilter.split(",").map((s) => s.trim().toLowerCase());
            if (!allowedSenders.some((allowed) => sender.includes(allowed))) {
                return false;
            }
        }

        // Check subject filter
        if (config.subjectFilter) {
            const allowedSubjects = config.subjectFilter.split(",").map((s) => s.trim().toLowerCase());
            if (!allowedSubjects.some((allowed) => subject.toLowerCase().includes(allowed))) {
                return false;
            }
        }

        return true;
    });
}

/**
 * Retrieve attachments for a specific message and filter for .xlsx files
 */
async function getMessageExcelAttachments(messageId) {
    const config = getGraphConfig();
    const endpoint = `users/${encodeURIComponent(config.mailbox)}/messages/${messageId}/attachments`;
    const response = await callGraphApi(endpoint);
    const attachments = response.value || [];

    const excelAttachments = [];

    for (const att of attachments) {
        // Must be a file attachment and have .xlsx extension
        if (att["@odata.type"] === "#microsoft.graph.fileAttachment" && att.name && att.name.toLowerCase().endsWith(".xlsx")) {
            if (!att.contentBytes) {
                continue;
            }
            const buffer = Buffer.from(att.contentBytes, "base64");
            excelAttachments.push({
                attachmentId: att.id,
                name: att.name,
                contentType: att.contentType,
                size: att.size || buffer.length,
                buffer,
            });
        }
    }

    return excelAttachments;
}

/**
 * Mark message as processed according to configured policy (only on success)
 */
async function markEmailAsProcessed(messageId) {
    const config = getGraphConfig();
    const endpoint = `users/${encodeURIComponent(config.mailbox)}/messages/${messageId}`;

    const patchData = {};

    if (config.markAsReadOnSuccess) {
        patchData.isRead = true;
    }

    if (config.processedCategory) {
        try {
            // Retrieve existing categories first
            const msg = await callGraphApi(endpoint, { params: { $select: "categories" } });
            const categories = Array.isArray(msg.categories) ? [...msg.categories] : [];
            if (!categories.includes(config.processedCategory)) {
                categories.push(config.processedCategory);
                patchData.categories = categories;
            }
        } catch (_) {
            // Fallback to setting category directly
            patchData.categories = [config.processedCategory];
        }
    }

    if (Object.keys(patchData).length > 0) {
        await callGraphApi(endpoint, {
            method: "PATCH",
            data: patchData,
            headers: { "Content-Type": "application/json" },
        });
    }

    return true;
}

/**
 * Test Microsoft Graph connectivity and permissions
 */
async function testConnection() {
    if (!isConfigured()) {
        return {
            configured: false,
            message: "Microsoft Graph is not configured. Missing one or more required environment variables (MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_MAILBOX).",
        };
    }

    try {
        const config = getGraphConfig();
        const endpoint = `users/${encodeURIComponent(config.mailbox)}/mailFolders/Inbox`;
        const data = await callGraphApi(endpoint);

        return {
            configured: true,
            connected: true,
            mailbox: config.mailbox,
            folderName: data.displayName,
            totalItemCount: data.totalItemCount,
            unreadItemCount: data.unreadItemCount,
        };
    } catch (err) {
        return {
            configured: true,
            connected: false,
            error: err.message,
        };
    }
}

module.exports = {
    getGraphConfig,
    isConfigured,
    getAccessToken,
    fetchEligibleMessages,
    getMessageExcelAttachments,
    markEmailAsProcessed,
    testConnection,
};
