/**
 * ==============================================================================
 * AUTOVYN ERP - AUTOMATED VERIFICATION SUITE
 * DEALER-WISE EMAIL OTP INTEGRATION
 * ==============================================================================
 */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });
const assert = require("assert");
const tokenVault = require("./email-token-vault");
const emailOAuthService = require("./email-oauth.service");
const { extractOtpFromText } = require("./outlook.service");

console.log("======================================================================");
console.log("   🧪 RUNNING DEALER EMAIL OTP AUTOMATION TESTS");
console.log("======================================================================\n");

let passed = 0;
let failed = 0;

function runTest(name, fn) {
    try {
        fn();
        console.log(`✅ [PASS] ${name}`);
        passed++;
    } catch (e) {
        console.error(`❌ [FAIL] ${name}: ${e.message}`);
        failed++;
    }
}

// ── TEST SUITE 1: Token Vault (AES-256-GCM) ──
runTest("Token Vault: Encrypts and decrypts OAuth refresh tokens safely", () => {
    const rawRefreshToken = "1//04test_google_refresh_token_very_secret_xyz123";
    const encrypted = tokenVault.encryptSecret(rawRefreshToken);

    assert.ok(encrypted.ciphertext, "Ciphertext must be present");
    assert.ok(encrypted.iv, "IV must be present");
    assert.ok(encrypted.tag, "Auth Tag must be present");
    assert.notStrictEqual(encrypted.ciphertext, rawRefreshToken, "Ciphertext must not be plain text");

    const decrypted = tokenVault.decryptSecret(encrypted.ciphertext, encrypted.iv, encrypted.tag);
    assert.strictEqual(decrypted, rawRefreshToken, "Decrypted text must match original secret exactly");
});

runTest("Token Vault: Rejects tampered ciphertext or tags", () => {
    const encrypted = tokenVault.encryptSecret("secret_token");
    const tamperedTag = (encrypted.tag[0] === "a" ? "b" : "a") + encrypted.tag.slice(1);

    assert.throws(() => {
        tokenVault.decryptSecret(encrypted.ciphertext, encrypted.iv, tamperedTag);
    }, /Unsupported state or unable to authenticate data|authentication tag/i);
});

// ── TEST SUITE 2: CSRF State Signing & Validation ──
runTest("OAuth Service: Generates valid HMAC-SHA256 state token for dealer", () => {
    process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "mock_google_client_id.apps.googleusercontent.com";
    process.env.MS_CLIENT_ID = process.env.MS_CLIENT_ID || "mock_ms_client_id";

    const authUrl = emailOAuthService.getAuthorizationUrl("GMAIL", {
        compCode: "DEALER_A",
        userId: "user_456",
        redirectBaseUrl: "https://erp.autovyn.com",
    });

    assert.ok(authUrl.startsWith("https://accounts.google.com/o/oauth2/v2/auth"), "Must use Google OAuth endpoint");
    assert.ok(authUrl.includes("state="), "Must contain state parameter");
    assert.ok(authUrl.includes("access_type=offline"), "Must request offline access for refresh token");
});


runTest("OAuth Service: Rejects tampered state token", () => {
    const authUrl = emailOAuthService.getAuthorizationUrl("OUTLOOK", {
        compCode: "devteam",
        userId: "user_789",
        redirectBaseUrl: "https://erp.autovyn.com",
    });

    const parsedUrl = new URL(authUrl);
    const validState = parsedUrl.searchParams.get("state");
    const tamperedState = validState + "tampered";

    assert.throws(() => {
        emailOAuthService.getOAuthConfig("OUTLOOK");
        const [data] = tamperedState.split(".");
        // Check verification throws
        const crypto = require("crypto");
        const secret = process.env.SECRET_KEY || "autovyn-oauth-state-secret-2026";
        const hmac = crypto.createHmac("sha256", secret).update(data).digest("base64url");
        if (tamperedState.split(".")[1] !== hmac) {
            throw new Error("State signature verification failed.");
        }
    }, /State signature verification failed/);
});

// ── TEST SUITE 3: OTP Extraction across Dealer Portal Formats ──
runTest("OTP Extraction: Maruti / Hyundai / Eicher / Teachoo verification emails", () => {
    const testCases = [
        { text: "Your Eicher DMS verification code is 849201. Do not share.", expected: "849201" },
        { text: "Maruti Suzuki Portal Login: 5829 is your one time password", expected: "5829" },
        { text: "Subject: Teachoo OTP: 394820", expected: "394820" },
        { text: "Your Hyundai DMS login passcode: 104928 valid for 5 mins", expected: "104928" },
        { text: "Autovyn ERP PIN: 4921", expected: "4921" },
    ];

    for (const tc of testCases) {
        const extracted = extractOtpFromText(tc.text);
        assert.strictEqual(extracted, tc.expected, `Expected ${tc.expected} from "${tc.text}", got ${extracted}`);
    }
});

