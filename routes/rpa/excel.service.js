const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const ExcelJS = require("exceljs");
const { resolveRpaDir } = require("./rpaPaths");

// Default local folder directories
const DEFAULT_INPUT_DIR = resolveRpaDir("RPA_INPUT_DIR", "input", "D:\\ERP\\RPA\\input");
const DEFAULT_PROCESSING_DIR = resolveRpaDir("RPA_PROCESSING_DIR", "processing", "D:\\ERP\\RPA\\processing");
const DEFAULT_PROCESSED_DIR = resolveRpaDir("RPA_PROCESSED_DIR", "processed", "D:\\ERP\\RPA\\processed");
const DEFAULT_FAILED_DIR = resolveRpaDir("RPA_FAILED_DIR", "failed", "D:\\ERP\\RPA\\failed");

const MAX_FILE_SIZE_BYTES = (parseInt(process.env.RPA_MAX_FILE_SIZE_MB, 10) || 25) * 1024 * 1024;

/**
 * Retrieve configured directories
 */
function getDirectories() {
    return {
        // Wrong-OS values (e.g. D:\\... on Linux) fall back to <backend_live>/RPA/<name> with a warning
        inputDir: resolveRpaDir("RPA_INPUT_DIR", "input", "D:\\ERP\\RPA\\input"),
        processingDir: resolveRpaDir("RPA_PROCESSING_DIR", "processing", "D:\\ERP\\RPA\\processing"),
        processedDir: resolveRpaDir("RPA_PROCESSED_DIR", "processed", "D:\\ERP\\RPA\\processed"),
        failedDir: resolveRpaDir("RPA_FAILED_DIR", "failed", "D:\\ERP\\RPA\\failed"),
    };
}

/**
 * Ensure all required local RPA directories exist
 */
function ensureRpaDirectories() {
    const dirs = getDirectories();
    for (const [key, dirPath] of Object.entries(dirs)) {
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
            console.log(`[EXCEL-SERVICE] Created directory (${key}): ${dirPath}`);
        }
    }
    return dirs;
}

/**
 * Sanitize filename to prevent directory traversal and invalid characters
 */
function sanitizeFileName(rawFileName) {
    if (!rawFileName || typeof rawFileName !== "string") {
        return `file_${Date.now()}.xlsx`;
    }
    let base = path.basename(rawFileName).trim();
    base = base.replace(/\.\.+/g, "_");
    base = base.replace(/[\x00-\x1f\x80-\x9f<>:"/\\|?*]/g, "_");
    if (!base.toLowerCase().endsWith(".xlsx")) {
        base += ".xlsx";
    }
    return base;
}

/**
 * Compute SHA-256 hash of a file or buffer
 */
function computeHash(data) {
    if (Buffer.isBuffer(data)) {
        return crypto.createHash("sha256").update(data).digest("hex");
    }
    const fileBuffer = fs.readFileSync(data);
    return crypto.createHash("sha256").update(fileBuffer).digest("hex");
}

/**
 * Check if a file in the input directory is fully written and stable
 */
async function isFileStable(filePath, delayMs = 500) {
    try {
        if (!fs.existsSync(filePath)) return false;

        const stat1 = await fs.promises.stat(filePath);
        if (stat1.size <= 0) return false;

        // In Windows, attempt to acquire a read file descriptor to verify no active exclusive write lock
        try {
            const fd = fs.openSync(filePath, "r");
            fs.closeSync(fd);
        } catch (lockErr) {
            // File is locked or actively being written
            return false;
        }

        // Wait brief delay to verify size and modification time do not change
        await new Promise((r) => setTimeout(r, delayMs));

        if (!fs.existsSync(filePath)) return false;
        const stat2 = await fs.promises.stat(filePath);

        return stat1.size === stat2.size && stat1.mtimeMs === stat2.mtimeMs;
    } catch (_) {
        return false;
    }
}

/**
 * List all eligible .xlsx files in the input folder, ignoring temporary lock files (~$...)
 */
async function listEligibleInputFiles() {
    const { inputDir } = ensureRpaDirectories();
    const entries = await fs.promises.readdir(inputDir, { withFileTypes: true });

    const eligible = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;

        const name = entry.name;
        // Ignore Excel temporary lock files (e.g. ~$Filename.xlsx), hidden files, or non-xlsx files
        if (name.startsWith("~$") || name.startsWith(".")) {
            continue;
        }

        if (!name.toLowerCase().endsWith(".xlsx")) {
            continue;
        }

        const fullPath = path.join(inputDir, name);
        eligible.push({
            fileName: name,
            fullPath,
        });
    }

    return eligible;
}

/**
 * Safely move a file across directories (atomic rename with copy+unlink fallback for cross-volume)
 */
async function moveFileSafe(sourcePath, destinationPath) {
    const destDir = path.dirname(destinationPath);
    if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
    }

    try {
        await fs.promises.rename(sourcePath, destinationPath);
    } catch (renameErr) {
        // Fallback for cross-device/volume move (EXDEV)
        await fs.promises.copyFile(sourcePath, destinationPath);
        await fs.promises.unlink(sourcePath);
    }
}

/**
 * Claim an input file by moving it atomically to the processing directory
 */
async function claimInputFile(inputFilePath) {
    const { processingDir } = ensureRpaDirectories();
    const originalName = path.basename(inputFilePath);
    const sanitized = sanitizeFileName(originalName);
    const uniqueName = `${Date.now()}_${sanitized}`;
    const processingPath = path.join(processingDir, uniqueName);

    await moveFileSafe(inputFilePath, processingPath);

    return {
        originalName,
        processingName: uniqueName,
        processingPath,
    };
}

