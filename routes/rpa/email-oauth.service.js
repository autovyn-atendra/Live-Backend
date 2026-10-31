/**
 * ==============================================================================
 * AUTOVYN ERP - DEALER EMAIL OAUTH SERVICE
 * ==============================================================================
 * 
 * Implements dealer self-service OAuth 2.0 authorization code flow for:
 *   1. Google Gmail (Delegated Gmail API - gmail.readonly)
 *   2. Microsoft Outlook / Office 365 (Delegated Microsoft Graph - Mail.Read)
 * 
 * Security:
 *   - Signed CSRF state tokens bound to dealer compcode and user.
 *   - Refresh tokens encrypted via AES-256-GCM token vault.
 *   - Never exposes client secrets or tokens to the browser.
 * ==============================================================================
 */

const crypto = require("crypto");
const axios = require("axios");
const tokenVault = require("./email-token-vault");
const rpaModel = require("./rpa.model");

const STATE_SECRET = process.env.SECRET_KEY || "autovyn-oauth-state-secret-2026";

/**
 * Generate a cryptographically signed state parameter
 */
function createSignedState({ compCode, userId, provider }) {
    const payload = {
        compCode: compCode || "devteam",
        userId: userId || "admin",
        provider: provider.toUpperCase(),
        nonce: crypto.randomBytes(16).toString("hex"),
        expiresAt: Date.now() + 15 * 60 * 1000, // 15 mins validity
    };

    const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const hmac = crypto.createHmac("sha256", STATE_SECRET).update(data).digest("base64url");
    return `${data}.${hmac}`;
}

/**
 * Validate and unpack signed state parameter
 */
function verifySignedState(stateToken) {
    if (!stateToken || typeof stateToken !== "string" || !stateToken.includes(".")) {
        throw new Error("[OAUTH-SERVICE] Invalid or missing state parameter.");
    }

    const [data, signature] = stateToken.split(".");
    const expectedSig = crypto.createHmac("sha256", STATE_SECRET).update(data).digest("base64url");

    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
        throw new Error("[OAUTH-SERVICE] State signature verification failed. Potential CSRF.");
    }

    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (Date.now() > payload.expiresAt) {
        throw new Error("[OAUTH-SERVICE] State token has expired. Please re-initiate login.");
    }

    return payload;
}

/**
 * Get OAuth configurations from environment variables
 */
function getOAuthConfig(provider, redirectBaseUrl) {
    const isGoogle = provider.toUpperCase() === "GMAIL";
    const baseUrl = (redirectBaseUrl || process.env.BASE_URL || "http://localhost:5000").replace(/\/$/, "");
    const redirectUri = `${baseUrl}/api/rpa/email/oauth/callback`;

    if (isGoogle) {
        const clientId = process.env.GOOGLE_CLIENT_ID;
        const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
        return {
            provider: "GMAIL",
            clientId,
            clientSecret,
            redirectUri,
            authEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            tokenEndpoint: "https://oauth2.googleapis.com/token",
            profileEndpoint: "https://www.googleapis.com/oauth2/v2/userinfo",
            scopes: [
                "openid",
                "email",
                "profile",
                "https://www.googleapis.com/auth/gmail.readonly",
            ].join(" "),
        };
    } else {
        // Microsoft Graph (common endpoint supports organizational work/school + personal MS accounts)
        const clientId = process.env.MS_CLIENT_ID || process.env.AZURE_CLIENT_ID;
        const clientSecret = process.env.MS_CLIENT_SECRET || process.env.AZURE_CLIENT_SECRET;
        const tenant = process.env.MS_OAUTH_TENANT || "common";

        return {
            provider: "OUTLOOK",
            clientId,
            clientSecret,
            redirectUri,
            authEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
            tokenEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
            profileEndpoint: "https://graph.microsoft.com/v1.0/me",
            scopes: [
                "openid",
                "email",
                "profile",
                "offline_access",
                "Mail.Read",
            ].join(" "),
        };
    }
}

/**
 * Generate authorization URL for dealer self-service
 */
function getAuthorizationUrl(provider, { compCode, userId, redirectBaseUrl }) {
    const config = getOAuthConfig(provider, redirectBaseUrl);

    if (!config.clientId) {
        throw new Error(
            `[OAUTH-SERVICE] Missing Client ID for ${provider}. Please configure ${
                provider.toUpperCase() === "GMAIL" ? "GOOGLE_CLIENT_ID" : "MS_CLIENT_ID"
            } in .env`
        );
    }

    const state = createSignedState({ compCode, userId, provider: config.provider });
    const params = new URLSearchParams({
        client_id: config.clientId,
        response_type: "code",
        redirect_uri: config.redirectUri,
        scope: config.scopes,
        state,
        access_type: "offline", // Required for Google refresh token
        prompt: "consent",      // Guarantees refresh token delivery
    });

    if (config.provider === "OUTLOOK") {
        params.append("response_mode", "query");
    }

    return `${config.authEndpoint}?${params.toString()}`;
}

/**
 * Exchange authorization code for tokens and persist dealer connection
 */