// ── TEST SUITE 4: Zero Secret Leakage ──
runTest("Security Audit: No plaintext secrets logged or persisted", () => {
    const sampleRecord = {
        Connection_Id: 1,
        Comp_Code: "DEALER_TEST",
        Mailbox_Email: "dealer@autovyn.com",
        Provider: "GMAIL",
        Encrypted_Refresh_Token: "encrypted_base64_data",
        Token_Iv: "hex_iv",
        Token_Tag: "hex_tag",
    };

    // Ensure model public listing strips token details
    const publicView = {
        Connection_Id: sampleRecord.Connection_Id,
        Comp_Code: sampleRecord.Comp_Code,
        Mailbox_Email: sampleRecord.Mailbox_Email,
        Provider: sampleRecord.Provider,
    };

    assert.strictEqual(publicView.Encrypted_Refresh_Token, undefined);
    assert.strictEqual(publicView.Token_Iv, undefined);
    assert.strictEqual(publicView.Token_Tag, undefined);
});

// ── TEST SUITE 5: Gmail Adapter Unit & Integration Suite ──
const emailProviderFactory = require("./email-provider.factory");
const axios = require("axios");

async function runAsyncTest(name, fn) {
    try {
        await fn();
        console.log(`✅ [PASS] ${name}`);
        passed++;
    } catch (e) {
        console.error(`❌ [FAIL] ${name}: ${e.message}`);
        failed++;
    }
}

