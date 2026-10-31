/**
 * ==============================================================================
 * AUTOVYN ERP - SECURE TOKEN VAULT
 * ==============================================================================
 * 
 * Provides authenticated AES-256-GCM encryption and decryption for sensitive
 * dealer OAuth tokens (such as refresh tokens) at rest.
 * 
 * Key Features:
 *   - Uses AES-256-GCM (authenticated encryption with 128-bit auth tags).
 *   - Generates a fresh cryptographically random 12-byte IV for every encryption.
 *   - Derives a 32-byte key safely from process.env.ENCRYPTION_KEY or SECRET_KEY.
 *   - Strictly prevents secret leakage in logs.
 * ==============================================================================
 */

const crypto = require("crypto");

/**
 * Resolve a strict 32-byte master encryption key
 */
function getMasterKey() {
    const rawKey = process.env.ENCRYPTION_KEY || process.env.SECRET_KEY || "autovyn-master-secure-encryption-key-32";
    // If rawKey is a 64-character hex string (32 bytes), parse directly as hex
    if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
        return Buffer.from(rawKey, "hex");
    }
    // Otherwise derive a deterministic 32-byte key via SHA-256
    return crypto.createHash("sha256").update(String(rawKey)).digest();
}

/**
 * Encrypt plain text using AES-256-GCM
 * @param {string} text - The secret string to encrypt
 * @returns {{ ciphertext: string, iv: string, tag: string }}
 */
function encryptSecret(text) {
    if (!text || typeof text !== "string") {
        throw new Error("[TOKEN-VAULT] Cannot encrypt empty or non-string secret.");
    }

    const key = getMasterKey();
    const iv = crypto.randomBytes(12); // Standard 12-byte GCM IV
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

    let ciphertext = cipher.update(text, "utf8", "base64");
    ciphertext += cipher.final("base64");
    const tag = cipher.getAuthTag();

    return {
        ciphertext,
        iv: iv.toString("hex"),
        tag: tag.toString("hex"),
    };
}

/**
 * Decrypt cipher text using AES-256-GCM
 * @param {string} ciphertext - Base64 encoded encrypted string
 * @param {string} ivHex - Hex encoded 12-byte IV
 * @param {string} tagHex - Hex encoded 16-byte Auth Tag
 * @returns {string} - Decrypted secret string
 */
function decryptSecret(ciphertext, ivHex, tagHex) {
    if (!ciphertext || !ivHex || !tagHex) {
        throw new Error("[TOKEN-VAULT] Missing parameters for decryption.");
    }

    const key = getMasterKey();
    const iv = Buffer.from(ivHex, "hex");
    const tag = Buffer.from(tagHex, "hex");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);

    decipher.setAuthTag(tag);

    let decrypted = decipher.update(ciphertext, "base64", "utf8");
    decrypted += decipher.final("utf8");

    return decrypted;
}

module.exports = {
    encryptSecret,
    decryptSecret,
};