async function handleOAuthCallback({ code, state, redirectBaseUrl }) {
    if (!code) {
        throw new Error("[OAUTH-SERVICE] Authorization code is missing in callback.");
    }

    // 1. Verify CSRF state token
    const statePayload = verifySignedState(state);
    const { compCode, userId, provider } = statePayload;
    const config = getOAuthConfig(provider, redirectBaseUrl);

    // 2. Exchange code for access & refresh tokens
    const tokenParams = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.redirectUri,
        grant_type: "authorization_code",
    });

    let tokenData = null;
    try {
        const resp = await axios.post(config.tokenEndpoint, tokenParams.toString(), {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            timeout: 15000,
        });
        tokenData = resp.data;
    } catch (err) {
        const errorDesc = err.response?.data?.error_description || err.message;
        throw new Error(`[OAUTH-SERVICE] Failed to exchange token with ${provider}: ${errorDesc}`);
    }

    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token;

    if (!refreshToken) {
        console.warn(`[OAUTH-SERVICE] Warning: No refresh_token returned for ${provider}. User may need to re-consent with prompt=consent.`);
    }

    // 3. Fetch user profile / verified email
    let userEmail = null;
    try {
        const profileResp = await axios.get(config.profileEndpoint, {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: 15000,
        });

        if (provider === "GMAIL") {
            userEmail = profileResp.data?.email;
        } else {
            userEmail = profileResp.data?.mail || profileResp.data?.userPrincipalName;
        }
    } catch (profileErr) {
        throw new Error(`[OAUTH-SERVICE] Failed to fetch user email: ${profileErr.message}`);
    }

    if (!userEmail) {
        throw new Error(`[OAUTH-SERVICE] Unable to determine mailbox email address from ${provider} profile.`);
    }

    // 4. Encrypt refresh token using AES-256-GCM vault
    const tokenToStore = refreshToken || accessToken; // Fallback to accessToken if refresh token was previously granted
    const encrypted = tokenVault.encryptSecret(tokenToStore);

    // 5. Test if Gmail mailbox is actually provisioned for this account
    let connectionStatus = "CONNECTED";
    let connectionWarning = null;

    if (provider === "GMAIL") {
        try {
            await axios.get("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
                headers: { Authorization: `Bearer ${accessToken}` },
                timeout: 8000,
            });
        } catch (checkErr) {
            const errData = checkErr.response?.data?.error;
            const errReason = errData?.errors?.[0]?.reason || errData?.status;
            const errMsg = errData?.message || checkErr.message;
            if (checkErr.response?.status === 400 && (errReason === "failedPrecondition" || errMsg.includes("Precondition check failed"))) {
                connectionStatus = "NEEDS_OUTLOOK";
                connectionWarning = `Google account "${userEmail}" does not have an active Gmail mailbox provisioned on Google's servers. Domain MX records route to Microsoft Office 365 (autovyn-com.mail.protection.outlook.com). Please use "Connect Outlook / Office 365" instead of Gmail.`;
                console.warn(`[OAUTH-SERVICE] ⚠️ ${connectionWarning}`);
            }
        }
    }

    // 6. Upsert connection record in dealer database
    const saved = await rpaModel.saveDealerMailbox(
        {
            userId,
            provider,
            mailboxEmail: userEmail,
            encryptedRefreshToken: encrypted.ciphertext,
            tokenIv: encrypted.iv,
            tokenTag: encrypted.tag,
            scope: config.scopes,
            status: connectionStatus,
            expiresAt: tokenData.expires_in ? new Date(Date.now() + tokenData.expires_in * 1000) : null,
        },
        compCode
    );

    console.log(`[OAUTH-SERVICE] ✅ Dealer ${compCode} saved ${provider} mailbox: ${userEmail} (Status: ${connectionStatus})`);

    return {
        success: true,
        connectionId: saved.Connection_Id,
        compCode,
        provider,
        mailboxEmail: userEmail,
        status: connectionStatus,
        warning: connectionWarning,
    };
}

/**
 * Acquire fresh short-lived access token using encrypted refresh token
 */
async function getFreshAccessToken(mailboxRecord, redirectBaseUrl) {
    if (!mailboxRecord) {
        throw new Error("[OAUTH-SERVICE] Mailbox record is null or undefined.");
    }

    const { Provider, Encrypted_Refresh_Token, Token_Iv, Token_Tag, Comp_Code, Connection_Id } = mailboxRecord;
    const config = getOAuthConfig(Provider, redirectBaseUrl);

    // Decrypt refresh token
    const refreshToken = tokenVault.decryptSecret(Encrypted_Refresh_Token, Token_Iv, Token_Tag);

    const tokenParams = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
    });

    try {
        const resp = await axios.post(config.tokenEndpoint, tokenParams.toString(), {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            timeout: 15000,
        });

        const data = resp.data;
        const newAccessToken = data.access_token;

        // If provider rotates refresh token (common in OAuth 2.0), update vault
        if (data.refresh_token && data.refresh_token !== refreshToken) {
            const reEncrypted = tokenVault.encryptSecret(data.refresh_token);
            await rpaModel.saveDealerMailbox(
                {
                    userId: mailboxRecord.User_Id,
                    provider: Provider,
                    mailboxEmail: mailboxRecord.Mailbox_Email,
                    encryptedRefreshToken: reEncrypted.ciphertext,
                    tokenIv: reEncrypted.iv,
                    tokenTag: reEncrypted.tag,
                    status: "CONNECTED",
                },
                Comp_Code
            );
        }

        return newAccessToken;
    } catch (err) {
        const errorDesc = err.response?.data?.error_description || err.message;
        // If token has been revoked by user or expired, mark connection
        if (err.response?.status === 400 || err.response?.status === 401) {
            await rpaModel.updateDealerMailboxStatus(Connection_Id, "EXPIRED", Comp_Code);
        }
        throw new Error(`[OAUTH-SERVICE] Token refresh failed for ${mailboxRecord.Mailbox_Email}: ${errorDesc}`);
    }
}

module.exports = {
    getOAuthConfig,
    getAuthorizationUrl,
    handleOAuthCallback,
    getFreshAccessToken,
};