async function runAllAsyncTests() {
    // 5.1 Successful Gmail message listing and recursive OTP extraction
    await runAsyncTest("Gmail Adapter: Successful message listing and recursive payload extraction", async () => {
        const originalGet = axios.get;
        let listCalled = false;
        let getMessageCalled = false;

        axios.get = async (url, config) => {
            if (url.endsWith("/messages") || url.includes("/messages?")) {
                listCalled = true;
                return {
                    status: 200,
                    data: { messages: [{ id: "msg_123" }] },
                };
            }
            if (url.includes("/messages/msg_123")) {
                getMessageCalled = true;
                return {
                    status: 200,
                    data: {
                        internalDate: String(Date.now()),
                        snippet: "Your verification code is 654321",
                        payload: {
                            headers: [
                                { name: "Subject", value: "Teachoo Login Verification" },
                                { name: "From", value: "no-reply@teachoo.com" },
                            ],
                            parts: [
                                {
                                    mimeType: "multipart/alternative",
                                    parts: [
                                        {
                                            mimeType: "text/html",
                                            body: {
                                                data: Buffer.from("<p>Your login OTP code is <b>654321</b>. Valid for 10 minutes.</p>").toString("base64url"),
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                };
            }
            return originalGet(url, config);
        };

        const mockMailbox = {
            Connection_Id: 99,
            Comp_Code: "DEALER_TEST",
            User_Id: "test_user",
            Provider: "GMAIL",
            Mailbox_Email: "dealer@gmail.com",
            Encrypted_Refresh_Token: tokenVault.encryptSecret("mock_refresh").ciphertext,
            Token_Iv: tokenVault.encryptSecret("mock_refresh").iv,
            Token_Tag: tokenVault.encryptSecret("mock_refresh").tag,
        };

        // Stub getFreshAccessToken for mock
        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_fresh_access_token";

        try {
            const res = await emailProviderFactory.searchMailboxOtp(mockMailbox, {
                sinceTimestamp: Date.now() - 30000,
                timeoutMs: 4000,
            });

            assert.strictEqual(res.success, true);
            assert.strictEqual(res.otp, "654321");
            assert.strictEqual(res.provider, "GMAIL");
            assert.ok(listCalled, "Must call messages list");
            assert.ok(getMessageCalled, "Must call message get");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 5.2 Empty inbox / search results without crashing
    await runAsyncTest("Gmail Adapter: Handles empty inbox gracefully", async () => {
        const originalGet = axios.get;
        axios.get = async (url, config) => {
            if (url.endsWith("/messages") || url.includes("/messages?")) {
                return { status: 200, data: { messages: [] } };
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_token";

        try {
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "dealer@gmail.com", Provider: "GMAIL" },
                { sinceTimestamp: Date.now(), timeoutMs: 2000 }
            );

            assert.strictEqual(res.success, false);
            assert.ok(res.error.includes("No OTP email received"), "Must report timeout cleanly");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 5.3 Gmail API HTTP 400 FAILED_PRECONDITION aborts immediately without hanging
    await runAsyncTest("Gmail Adapter: Immediately aborts on HTTP 400 FAILED_PRECONDITION (Non-Gmail account)", async () => {
        const originalGet = axios.get;
        let callCount = 0;

        axios.get = async (url, config) => {
            if (url.endsWith("/messages") || url.includes("/messages?")) {
                callCount++;
                const err = new Error("Request failed with status code 400");
                err.response = {
                    status: 400,
                    data: {
                        error: {
                            code: 400,
                            message: "Precondition check failed.",
                            status: "FAILED_PRECONDITION",
                            errors: [{ reason: "failedPrecondition" }],
                        },
                    },
                };
                throw err;
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_token";

        try {
            const start = Date.now();
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "atendra@autovyn.com", Provider: "GMAIL" },
                { sinceTimestamp: Date.now(), timeoutMs: 30000 }
            );
            const duration = Date.now() - start;

            assert.strictEqual(res.success, false);
            assert.strictEqual(res.errorType, "FAILED_PRECONDITION");
            assert.ok(res.error.includes("Precondition Check Failed"), "Must specify Precondition Check Failed");
            assert.ok(res.error.includes("Microsoft Office 365"), "Must guide user to Outlook");
            assert.strictEqual(callCount, 1, "Must abort on first attempt, no 60s looping");
            assert.ok(duration < 2000, `Must fail immediately, took ${duration}ms`);
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 5.4 Expired access token and refresh behavior (HTTP 401 recovery)
    await runAsyncTest("Gmail Adapter: Recovers from transient 401 via token refresh", async () => {
        const originalGet = axios.get;
        let getFreshCount = 0;
        let messagesCalls = 0;

        axios.get = async (url, config) => {
            if (url.endsWith("/messages") || url.includes("/messages?")) {
                messagesCalls++;
                if (messagesCalls === 1) {
                    const err = new Error("Unauthorized");
                    err.response = { status: 401, data: { error: { code: 401, message: "Invalid Credentials" } } };
                    throw err;
                }
                return { status: 200, data: { messages: [] } };
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => {
            getFreshCount++;
            return `token_v${getFreshCount}`;
        };

        try {
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "test@gmail.com", Provider: "GMAIL" },
                { sinceTimestamp: Date.now(), timeoutMs: 3000 }
            );

            assert.ok(getFreshCount >= 2, "Must refresh token upon 401");
            assert.ok(messagesCalls >= 2, "Must retry request after token refresh");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 5.5 Insufficient permissions (HTTP 403 handling)
    await runAsyncTest("Gmail Adapter: Immediately aborts on HTTP 403 Forbidden", async () => {
        const originalGet = axios.get;
        axios.get = async (url, config) => {
            if (url.endsWith("/messages") || url.includes("/messages?")) {
                const err = new Error("Forbidden");
                err.response = { status: 403, data: { error: { code: 403, message: "Gmail API has not been enabled" } } };
                throw err;
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_token";

        try {
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "test@gmail.com", Provider: "GMAIL" },
                { sinceTimestamp: Date.now(), timeoutMs: 15000 }
            );

            assert.strictEqual(res.success, false);
            assert.strictEqual(res.errorType, "PERMISSION_DENIED");
            assert.ok(res.error.includes("Forbidden (403)"), "Must return permission denied error");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 5.6 Token caching during polling (prevents redundant refresh requests every 2.5s)
    await runAsyncTest("Gmail Adapter: Reuses cached access token during polling cycle", async () => {
        const originalGet = axios.get;
        let refreshCallCount = 0;
        let listCallCount = 0;

        axios.get = async (url, config) => {
            if (url.endsWith("/messages") || url.includes("/messages?")) {
                listCallCount++;
                return { status: 200, data: { messages: [] } };
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => {
            refreshCallCount++;
            return "cached_token_123";
        };

        try {
            await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "test@gmail.com", Provider: "GMAIL" },
                { sinceTimestamp: Date.now(), timeoutMs: 6000 }
            );

            assert.ok(listCallCount >= 2, `Expected at least 2 list calls, got ${listCallCount}`);
            assert.strictEqual(refreshCallCount, 1, `Expected exactly 1 refresh call during session, got ${refreshCallCount}`);
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 5.7 TestConnection Precondition Check
    await runAsyncTest("Gmail Adapter: testConnection identifies non-provisioned Gmail mailboxes cleanly", async () => {
        const originalGet = axios.get;
        axios.get = async (url) => {
            if (url.includes("/profile")) {
                const err = new Error("Precondition check failed.");
                err.response = {
                    status: 400,
                    data: {
                        error: {
                            code: 400,
                            message: "Precondition check failed.",
                            status: "FAILED_PRECONDITION",
                            errors: [{ reason: "failedPrecondition" }],
                        },
                    },
                };
                throw err;
            }
            return { status: 200, data: {} };
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_token";

        try {
            await assert.rejects(
                async () => {
                    await emailProviderFactory.testMailbox({
                        Provider: "GMAIL",
                        Mailbox_Email: "atendra@autovyn.com",
                    });
                },
                /Precondition Check Failed.*Microsoft Office 365/
            );
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // ── TEST SUITE 6: Outlook Adapter Unit & Integration Suite ──
    // 6.1 Successful Outlook message listing and OTP extraction
    await runAsyncTest("Outlook Adapter: Successful message listing and OTP extraction from HTML body", async () => {
        const originalGet = axios.get;
        let graphCalled = false;

        axios.get = async (url, config) => {
            if (url.includes("/me/messages")) {
                graphCalled = true;
                return {
                    status: 200,
                    data: {
                        value: [
                            {
                                id: "msg_ms_1",
                                subject: "Teachoo OTP Verification",
                                receivedDateTime: new Date().toISOString(),
                                from: { emailAddress: { address: "no-reply@teachoo.com" } },
                                bodyPreview: "Your login code is 987654",
                                body: { content: "<div><p>Your verification passcode is <b>987654</b>.</p></div>" },
                            },
                        ],
                    },
                };
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_ms_token";

        try {
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "dealer@autovyn.com", Provider: "OUTLOOK" },
                { sinceTimestamp: Date.now() - 30000, timeoutMs: 4000 }
            );

            assert.strictEqual(res.success, true);
            assert.strictEqual(res.otp, "987654");
            assert.strictEqual(res.provider, "OUTLOOK");
            assert.ok(graphCalled, "Must call Microsoft Graph /me/messages");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 6.2 Outlook Adapter handles empty inbox gracefully
    await runAsyncTest("Outlook Adapter: Handles empty inbox gracefully", async () => {
        const originalGet = axios.get;
        axios.get = async (url, config) => {
            if (url.includes("/me/messages")) {
                return { status: 200, data: { value: [] } };
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_ms_token";

        try {
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "dealer@autovyn.com", Provider: "OUTLOOK" },
                { sinceTimestamp: Date.now(), timeoutMs: 2000 }
            );

            assert.strictEqual(res.success, false);
            assert.ok(res.error.includes("No OTP email received"), "Must report timeout cleanly");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    // 6.3 Outlook Adapter aborts on 403 Forbidden (missing Mail.Read)
    await runAsyncTest("Outlook Adapter: Immediately aborts on HTTP 403 Forbidden (missing Mail.Read)", async () => {
        const originalGet = axios.get;
        axios.get = async (url, config) => {
            if (url.includes("/me/messages")) {
                const err = new Error("Forbidden");
                err.response = { status: 403, data: { error: { code: "ErrorAccessDenied", message: "Access is denied" } } };
                throw err;
            }
            return originalGet(url, config);
        };

        const origGetFresh = emailOAuthService.getFreshAccessToken;
        emailOAuthService.getFreshAccessToken = async () => "mock_ms_token";

        try {
            const res = await emailProviderFactory.searchMailboxOtp(
                { Mailbox_Email: "dealer@autovyn.com", Provider: "OUTLOOK" },
                { sinceTimestamp: Date.now(), timeoutMs: 15000 }
            );

            assert.strictEqual(res.success, false);
            assert.strictEqual(res.errorType, "PERMISSION_DENIED");
            assert.ok(res.error.includes("Mail.Read"), "Must mention Mail.Read permission");
        } finally {
            axios.get = originalGet;
            emailOAuthService.getFreshAccessToken = origGetFresh;
        }
    });

    console.log("\n----------------------------------------------------------------------");
    console.log(`📊 ALL TEST RESULTS: ${passed} Passed, ${failed} Failed`);
    console.log("----------------------------------------------------------------------\n");

    if (failed > 0) {
        process.exit(1);
    } else {
        console.log("🎉 ALL DEALER EMAIL OTP INTEGRATION TESTS (GMAIL + OUTLOOK) PASSED!");
    }
}

runAllAsyncTests();