/**
 * Move a file from processing to processed directory
 */
async function moveToProcessed(currentPath, originalName = null) {
    const { processedDir } = ensureRpaDirectories();
    const baseName = originalName ? sanitizeFileName(originalName) : path.basename(currentPath);
    const destinationPath = path.join(processedDir, `${Date.now()}_${baseName}`);

    await moveFileSafe(currentPath, destinationPath);
    return destinationPath;
}

/**
 * Move a file from processing to failed directory
 */
async function moveToFailed(currentPath, originalName = null) {
    const { failedDir } = ensureRpaDirectories();
    const baseName = originalName ? sanitizeFileName(originalName) : path.basename(currentPath);
    const destinationPath = path.join(failedDir, `${Date.now()}_${baseName}`);

    await moveFileSafe(currentPath, destinationPath);
    return destinationPath;
}

/**
 * Reclaim a failed file back to processing directory for retry
 */
async function reclaimFailedForRetry(failedPath, originalName = null) {
    const { processingDir } = ensureRpaDirectories();
    if (!fs.existsSync(failedPath)) {
        throw new Error(`File does not exist in failed directory: ${failedPath}`);
    }

    const baseName = originalName ? sanitizeFileName(originalName) : path.basename(failedPath);
    const destinationPath = path.join(processingDir, `retry_${Date.now()}_${baseName}`);

    await moveFileSafe(failedPath, destinationPath);
    return destinationPath;
}

/**
 * Validate Excel .xlsx file structure, headers, and required columns
 */
async function validateExcelFile(filePath, options = {}) {
    const results = {
        valid: false,
        error: null,
        metadata: {
            sheetNames: [],
            totalRows: 0,
            headers: [],
            fileSizeBytes: 0,
        },
    };

    if (!fs.existsSync(filePath)) {
        results.error = `File not found at path: ${filePath}`;
        return results;
    }

    // 1. File extension validation
    if (!filePath.toLowerCase().endsWith(".xlsx")) {
        results.error = "Invalid file extension. Only .xlsx files are supported.";
        return results;
    }

    // 2. File size validation
    const stat = await fs.promises.stat(filePath);
    results.metadata.fileSizeBytes = stat.size;
    if (stat.size <= 0) {
        results.error = "File is empty (0 bytes).";
        return results;
    }
    if (stat.size > MAX_FILE_SIZE_BYTES) {
        results.error = `File size (${(stat.size / 1024 / 1024).toFixed(2)} MB) exceeds allowed limit of ${MAX_FILE_SIZE_BYTES / 1024 / 1024} MB.`;
        return results;
    }

    // 3. Readability check with ExcelJS
    try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);

        const worksheets = workbook.worksheets;
        if (!worksheets || worksheets.length === 0) {
            results.error = "Excel workbook contains no worksheets.";
            return results;
        }

        results.metadata.sheetNames = worksheets.map((ws) => ws.name);
        const activeSheet = worksheets[0];
        results.metadata.totalRows = activeSheet.rowCount;

        if (activeSheet.rowCount < 1) {
            results.error = `Worksheet '${activeSheet.name}' has no rows.`;
            return results;
        }

        // 4. Header row validation
        const headerRowIndex = options.headerRowIndex || parseInt(process.env.RPA_EXCEL_HEADER_ROW, 10) || 1;
        const headerRow = activeSheet.getRow(headerRowIndex);
        const headers = [];

        headerRow.eachCell({ includeEmpty: false }, (cell) => {
            let val = cell.value;
            if (val && typeof val === "object") {
                val = val.result !== undefined ? val.result : val.text || "";
            }
            if (val !== undefined && val !== null) {
                headers.push(String(val).trim());
            }
        });

        results.metadata.headers = headers;

        if (headers.length === 0) {
            results.error = `Header row ${headerRowIndex} is empty or contains no valid column names.`;
            return results;
        }

        // 5. Configurable required columns check
        const requiredColsRaw = options.requiredColumns || process.env.RPA_REQUIRED_COLUMNS || "";
        if (requiredColsRaw.trim()) {
            const requiredCols = requiredColsRaw
                .split(",")
                .map((c) => c.trim().toLowerCase())
                .filter(Boolean);

            const normalizedHeaders = headers.map((h) => h.toLowerCase());
            const missingCols = requiredCols.filter((col) => !normalizedHeaders.includes(col));

            if (missingCols.length > 0) {
                results.error = `Missing required column(s): ${missingCols.join(", ")}. Available columns: ${headers.join(", ")}`;
                return results;
            }
        }

        results.valid = true;
        return results;
    } catch (err) {
        results.error = `Failed to parse Excel workbook: ${err.message}`;
        return results;
    }
}

module.exports = {
    DEFAULT_INPUT_DIR,
    DEFAULT_PROCESSING_DIR,
    DEFAULT_PROCESSED_DIR,
    DEFAULT_FAILED_DIR,
    MAX_FILE_SIZE_BYTES,
    getDirectories,
    ensureRpaDirectories,
    sanitizeFileName,
    computeHash,
    isFileStable,
    listEligibleInputFiles,
    claimInputFile,
    moveToProcessed,
    moveToFailed,
    reclaimFailedForRetry,
    validateExcelFile,
};
