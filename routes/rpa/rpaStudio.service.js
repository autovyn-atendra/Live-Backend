const fs = require("fs");
const http = require("http");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { QueryTypes } = require("sequelize");
const rpaModel = require("./rpa.model");
const { readRdpFile } = require("./linux/vynfinance_linux");

const SCREEN_W = 1360;
const SCREEN_H = 768;
const STUDIO_DISPLAY_START = parseInt(process.env.RPA_STUDIO_DISPLAY_START || "120", 10);
const SCREENSHOT_DIR = path.resolve(__dirname, "../../downloads/rpa/screenshots");
const SHORTCUT_DIR = path.resolve(__dirname, "../../utils/shortcuts");
const DESKTOP_FILES_DIR = path.resolve(__dirname, "../../downloads/rpa/desktop_files");
const DESKTOP_PIN_FILE = path.join(DESKTOP_FILES_DIR, "_desktop_config.json");
const XFREERDP_BIN = process.env.RPA_XFREERDP_BIN || "xfreerdp";
const XFREERDP_KBD = process.env.RPA_XFREERDP_KBD || "0x00000409";

// Active interactive browser-to-RDP studio sessions (in-memory on worker)
const activeSessions = new Map();

function findLatestDownloadedFile(sinceMs = 0, pattern = "") {
    const dirs = [
        process.env.RPA_DOWNLOAD_DIR || "",
        "/home/autovyn-uat/RPA/downloads",
        path.resolve(__dirname, "../../downloads/rpa"),
        path.join(os.homedir(), "Downloads"),
        DESKTOP_FILES_DIR,
    ].filter(Boolean);
    let best = null;
    const pat = String(pattern || "").trim().toLowerCase();
    for (const dir of dirs) {
        try {
            if (!fs.existsSync(dir)) continue;
            for (const f of fs.readdirSync(dir)) {
                if (f.startsWith(".") || f.startsWith("_")) continue;
                if (pat && !f.toLowerCase().includes(pat)) continue;
                const full = path.join(dir, f);
                const st = fs.statSync(full);
                if (!st.isFile() || st.mtimeMs < sinceMs) continue;
                if (!best || st.mtimeMs > best.mtimeMs) best = { full, mtimeMs: st.mtimeMs };
            }
        } catch (_) {}
    }
    return best ? best.full : null;
}

async function sendStudioEmail({ to, cc = "", subject = "Autovyn RPA Report", html = "", attachments = [] }) {
    const nodemailer = require("nodemailer");
    const transporters = [
        nodemailer.createTransport({ service: "gmail", auth: { user: "AUTOVYN.MAILER@gmail.com", pass: "lamdgvthpjetawtr" } }),
        nodemailer.createTransport({ service: "gmail", auth: { user: "automailerautovyn@gmail.com", pass: "azucvdumhwegelzg" } }),
    ];
    for (const tr of transporters) {
        try {
            const info = await tr.sendMail({
                from: `"Autovyn RPA" <${tr.options.auth.user}>`,
                to,
                ...(cc ? { cc } : {}),
                subject,
                html,
                attachments,
            });
            return { sent: true, messageId: info.messageId };
        } catch (_) {}
    }
    return { sent: false, error: "All email transporters failed" };
}

// async function sendRpaWhatsAppAlert({ compCode, dealerName, processName, statusMessage }) {
//     try {
//         const waNumber = String(process.env.RPA_WHATSAPP_NUMBER || "6266899053").trim();
//         if (!waNumber) return;
//         const waTemplate = String(process.env.RPA_WHATSAPP_TEMPLATE || "rpa_status_alert").trim();
//         const { SendWhatsAppMessgae } = require("../user");
//         if (typeof SendWhatsAppMessgae !== "function") return;
//         await SendWhatsAppMessgae(
//             compCode,
//             waNumber,
//             waTemplate,
//             [
//                 String(dealerName || "Default").slice(0, 100),
//                 String(processName || "RPA Process").slice(0, 100),
//                 String(statusMessage || "Completed").slice(0, 250),
//             ],
//             "DONTCHECK"
//         );
//     } catch (_) {}
// }


// ========================================
// RPA WHATSAPP ALERT FUNCTION
// ========================================

async function sendRpaWhatsAppAlert({
    compCode,
    dealerName,
    processName,
    statusMessage
}) {
    try {
        console.log("[RPA WHATSAPP] Alert Started");

        // WhatsApp configuration
        const waNumber = String(
            process.env.RPA_WHATSAPP_NUMBER || "6266899053"
        ).trim();

        const waTemplate = String(
             "rpa_status_alert"
        ).trim();

        if (!compCode || !waNumber || !waTemplate) {
            console.error("[RPA WHATSAPP] Required details missing");
            return false;
        }

        // Existing WhatsApp function import
        const {
            SendWhatsAppMessgae
        } = require("../user");

        if (typeof SendWhatsAppMessgae !== "function") {
            console.error("[RPA WHATSAPP] SendWhatsAppMessgae not found");
            return false;
        }

        // Convert parameters into the required WhatsApp format
        const parameters = [
            {
                type: "text",
                text: String(dealerName || "Default").slice(0, 100)
            },
            {
                type: "text",
                text: String(processName || "RPA Process").slice(0, 100)
            },
            {
                type: "text",
                text: String(statusMessage || "Completed").slice(0, 250)
            }
        ];

        console.log("[RPA WHATSAPP] Sending Details:", {
            compCode,
            waNumber,
            waTemplate,
            parameters
        });

        // Send WhatsApp without permission checks (use base RPA_COMP_CODE so year-suffixed compCode like devteam-25 doesn't miss WhatsApp config)
        const waCompCode = process.env.RPA_COMP_CODE || String(compCode || "").split("-")[0] || compCode;
        const result = await SendWhatsAppMessgae(
            waCompCode,
            waNumber,
            waTemplate,
            parameters,
            "DONTCHECK"
        );

        console.log("[RPA WHATSAPP] Response:", result);

        // Check sending result
        const isSent =
            Array.isArray(result) &&
            result.some(item => item.status === "SENT");

        if (isSent) {
            console.log("[RPA WHATSAPP] Alert Sent Successfully");
            return true;
        }

        console.error("[RPA WHATSAPP] Alert Failed:", result);
        return false;

    } catch (error) {
        console.error(
            "[RPA WHATSAPP] Error:",
            error.response?.data || error.message || error
        );

        return false;
    }
}


function sanitizeSessionId(sessionId) {
    return String(sessionId || "").replace(/[^a-zA-Z0-9_-]/g, "");
}

function getSessionDir(sessionId) {
    const safe = sanitizeSessionId(sessionId);
    if (!safe) return null;
    return path.join(os.tmpdir(), `autovyn_studio_${safe}`);
}

function writeJsonAtomic(filePath, data) {
    try {
        const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
        fs.renameSync(tmp, filePath);
    } catch (_) {}
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function ensureDesktopDirs() {
    fs.mkdirSync(SHORTCUT_DIR, { recursive: true });
    fs.mkdirSync(DESKTOP_FILES_DIR, { recursive: true });
}

function readDesktopConfig() {
    ensureDesktopDirs();
    try {
        if (fs.existsSync(DESKTOP_PIN_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(DESKTOP_PIN_FILE, "utf8"));
            return {
                hiddenIds: Array.isArray(parsed.hiddenIds) ? parsed.hiddenIds : [],
            };
        }
    } catch (_) {}
    return { hiddenIds: [] };
}

function writeDesktopConfig(cfg) {
    ensureDesktopDirs();
    writeJsonAtomic(DESKTOP_PIN_FILE, {
        hiddenIds: Array.isArray(cfg?.hiddenIds) ? cfg.hiddenIds : [],
    });
}

async function listDesktopWorkspaceFiles(compCode = rpaModel.DEFAULT_COMP_CODE) {
    ensureDesktopDirs();
    const cfg = readDesktopConfig();
    const hiddenSet = new Set(cfg.hiddenIds || []);
    const dbServers = await rpaModel.getVynfinanceServers(compCode).catch(() => []);

    const rdpFiles = [];
    try {
        const files = fs.readdirSync(SHORTCUT_DIR).filter((f) => /\.rdp$/i.test(f));
        for (const f of files.sort()) {
            const fullPath = path.join(SHORTCUT_DIR, f);
            const st = fs.statSync(fullPath);
            const parsed = readRdpFile(f);
            const matchedSrv = (dbServers || []).find((srv) => {
                const sc = String(srv.shortcut_name || "").toLowerCase().replace(/\.rdp$/i, "");
                return sc === f.toLowerCase().replace(/\.rdp$/i, "");
            });
            const itemId = `rdp:${f}`;
            rdpFiles.push({
                id: itemId,
                name: f,
                displayName: matchedSrv ? matchedSrv.server_name : f.replace(/\.rdp$/i, ""),
                kind: "rdp",
                host: matchedSrv?.server_ip || parsed.host || "",
                port: parsed.port || "3389",
                alias: parsed.alias || "",
                serverId: matchedSrv?.id || null,
                pinnedOnDesktop: !hiddenSet.has(itemId),
                size: st.size,
                updatedAt: st.mtime,
            });
        }
    } catch (_) {}

    const userFiles = [];
    try {
        const files = fs.readdirSync(DESKTOP_FILES_DIR).filter((f) => !f.startsWith("_"));
        for (const f of files.sort()) {
            const fullPath = path.join(DESKTOP_FILES_DIR, f);
            const st = fs.statSync(fullPath);
            if (!st.isFile()) continue;
            const itemId = `file:${f}`;
            userFiles.push({
                id: itemId,
                name: f,
                displayName: f,
                kind: /\.(xlsx|xls|csv)$/i.test(f) ? "excel" : /\.pdf$/i.test(f) ? "pdf" : /\.txt|\.log|\.json|\.ps1|\.sh$/i.test(f) ? "doc" : "file",
                size: st.size,
                pinnedOnDesktop: !hiddenSet.has(itemId),
                updatedAt: st.mtime,
            });
        }
    } catch (_) {}

    return {
        shortcutDir: SHORTCUT_DIR,
        desktopFilesDir: DESKTOP_FILES_DIR,
        rdpFiles,
        userFiles,
    };
}

function escapeHtmlAttr(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function buildDesktopHomeHtml({ token, workspaceData }) {
    const rdpIcons = (workspaceData.rdpFiles || []).filter((f) => f.pinnedOnDesktop);
    const docIcons = (workspaceData.userFiles || []).filter((f) => f.pinnedOnDesktop);
    const items = [
        { id: "sys:thispc", name: "This PC / Linux Files", displayName: "Linux Files", kind: "folder", action: "files" },
        { id: "sys:customrdp", name: "Connect Custom IP", displayName: "Connect RDP IP", kind: "connect", action: "custom_rdp" },
        { id: "sys:chrome", name: "Google Chrome", displayName: "Google Chrome", kind: "chrome", action: "chrome" },
        { id: "sys:terminal", name: "Linux Terminal", displayName: "Linux Terminal", kind: "terminal", action: "terminal" },
        ...rdpIcons.map((r) => ({ ...r, action: "rdp" })),
        ...docIcons.map((d) => ({ ...d, action: "view_file" })),
    ];

    const iconSvg = (kind) => {
        if (kind === "folder") return `<svg viewBox="0 0 48 48"><path fill="#FBBF24" d="M6 12a4 4 0 0 1 4-4h9l4 4h15a4 4 0 0 1 4 4v20a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4V12z"/><path fill="#F59E0B" d="M6 16h36v20a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4V16z"/></svg>`;
        if (kind === "connect") return `<svg viewBox="0 0 48 48"><rect x="4" y="8" width="40" height="26" rx="3" fill="#0EA5E9"/><rect x="8" y="12" width="32" height="18" fill="#0F172A"/><path stroke="#38BDF8" stroke-width="3" fill="none" d="M16 21h16M26 16l6 5-6 5"/><rect x="18" y="34" width="12" height="4" fill="#94A3B8"/><rect x="12" y="38" width="24" height="3" rx="1.5" fill="#CBD5E1"/></svg>`;
        if (kind === "rdp") return `<svg viewBox="0 0 48 48"><rect x="4" y="7" width="40" height="27" rx="3" fill="#2563EB"/><rect x="7" y="10" width="34" height="21" fill="#1E3A8A"/><circle cx="34" cy="28" r="9" fill="#22C55E"/><path d="M31 24l6 4-6 4" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><rect x="19" y="34" width="10" height="4" fill="#94A3B8"/><rect x="13" y="38" width="22" height="3" rx="1.5" fill="#CBD5E1"/></svg>`;
        if (kind === "chrome") return `<svg viewBox="0 0 48 48"><circle cx="24" cy="24" r="19" fill="#EF4444"/><path fill="#FACC15" d="M24 24L41 16A19 19 0 0 1 24 43z"/><path fill="#22C55E" d="M24 24L24 43A19 19 0 0 1 7 15z"/><circle cx="24" cy="24" r="9" fill="#FFFFFF"/><circle cx="24" cy="24" r="6.5" fill="#2563EB"/></svg>`;
        if (kind === "terminal") return `<svg viewBox="0 0 48 48"><rect x="4" y="8" width="40" height="32" rx="4" fill="#1E293B" stroke="#475569" stroke-width="2"/><path d="M13 19l7 5-7 5M23 29h11" stroke="#38BDF8" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        if (kind === "excel") return `<svg viewBox="0 0 48 48"><path fill="#16A34A" d="M10 6h20l10 10v26a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/><path fill="#86EFAC" d="M30 6v10h10z"/><text x="15" y="34" fill="#fff" font-size="16" font-weight="bold" font-family="sans-serif">X</text></svg>`;
        return `<svg viewBox="0 0 48 48"><path fill="#E2E8F0" d="M10 6h20l10 10v26a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/><path fill="#94A3B8" d="M30 6v10h10z"/><rect x="14" y="23" width="20" height="2.5" fill="#475569"/><rect x="14" y="29" width="16" height="2.5" fill="#475569"/></svg>`;
    };

    const iconsHtml = items
        .map(
            (it) => `
        <div class="desk-icon" tabindex="0" data-action="${escapeHtmlAttr(it.action)}" data-name="${escapeHtmlAttr(it.name)}" data-host="${escapeHtmlAttr(it.host || "")}" data-port="${escapeHtmlAttr(it.port || "3389")}" data-serverid="${escapeHtmlAttr(it.serverId || "")}" title="${escapeHtmlAttr(it.displayName)} (Double-Click to Open)">
            <div class="icon-art">${iconSvg(it.kind)}</div>
            <div class="icon-label">${escapeHtmlAttr(it.displayName)}</div>
        </div>`
        )
        .join("");

    return `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<title>AUTOVYN Linux Virtual Desktop</title>
<style>
  * { box-sizing: border-box; user-select: none; margin: 0; padding: 0; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: linear-gradient(135deg, #0b2545 0%, #134074 42%, #1d6a7a 75%, #0f172a 100%); color: #fff; }
  .wallpaper-glow { position: fixed; inset: 0; background: radial-gradient(circle at 65% 42%, rgba(56, 189, 248, 0.25), transparent 48%), radial-gradient(circle at 25% 75%, rgba(16, 185, 129, 0.18), transparent 45%); pointer-events: none; }
  .desktop-grid { position: relative; z-index: 2; padding: 16px; height: calc(100vh - 46px); display: flex; flex-direction: column; flex-wrap: wrap; align-content: flex-start; gap: 10px; }
  .desk-icon { width: 108px; padding: 8px 6px; border-radius: 6px; border: 1px solid transparent; display: flex; flex-direction: column; align-items: center; gap: 6px; cursor: pointer; text-align: center; transition: background 0.12s; }
  .desk-icon:hover { background: rgba(255,255,255,0.16); border-color: rgba(255,255,255,0.28); }
  .desk-icon.selected { background: rgba(56, 189, 248, 0.32); border-color: rgba(125, 211, 252, 0.8); }
  .icon-art { width: 46px; height: 46px; filter: drop-shadow(0 2px 5px rgba(0,0,0,0.5)); }
  .icon-label { font-size: 12.5px; line-height: 1.25; font-weight: 600; color: #f8fafc; text-shadow: 0 1px 4px rgba(0,0,0,0.95); word-break: break-word; max-width: 98px; }
  .taskbar { position: fixed; left: 0; right: 0; bottom: 0; height: 46px; background: rgba(15, 23, 42, 0.94); backdrop-filter: blur(8px); border-top: 1px solid rgba(255,255,255,0.14); z-index: 20; display: flex; align-items: center; justify-content: space-between; padding: 0 14px; }
  .tb-left { display: flex; align-items: center; gap: 8px; }
  .tb-btn { background: rgba(255,255,255,0.11); border: 1px solid rgba(255,255,255,0.20); color: #f8fafc; padding: 6px 11px; border-radius: 5px; font-size: 12px; font-weight: 700; cursor: pointer; }
  .tb-btn:hover { background: rgba(56,189,248,0.32); }
  .tb-status { font-size: 12px; color: #e2e8f0; font-weight: 600; }
  .win-modal { display: none; position: fixed; top: 80px; left: 190px; width: 640px; max-width: 90vw; background: #0f172a; border: 1px solid #334155; border-radius: 10px; box-shadow: 0 20px 50px rgba(0,0,0,0.6); z-index: 40; overflow: hidden; }
  .win-modal.open { display: block; }
  .win-titlebar { background: #1e293b; padding: 10px 14px; display: flex; justify-content: space-between; align-items: center; font-size: 13px; font-weight: 700; border-bottom: 1px solid #334155; }
  .win-close { background: #dc2626; border: none; color: #fff; width: 24px; height: 24px; border-radius: 4px; cursor: pointer; font-weight: bold; }
  .win-body { padding: 16px; max-height: 440px; overflow-y: auto; user-select: text; }
  .field { margin-bottom: 10px; }
  .field label { display: block; font-size: 11px; color: #94a3b8; margin-bottom: 4px; font-weight: 600; }
  .field input { width: 100%; padding: 8px 10px; border-radius: 5px; border: 1px solid #334155; background: #1e293b; color: #fff; font-size: 13px; user-select: text; }
  .btn-primary { background: #2563eb; border: none; color: #fff; padding: 8px 16px; border-radius: 6px; font-size: 13px; font-weight: 700; cursor: pointer; }
  .btn-primary:hover { background: #1d4ed8; }
  .file-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-radius: 6px; background: #1e293b; margin-bottom: 6px; font-size: 12px; }
  .file-row button { background: #2563eb; border: none; color: #fff; padding: 4px 10px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight: 600; }
</style>
</head>
<body>
  <div class="wallpaper-glow"></div>
  <div class="desktop-grid" id="grid">${iconsHtml}</div>

  <div class="win-modal" id="rdpModal">
    <div class="win-titlebar">
      <span>Remote Desktop Connection (Custom IP / .rdp)</span>
      <button class="win-close" onclick="closeModals()">X</button>
    </div>
    <div class="win-body">
      <div class="field"><label>Host / IP (e.g. 103.74.65.30 or 103.74.65.30:4638)</label><input id="cHost" placeholder="e.g. 103.74.65.30:4638" onkeydown="if(event.key==='Enter') connectCustomRdp()" /></div>
      <div class="field"><label>Port (Optional — leave blank if IP:Port above)</label><input id="cPort" placeholder="3389 (or e.g. 4638)" onkeydown="if(event.key==='Enter') connectCustomRdp()" /></div>
      <div class="field"><label>RDP Username</label><input id="cUser" value="Administrator" onkeydown="if(event.key==='Enter') connectCustomRdp()" /></div>
      <div class="field"><label>RDP Password</label><input id="cPass" type="password" placeholder="Enter RDP password" onkeydown="if(event.key==='Enter') connectCustomRdp()" /></div>
      <div class="field"><label>Domain (Optional)</label><input id="cDomain" placeholder="Optional domain" onkeydown="if(event.key==='Enter') connectCustomRdp()" /></div>
      <button class="btn-primary" onclick="connectCustomRdp()">Connect Remote Desktop</button>
    </div>
  </div>

  <div class="win-modal" id="filesModal">
    <div class="win-titlebar">
      <span>Linux Workspace Files &amp; Shortcuts</span>
      <button class="win-close" onclick="closeModals()">X</button>
    </div>
    <div class="win-body" id="filesList">Loading files...</div>
  </div>

  <div class="win-modal" id="filePreviewModal">
    <div class="win-titlebar">
      <span id="fpTitle">File Viewer</span>
      <button class="win-close" onclick="closeModals()">X</button>
    </div>
    <pre class="win-body" id="fpBody" style="font-family:monospace;font-size:12px;white-space:pre-wrap;"></pre>
  </div>

  <div class="win-modal" id="termModal" style="width:780px;left:150px;top:60px;">
    <div class="win-titlebar">
      <span>Linux Shell Terminal</span>
      <button class="win-close" onclick="closeModals()">X</button>
    </div>
    <div class="win-body" style="background:#020617;padding:12px;">
      <pre id="termOut" style="font-family:monospace;font-size:12px;color:#34d399;min-height:260px;max-height:320px;overflow-y:auto;white-space:pre-wrap;margin-bottom:10px;">Connected to AUTOVYN Linux Server shell. Type a command (e.g. ls -la, pwd, pm2 list)...</pre>
      <div style="display:flex;gap:8px;">
        <input id="termCmd" placeholder="Enter bash command..." style="flex:1;padding:8px 10px;border-radius:5px;border:1px solid #334155;background:#0f172a;color:#fff;font-family:monospace;font-size:13px;" onkeydown="if(event.key==='Enter') runTermCmd()" />
        <button class="btn-primary" onclick="runTermCmd()">Run</button>
      </div>
    </div>
  </div>

  <div class="taskbar">
    <div class="tb-left">
      <button class="tb-btn" onclick="location.reload()">Home</button>
      <button class="tb-btn" id="openSelBtn" style="display:none;background:#059669;border-color:#34d399;" onclick="openSelectedIcon()">▶ Open</button>
      <button class="tb-btn" onclick="openCustomRdp()">+ Connect RDP IP</button>
      <button class="tb-btn" onclick="openFiles()">Linux Files</button>
      <button class="tb-btn" onclick="launchApp('chrome')">Chrome</button>
      <button class="tb-btn" onclick="launchApp('terminal')">Terminal</button>
      <button class="tb-btn" style="background:rgba(220,38,38,0.45)" onclick="disconnectRdp()">Disconnect RDP</button>
    </div>
    <div class="tb-status" id="tbStatus">Click icon &rarr; Press Open (or Double-Click)</div>
  </div>

  <script>
    const TOKEN = ${JSON.stringify(token)};
    function setStatus(t) { document.getElementById('tbStatus').textContent = t; }
    function closeModals() {
      document.querySelectorAll('.win-modal').forEach(m => m.classList.remove('open'));
    }
    function openCustomRdp() {
      closeModals();
      document.getElementById('rdpModal').classList.add('open');
      setTimeout(() => document.getElementById('cHost')?.focus(), 80);
    }
    async function openFiles() {
      closeModals();
      const box = document.getElementById('filesList');
      box.innerHTML = 'Loading Linux files...';
      document.getElementById('filesModal').classList.add('open');
      const r = await fetch('/api/files?token=' + encodeURIComponent(TOKEN));
      const d = await r.json();
      const rows = []
        .concat((d.rdpFiles || []).map(f => '<div class="file-row"><span>🖥️ ' + f.name + ' (' + (f.host || 'direct') + ')</span><button onclick="launchShortcut(\\'' + encodeURIComponent(f.name) + '\\', \\'' + (f.serverId || '') + '\\')">Connect RDP</button></div>'))
        .concat((d.userFiles || []).map(f => '<div class="file-row"><span>📄 ' + f.name + ' (' + f.size + ' B)</span><button onclick="viewFile(\\'' + encodeURIComponent(f.name) + '\\')">View</button></div>'));
      box.innerHTML = rows.length ? rows.join('') : '<p style="color:#94a3b8;font-size:12px">No files found.</p>';
    }
    async function viewFile(encName) {
      const name = decodeURIComponent(encName);
      const r = await fetch('/api/read-file?token=' + encodeURIComponent(TOKEN) + '&name=' + encodeURIComponent(name));
      const d = await r.json();
      closeModals();
      document.getElementById('fpTitle').textContent = name;
      document.getElementById('fpBody').textContent = d.content || d.error || '(empty)';
      document.getElementById('filePreviewModal').classList.add('open');
    }
    async function launchShortcut(encName, serverId) {
      const name = decodeURIComponent(encName);
      setStatus('Connecting RDP: ' + name + '...');
      const r = await fetch('/api/launch-rdp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, shortcut: name, serverId: serverId || null })
      });
      const d = await r.json();
      setStatus(d.success ? ('RDP Active: ' + name) : ('Failed: ' + d.error));
    }
    async function connectCustomRdp() {
      let host = (document.getElementById('cHost').value || '').trim();
      if (host.toLowerCase().indexOf('rdp://') === 0) host = host.slice(6);
      while (host.endsWith('/')) host = host.slice(0, -1);
      let port = ((document.getElementById('cPort') && document.getElementById('cPort').value) || '').trim();
      const colonIdx = host.lastIndexOf(':');
      if (colonIdx > 0 && /^[0-9]+$/.test(host.slice(colonIdx + 1))) {
        if (!port) port = host.slice(colonIdx + 1);
        host = host.slice(0, colonIdx);
      }
      if (!port) port = '3389';
      const username = document.getElementById('cUser').value.trim();
      const password = document.getElementById('cPass').value;
      const domain = document.getElementById('cDomain').value.trim();
      if (!host) { setStatus('Please enter RDP Host / IP'); return; }
      closeModals();
      setStatus('Connecting custom RDP ' + host + ':' + port + '...');
      const r = await fetch('/api/launch-rdp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, host, port, username, password, domain })
      });
      const d = await r.json();
      setStatus(d.success ? ('RDP Active: ' + host + ':' + port) : ('Failed: ' + d.error));
    }
    async function launchApp(app) {
      setStatus('Opening ' + app + '...');
      const r = await fetch('/api/launch-app', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, app })
      });
      const d = await r.json();
      if (d.builtinTerminal) {
        closeModals();
        document.getElementById('termModal').classList.add('open');
        setTimeout(() => document.getElementById('termCmd').focus(), 100);
        setStatus('Linux Terminal open');
        return;
      }
      setStatus(d.success ? ('Opened: ' + app) : ('Error: ' + (d.error || 'failed')));
    }
    async function runTermCmd() {
      const inp = document.getElementById('termCmd');
      const cmd = inp.value.trim();
      if (!cmd) return;
      inp.value = '';
      const out = document.getElementById('termOut');
      out.textContent += '\\n$ ' + cmd + '\\n';
      const r = await fetch('/api/term-exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, cmd })
      });
      const d = await r.json();
      out.textContent += (d.output || d.error || '') + '\\n';
      out.scrollTop = out.scrollHeight;
    }
    async function disconnectRdp() {
      await fetch('/api/disconnect-rdp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN })
      });
      setStatus('RDP disconnected — back on Desktop Home');
    }

    let selectedEl = null;
    function triggerIconElement(el) {
      if (!el) return;
      const action = el.dataset.action;
      const name = el.dataset.name;
      const sid = el.dataset.serverid;
      if (action === 'rdp') launchShortcut(encodeURIComponent(name), sid);
      else if (action === 'custom_rdp') openCustomRdp();
      else if (action === 'files') openFiles();
      else if (action === 'chrome') launchApp('chrome');
      else if (action === 'terminal') launchApp('terminal');
      else if (action === 'view_file') viewFile(encodeURIComponent(name));
    }
    function openSelectedIcon() { triggerIconElement(selectedEl); }

    document.querySelectorAll('.desk-icon').forEach(el => {
      el.addEventListener('click', () => {
        document.querySelectorAll('.desk-icon').forEach(x => x.classList.remove('selected'));
        el.classList.add('selected');
        selectedEl = el;
        const btn = document.getElementById('openSelBtn');
        btn.style.display = 'inline-block';
        btn.textContent = '▶ Open ' + (el.querySelector('.icon-label')?.textContent || '');
      });
      el.addEventListener('dblclick', () => triggerIconElement(el));
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') triggerIconElement(el); });
    });
  </script>
</body>
</html>`;
}

function resolveCompCode(req) {
    return (
        req?.headers?.compcode ||
        req?.query?.compcode ||
        req?.body?.compcode ||
        process.env.RPA_COMP_CODE ||
        process.env.RPA_COMP_CODE
    );
}

function normalizeProcessKey(raw, fallbackLabel = "") {
    const base = String(raw || fallbackLabel || `CUSTOM_${Date.now()}`)
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
    if (!base) return `CUSTOM_${Date.now()}`;
    return base.startsWith("CUSTOM_") ? base.slice(0, 80) : `CUSTOM_${base}`.slice(0, 80);
}

function expandStepVariables(raw, vars) {
    let out = String(raw || "")
        .replace(/\{\{\s*DATE_FROM\s*\}\}/gi, vars.dateFrom)
        .replace(/\{\{\s*DATE_UPTO\s*\}\}/gi, vars.dateUpto)
        .replace(/\{\{\s*MONTH_START\s*\}\}/gi, vars.monthStart)
        .replace(/\{\{\s*TODAY\s*\}\}/gi, vars.today)
        .replace(/\{\{\s*COMP_CODE\s*\}\}/gi, vars.compCode || process.env.RPA_COMP_CODE || "")
        .replace(/\{\{\s*APP_USER\s*\}\}/gi, vars.appUser || "admin")
        .replace(/\{\{\s*APP_PASS\s*\}\}/gi, vars.appPass || "")
        .replace(/\{\{\s*RDP_IP\s*\}\}/gi, vars.rdpIp || "")
        .replace(/\{\{\s*RDP_USER\s*\}\}/gi, vars.rdpUser || "Administrator")
        .replace(/\{\{\s*RDP_PASS\s*\}\}/gi, vars.rdpPass || "");

    const customVars = vars.customVars && typeof vars.customVars === "object" ? vars.customVars : {};
    for (const [k, v] of Object.entries(customVars)) {
        const keyEsc = String(k).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!keyEsc) continue;
        out = out.replace(new RegExp(`\\{\\{\\s*${keyEsc}\\s*\\}\\}`, "gi"), String(v ?? ""));
    }
    return out;
}

function buildRuntimeVars(options = {}) {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const yy = String(now.getFullYear()).slice(-2);
    const monthStart = `01/${mm}/${yy}`;
    const today = `${dd}/${mm}/${yy}`;
    const customVars = options.customVars && typeof options.customVars === "object" ? options.customVars : {};
    return {
        monthStart,
        today,
        dateFrom: options.dateFrom || monthStart,
        dateUpto: options.dateUpto || today,
        compCode: customVars.COMP_CODE || options.compCode || process.env.RPA_COMP_CODE || "",
        appUser: customVars.APP_USER || options.appUser || "admin",
        appPass: customVars.APP_PASS || options.appPass || "",
        rdpIp: customVars.RDP_IP || options.rdpIp || "",
        rdpUser: customVars.RDP_USER || options.rdpUser || "Administrator",
        rdpPass: customVars.RDP_PASS || options.rdpPass || "",
        customVars,
    };
}

function extractWorkflowVariables(steps = []) {
    const builtinDates = new Set(["DATE_FROM", "DATE_UPTO", "MONTH_START", "TODAY"]);
    const found = [];
    const seen = new Set();
    const textFields = ["text", "value", "dateFrom", "dateUpto", "to", "cc", "subject"];
    for (const st of Array.isArray(steps) ? steps : []) {
        for (const f of textFields) {
            const raw = String(st?.[f] || "");
            const matches = raw.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g);
            for (const m of matches) {
                const name = String(m[1] || "").trim().toUpperCase();
                if (!name || builtinDates.has(name) || seen.has(name)) continue;
                seen.add(name);
                found.push(name);
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// MSSQL Persistence: dbo.RPA_Custom_Workflows & dbo.RPA_Workflow_Runs
// ---------------------------------------------------------------------------
async function ensureStudioTables(compCode = rpaModel.DEFAULT_COMP_CODE) {
    const sequelize = await rpaModel.getSequelize(compCode);
    const sql = `
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Custom_Workflows' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Custom_Workflows (
                id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
                comp_code VARCHAR(20) NOT NULL DEFAULT 'devteam',
                process_key NVARCHAR(80) NOT NULL,
                label NVARCHAR(150) NOT NULL,
                description NVARCHAR(400) NULL,
                color VARCHAR(20) NOT NULL DEFAULT '#0EA5E9',
                server_id INT NULL,
                auto_login BIT NOT NULL DEFAULT 1,
                steps_json NVARCHAR(MAX) NOT NULL DEFAULT '[]',
                is_verified BIT NOT NULL DEFAULT 0,
                is_active BIT NOT NULL DEFAULT 1,
                last_run_at DATETIME2 NULL,
                last_run_status VARCHAR(40) NULL,
                last_run_summary NVARCHAR(1000) NULL,
                created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
            );
            CREATE UNIQUE INDEX UQ_RPA_Custom_Workflows_Key ON dbo.RPA_Custom_Workflows(comp_code, process_key);
        END;

        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Workflow_Runs' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Workflow_Runs (
                run_id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
                comp_code VARCHAR(20) NOT NULL DEFAULT 'devteam',
                workflow_id INT NULL,
                process_key NVARCHAR(80) NULL,
                workflow_label NVARCHAR(150) NULL,
                server_id INT NULL,
                server_name NVARCHAR(150) NULL,
                trigger_source VARCHAR(30) NOT NULL DEFAULT 'API',
                status VARCHAR(30) NOT NULL DEFAULT 'RUNNING',
                step_results_json NVARCHAR(MAX) NULL,
                started_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                completed_at DATETIME2 NULL,
                duration_ms BIGINT NULL,
                error_message NVARCHAR(2000) NULL
            );
            CREATE NONCLUSTERED INDEX IX_RPA_Workflow_Runs_Recent ON dbo.RPA_Workflow_Runs(comp_code, started_at DESC);
        END;

        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Dealer_Profiles' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Dealer_Profiles (
                id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
                comp_code VARCHAR(20) NOT NULL DEFAULT 'devteam',
                dealer_name NVARCHAR(120) NOT NULL,
                workflow_id INT NOT NULL,
                server_id INT NULL,
                variables_json NVARCHAR(MAX) NOT NULL DEFAULT '{}',
                is_active BIT NOT NULL DEFAULT 1,
                last_run_at DATETIME2 NULL,
                last_run_status VARCHAR(40) NULL,
                last_run_summary NVARCHAR(1000) NULL,
                created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
            );
        END;
    `;
    await sequelize.query(sql);
    return true;
}

function hydrateWorkflowRow(row) {
    if (!row) return null;
    let steps = [];
    try {
        const parsed = typeof row.steps_json === "string" ? JSON.parse(row.steps_json) : row.steps_json;
        if (Array.isArray(parsed)) steps = parsed;
    } catch (_) {}
    return {
        ...row,
        steps,
        auto_login: Boolean(row.auto_login),
        is_verified: Boolean(row.is_verified),
        is_active: Boolean(row.is_active),
    };
}

function hydrateRunRow(row) {
    if (!row) return null;
    let step_results = [];
    try {
        const parsed = typeof row.step_results_json === "string" ? JSON.parse(row.step_results_json) : row.step_results_json;
        if (Array.isArray(parsed)) step_results = parsed;
    } catch (_) {}
    return {
        ...row,
        step_results,
    };
}

async function listCustomWorkflows(compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    const rows = await sequelize.query(
        `SELECT * FROM dbo.RPA_Custom_Workflows WHERE comp_code = :compCode ORDER BY updated_at DESC, id DESC`,
        { replacements: { compCode }, type: QueryTypes.SELECT }
    );
    return (rows || []).map(hydrateWorkflowRow);
}

async function getCustomWorkflowById(id, compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    const rows = await sequelize.query(
        `SELECT TOP 1 * FROM dbo.RPA_Custom_Workflows WHERE id = :id AND comp_code = :compCode`,
        { replacements: { id: Number(id), compCode }, type: QueryTypes.SELECT }
    );
    return rows && rows[0] ? hydrateWorkflowRow(rows[0]) : null;
}

async function createCustomWorkflow(data, compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    const label = String(data.label || "").trim();
    if (!label) throw new Error("Workflow label is required.");
    const process_key = normalizeProcessKey(data.process_key, label);
    const steps = Array.isArray(data.steps) ? data.steps : [];

    const existing = await sequelize.query(
        `SELECT TOP 1 id FROM dbo.RPA_Custom_Workflows WHERE comp_code = :compCode AND process_key = :process_key`,
        { replacements: { compCode, process_key }, type: QueryTypes.SELECT }
    );
    const finalKey = existing && existing.length ? `${process_key}_${String(Date.now()).slice(-4)}` : process_key;

    const inserted = await sequelize.query(
        `
        INSERT INTO dbo.RPA_Custom_Workflows (
            comp_code, process_key, label, description, color, server_id, auto_login, steps_json, is_verified, is_active
        )
        OUTPUT INSERTED.*
        VALUES (
            :compCode, :process_key, :label, :description, :color, :server_id, :auto_login, :steps_json, :is_verified, :is_active
        )
        `,
        {
            replacements: {
                compCode,
                process_key: finalKey,
                label: label.slice(0, 150),
                description: data.description ? String(data.description).slice(0, 400) : null,
                color: String(data.color || "#0EA5E9").slice(0, 20),
                server_id: (data.server_id === 0 || data.server_id === "0" || String(data.server_id || "").toUpperCase() === "DESKTOP") ? 0 : (data.server_id ? Number(data.server_id) : null),
                auto_login: data.auto_login === false ? 0 : 1,
                steps_json: JSON.stringify(steps),
                is_verified: data.is_verified ? 1 : 0,
                is_active: data.is_active === false ? 0 : 1,
            },
            type: QueryTypes.SELECT,
        }
    );
    return inserted && inserted[0] ? hydrateWorkflowRow(inserted[0]) : null;
}

async function updateCustomWorkflow(id, data, compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    const existing = await getCustomWorkflowById(id, compCode);
    if (!existing) throw new Error("Custom workflow not found.");

    const label = data.label !== undefined ? String(data.label).trim() : existing.label;
    const steps = Array.isArray(data.steps) ? data.steps : existing.steps;

    await sequelize.query(
        `
        UPDATE dbo.RPA_Custom_Workflows
        SET label = :label,
            description = :description,
            color = :color,
            server_id = :server_id,
            auto_login = :auto_login,
            steps_json = :steps_json,
            is_verified = :is_verified,
            is_active = :is_active,
            updated_at = SYSUTCDATETIME()
        WHERE id = :id AND comp_code = :compCode
        `,
        {
            replacements: {
                id: Number(id),
                compCode,
                label: label.slice(0, 150),
                description: data.description !== undefined ? String(data.description || "").slice(0, 400) : existing.description,
                color: String(data.color || existing.color || "#0EA5E9").slice(0, 20),
                server_id: data.server_id !== undefined ? ((data.server_id === 0 || data.server_id === "0" || String(data.server_id || "").toUpperCase() === "DESKTOP") ? 0 : (data.server_id ? Number(data.server_id) : null)) : existing.server_id,
                auto_login: data.auto_login !== undefined ? (data.auto_login ? 1 : 0) : (existing.auto_login ? 1 : 0),
                steps_json: JSON.stringify(steps),
                is_verified: data.is_verified !== undefined ? (data.is_verified ? 1 : 0) : (existing.is_verified ? 1 : 0),
                is_active: data.is_active !== undefined ? (data.is_active ? 1 : 0) : (existing.is_active ? 1 : 0),
            },
        }
    );
    return getCustomWorkflowById(id, compCode);
}

async function deleteCustomWorkflow(id, compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    await sequelize.query(
        `DELETE FROM dbo.RPA_Custom_Workflows WHERE id = :id AND comp_code = :compCode`,
        { replacements: { id: Number(id), compCode } }
    );
    return true;
}

function deleteRunScreenshots(stepResultsJson) {
    try {
        const list = typeof stepResultsJson === "string" ? JSON.parse(stepResultsJson) : stepResultsJson;
        for (const sr of Array.isArray(list) ? list : []) {
            if (sr?.screenshot) {
                const fp = path.join(SCREENSHOT_DIR, path.basename(sr.screenshot));
                if (fs.existsSync(fp)) fs.unlinkSync(fp);
            }
        }
    } catch (_) {}
}

async function cleanupOldRuns(compCode = rpaModel.DEFAULT_COMP_CODE, days = 2) {
    try {
        const sequelize = await rpaModel.getSequelize(compCode);
        const oldRows = await sequelize.query(
            `SELECT run_id, step_results_json FROM dbo.RPA_Workflow_Runs WHERE comp_code = :compCode AND started_at < DATEADD(DAY, -:days, SYSUTCDATETIME())`,
            { replacements: { compCode, days: Number(days) || 2 }, type: QueryTypes.SELECT }
        );
        if (oldRows && oldRows.length > 0) {
            for (const r of oldRows) deleteRunScreenshots(r.step_results_json);
            await sequelize.query(
                `DELETE FROM dbo.RPA_Workflow_Runs WHERE comp_code = :compCode AND started_at < DATEADD(DAY, -:days, SYSUTCDATETIME())`,
                { replacements: { compCode, days: Number(days) || 2 } }
            );
        }
    } catch (_) {}
}

async function listWorkflowRuns(compCode = rpaModel.DEFAULT_COMP_CODE, workflowId = null, limit = 25) {
    await ensureStudioTables(compCode);
    await cleanupOldRuns(compCode, 2);
    const sequelize = await rpaModel.getSequelize(compCode);
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    const whereWf = workflowId ? ` AND workflow_id = :workflowId` : "";
    const rows = await sequelize.query(
        `SELECT TOP (${safeLimit}) * FROM dbo.RPA_Workflow_Runs WHERE comp_code = :compCode ${whereWf} ORDER BY run_id DESC`,
        {
            replacements: { compCode, workflowId: workflowId ? Number(workflowId) : null },
            type: QueryTypes.SELECT,
        }
    );
    return (rows || []).map(hydrateRunRow);
}

// ---------------------------------------------------------------------------
// Plain Hindi / Hinglish / English Instruction Parser -> Structured Step Cards
// ---------------------------------------------------------------------------
function normalizeXdoKey(rawKey) {
    const s = String(rawKey || "").trim();
    if (!s) return "Return";
    const lower = s.toLowerCase().replace(/\s+/g, "");
    if (/^(enter|return)$/.test(lower)) return "Return";
    if (/^(esc|escape)$/.test(lower)) return "Escape";
    if (/^tab$/.test(lower)) return "Tab";
    if (/^space$/.test(lower)) return "space";
    if (/^backspace$/.test(lower)) return "BackSpace";
    const ctrl = lower.match(/^(?:ctrl|control)\+([a-z0-9]+)$/);
    if (ctrl) return `Control_L+${ctrl[1].length === 1 ? ctrl[1] : ctrl[1].toUpperCase()}`;
    const alt = lower.match(/^alt\+([a-z0-9]+)$/);
    if (alt) return `Alt+${alt[1]}`;
    const win = lower.match(/^(?:win|super|meta)\+([a-z0-9]+)$/);
    if (win) return `Super_L+${win[1]}`;
    const fkey = lower.match(/^f(\d{1,2})$/);
    if (fkey) return `F${fkey[1]}`;
    return s;
}

function parseInstructionsToSteps(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return [];

    // Split by newlines or '->' arrow chains while preserving quoted phrases
    const rawLines = text
        .split(/\r?\n/)
        .flatMap((line) => line.split(/\s*->\s*|\s*=>\s*/))
        .map((l) => l.replace(/^\s*(?:step\s*\d+[:.)\-]?|\d+[:.)\-]|[-*•])\s*/i, "").trim())
        .filter(Boolean);

    const steps = [];
    const knownTokens = [
        "Cost-Sheet (ICM)",
        "Cost-Sheet",
        "ICM Register",
        "Delivery Register",
        "User Log Report",
        "Outstanding (Dr.)",
        "Outstanding",
        "Insurance Ledger",
        "Module Integration",
        "Pre-Sales",
        "Reports",
        "PrintView",
        "Delv.Date",
        "DMS Invoice",
        "ICM Date",
        "E-Mail",
        "Excel Sheet",
        "BND",
        "OK",
        "Cancel",
        "Yes",
    ];

    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        const id = `step_${Date.now()}_${i + 1}`;
        const quoted = line.match(/["']([^"']{2,80})["']/);
        const extractedKnown = knownTokens.find((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(line));
        const guessedTarget = (quoted && quoted[1]) || extractedKnown || "";

        // 1. Date Range fill
        if (/date\s*from|date\s*upto|date\s*range|\bdates\b|tarikh/i.test(line)) {
            steps.push({
                id,
                type: "FILL_DATES",
                label: "Fill Date Range ({{DATE_FROM}} .. {{DATE_UPTO}})",
                dateFrom: "{{DATE_FROM}}",
                dateUpto: "{{DATE_UPTO}}",
                timeoutMs: 15000,
                stopOnDryRun: false,
            });
            continue;
        }

        // 2. Wait for text / screen / popup
        if (/wait|ruko|intezar|khulne|appear/i.test(line)) {
            const waitTarget = guessedTarget || line.replace(/\b(wait|for|ruko|intezar|karo|screen|popup|khulne|ka)\b/gi, "").trim() || "PrintView";
            const secMatch = line.match(/(\d+)\s*(?:s|sec|seconds?)\b/i);
            steps.push({
                id,
                type: "WAIT_FOR_TEXT",
                label: `Wait for "${waitTarget}"`,
                text: waitTarget,
                region: "full",
                timeoutMs: secMatch ? Math.min(180000, Number(secMatch[1]) * 1000) : 30000,
                stopOnDryRun: false,
            });
            continue;
        }

        // 3. Popup confirm
        if (/confirm|popup|security\s*warning|yes\s*\/\s*ok/i.test(line)) {
            steps.push({
                id,
                type: "POPUP_CONFIRM",
                label: "Handle Confirmation / Popup (Yes / Run / OK)",
                text: guessedTarget || "Yes",
                timeoutMs: 12000,
                stopOnDryRun: false,
            });
            continue;
        }

        // 3b. Send Email with latest downloaded file
        if (/send\s*e?-?mail|mail\s*bhejo|email\s*bhejo/i.test(line)) {
            steps.push({
                id,
                type: "SEND_EMAIL",
                label: "Send Email (Latest Download -> {{MAIL_TO}})",
                to: "{{MAIL_TO}}",
                cc: "{{MAIL_CC}}",
                subject: "{{MAIL_SUBJECT}}",
                filePattern: "",
                stopOnDryRun: true,
            });
            continue;
        }

        // 4. Key press / shortcut
        const keyComboMatch = line.match(/\b((?:ctrl|control|alt)\s*\+\s*[a-z0-9]+|f[1-9]|f1[0-2]|enter|return|escape|esc|tab)\b/i);
        if (keyComboMatch && /press|dabao|send|shortcut|key/i.test(line)) {
            const normKey = normalizeXdoKey(keyComboMatch[1]);
            steps.push({
                id,
                type: "PRESS_KEY",
                label: `Press Key "${normKey}"`,
                key: normKey,
                waitMs: 500,
                stopOnDryRun: false,
            });
            continue;
        }

        // 5. Type text
        if (/^\s*(?:type|likho|input)\b/i.test(line) || (/type|likho/i.test(line) && quoted)) {
            const val = quoted ? quoted[1] : line.replace(/\b(type|likho|input|karo|box|me)\b/gi, "").trim();
            steps.push({
                id,
                type: "TYPE_TEXT",
                label: `Type "${val}"`,
                value: val,
                clearFirst: true,
                waitMs: 400,
                stopOnDryRun: false,
            });
            continue;
        }

        // 6. Double click
        if (/double\s*click|dubble|dbl\s*click/i.test(line)) {
            const tgt = guessedTarget || line.replace(/\b(double|dubble|dbl|click|par|karo|icon)\b/gi, "").trim();
            steps.push({
                id,
                type: "DOUBLE_CLICK_TEXT",
                label: `Double-Click "${tgt}"`,
                text: tgt,
                region: "full",
                timeoutMs: 15000,
                stopOnDryRun: false,
            });
            continue;
        }

        // 7. Default: CLICK_TEXT (Menu / Sidebar / Radio / Button)
        const region = /sidebar|right\s*bar|side\s*bar|cost/i.test(line)
            ? "sidebar"
            : /menu|top\s*bar|menubar|reports|module/i.test(line)
            ? "menubar"
            : /dialog|popup|radio|button|printview|e-?mail|bnd|delv/i.test(line)
            ? "dialog"
            : "full";

        const cleanedTarget =
            guessedTarget ||
            line
                .replace(/\b(right|left|sidebar|side\s*bar|menubar|menu|par|me|pe|ke|andar|se|click|kholo|open|select|dabao|karo|fir|phir|button|radio|the|on|in|and|then)\b/gi, " ")
                .replace(/\s+/g, " ")
                .trim();

        const finalTarget = cleanedTarget || line;
        const isSubmitEmail = /e-?mail|\bok\b/i.test(finalTarget);

        steps.push({
            id,
            type: "CLICK_TEXT",
            label: `Click "${finalTarget}"`,
            text: finalTarget,
            region,
            timeoutMs: 15000,
            stopOnDryRun: isSubmitEmail,
        });
    }

    return steps;
}

// ---------------------------------------------------------------------------
// Linux Xvfb + Openbox + FreeRDP + xdotool + Tesseract Runtime Helper
// ---------------------------------------------------------------------------
function findBinary(name) {
    const envPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
    for (const dir of envPath.split(":")) {
        if (!dir) continue;
        const p = path.join(dir, name);
        try {
            fs.accessSync(p, fs.constants.X_OK);
            return p;
        } catch (_) {}
    }
    return null;
}

function displayInUse(n) {
    const lock = `/tmp/.X${n}-lock`;
    if (!fs.existsSync(lock)) return fs.existsSync(`/tmp/.X11-unix/X${n}`);
    try {
        const pid = parseInt(fs.readFileSync(lock, "utf8").trim(), 10);
        if (!pid) return true;
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code !== "ESRCH";
    }
}

function runCmd(cmd, args, { envObj = process.env, input = null, timeout = 20000 } = {}) {
    return new Promise((resolve) => {
        const child = spawn(cmd, args, { env: envObj, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let done = false;
        const timer = setTimeout(() => {
            if (!done) {
                stderr += `\n[timeout ${timeout}ms]`;
                try { child.kill("SIGKILL"); } catch (_) {}
            }
        }, timeout);
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("error", (err) => { stderr += err.message; });
        child.on("close", (code) => {
            done = true;
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
        child.stdin.on("error", () => {});
        if (input !== null) child.stdin.write(input);
        child.stdin.end();
    });
}

async function createLinuxRdpSession(server = null, { autoLogin = false, compCode = rpaModel.DEFAULT_COMP_CODE, startMode = "desktop", onLog = () => {}, onFrame = () => {}, onCursor = () => {} } = {}) {
    if (process.platform === "win32") {
        throw new Error("Interactive Linux Xvfb/xfreerdp session requires the Linux UAT server (current OS is Windows). You can still build, parse, and save workflows here and run live RDP sessions on the Linux server.");
    }

    const missing = ["Xvfb", "openbox", XFREERDP_BIN, "xdotool", "import"].filter((b) => !findBinary(b));
    if (missing.length) {
        throw new Error(`Missing required Linux binaries: ${missing.join(", ")}`);
    }

    let rdp = { host: "", port: "3389", alias: "" };
    if (server) {
        rdp = readRdpFile(server.shortcut_name || server.server_name || "", server.server_ip || "");
        if (server.server_ip) {
            const [dbHost, dbPort] = String(server.server_ip).trim().split(":");
            if (dbHost) {
                rdp.host = dbHost;
                if (dbPort) rdp.port = dbPort;
            }
        }
    }

    const sessionId = `studio_${crypto.randomBytes(6).toString("hex")}`;
    const desktopToken = crypto.randomBytes(16).toString("hex");
    const tmpDir = getSessionDir(sessionId);
    const cmdDir = path.join(tmpDir, "commands");
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(cmdDir, { recursive: true });
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

    const metaPath = path.join(tmpDir, "meta.json");
    const eventsPath = path.join(tmpDir, "events.jsonl");
    const framePath = path.join(tmpDir, "latest.jpg");
    const cursorPath = path.join(tmpDir, "cursor.json");

    writeJsonAtomic(metaPath, {
        id: sessionId,
        ownerPid: process.pid,
        compCode,
        startMode,
        serverName: server ? (server.server_name || server.shortcut_name || "") : "Linux Desktop Home",
        host: rdp.host || "localhost",
        port: rdp.port || "",
        closed: false,
        error: null,
        createdAt: Date.now(),
    });

    const s = {
        id: sessionId,
        desktopToken,
        compCode,
        startMode,
        server,
        rdp,
        tmpDir,
        cmdDir,
        metaPath,
        eventsPath,
        framePath,
        cursorPath,
        display: null,
        procs: {},
        desktopServer: null,
        desktopPort: null,
        desktopBrowser: null,
        openboxRcPath: null,
        xfreerdpLines: [],
        xfreerdpExit: null,
        closed: false,
        clients: new Set(),
        logs: [],
        latestFrame: null,
        cursor: { x: Math.round(SCREEN_W / 2), y: Math.round(SCREEN_H / 2), kind: "move", at: 0, seq: 0 },
        lastActivityAt: Date.now(),
        hasTesseract: !!findBinary("tesseract"),
        hasConvert: !!findBinary("convert"),
        liveLoopActive: false,
        liveTimer: null,
        liveInFlight: false,
        idleTimer: null,
        cmdTimer: null,
        lastDiskFrameAt: 0,
    };

    const env = () => (s.display !== null ? { ...process.env, DISPLAY: `:${s.display}` } : process.env);

    const log = (msg, level = "info") => {
        const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
        console.log(`[RPA-STUDIO][${sessionId}] ${line}`);
        s.logs.push(line);
        if (s.logs.length > 500) s.logs.shift();
        try { onLog(line, level); } catch (_) {}
        const evt = { type: "log", message: line, level, timestamp: new Date().toISOString() };
        try { fs.appendFileSync(eventsPath, JSON.stringify(evt) + "\n", "utf8"); } catch (_) {}
        for (const res of s.clients) {
            if (!res.writableEnded) {
                try {
                    res.write(`data: ${JSON.stringify(evt)}\n\n`);
                } catch (_) {}
            }
        }
    };

    const broadcast = (payload) => {
        if (payload?.type === "error") {
            try { fs.appendFileSync(eventsPath, JSON.stringify(payload) + "\n", "utf8"); } catch (_) {}
            writeJsonAtomic(metaPath, {
                id: sessionId,
                ownerPid: process.pid,
                serverName: server ? (server.server_name || server.shortcut_name || "") : "Linux Desktop Home",
                host: rdp.host || "localhost",
                port: rdp.port || "",
                closed: s.closed,
                error: payload.message || "Unknown session error",
                createdAt: Date.now(),
            });
        }
        for (const res of s.clients) {
            if (!res.writableEnded) {
                try {
                    res.write(`data: ${JSON.stringify(payload)}\n\n`);
                } catch (_) {}
            }
        }
    };

    const emitCursor = (x, y, kind = "move") => {
        s.cursor = {
            x: Math.max(0, Math.min(SCREEN_W, Math.round(x))),
            y: Math.max(0, Math.min(SCREEN_H, Math.round(y))),
            kind,
            at: Date.now(),
            seq: (s.cursor.seq || 0) + 1,
        };
        writeJsonAtomic(cursorPath, s.cursor);
        try { onCursor(s.cursor); } catch (_) {}
        broadcast({ type: "cursor", ...s.cursor });
    };

    const xdo = (args, opts = {}) => runCmd("xdotool", args, { envObj: env(), ...opts });

    async function click(x, y, kind = "click") {
        s.lastActivityAt = Date.now();
        const sx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const sy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));
        emitCursor(sx, sy, kind);
        if (kind === "dblclick") {
            const res = await xdo(["-"], {
                input: `mousemove ${sx} ${sy}\nsleep 0.035\nmousedown 1\nsleep 0.035\nmouseup 1\nsleep 0.045\nmousedown 1\nsleep 0.035\nmouseup 1\n`,
                timeout: 4500,
            });
            if (res.code !== 0) await xdo(["mousemove", String(sx), String(sy), "click", "--repeat", "2", "--delay", "60", "1"]);
        } else if (kind === "rightclick") {
            await xdo(["mousemove", String(sx), String(sy), "click", "3"], { timeout: 4500 });
        } else {
            const res = await xdo(["-"], {
                input: `mousemove ${sx} ${sy}\nsleep 0.035\nmousedown 1\nsleep 0.055\nmouseup 1\n`,
                timeout: 4500,
            });
            if (res.code !== 0) await xdo(["mousemove", String(sx), String(sy), "click", "1"]);
        }
        await sleep(35);
        return { x: sx, y: sy };
    }

    async function scrollWheel(x, y, deltaY = 0) {
        s.lastActivityAt = Date.now();
        const sx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const sy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));
        const btn = Number(deltaY) < 0 ? "4" : "5";
        await xdo(["mousemove", String(sx), String(sy), "click", "--repeat", "3", btn], { timeout: 3000 });
    }

    async function dragMouse(x1, y1, x2, y2) {
        s.lastActivityAt = Date.now();
        const sx1 = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x1) || 0)));
        const sy1 = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y1) || 0)));
        const sx2 = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x2) || 0)));
        const sy2 = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y2) || 0)));
        emitCursor(sx2, sy2, "drag");
        await xdo(["-"], {
            input: `mousemove ${sx1} ${sy1}\nmousedown 1\nsleep 0.06\nmousemove ${sx2} ${sy2}\nsleep 0.06\nmouseup 1\n`,
            timeout: 4500,
        });
    }

    async function keyPress(...keys) {
        s.lastActivityAt = Date.now();
        await xdo(["key", "--delay", "15", ...keys.map(normalizeXdoKey)]);
    }

    async function typeText(text) {
        s.lastActivityAt = Date.now();
        if (!text) return;
        const probe = await xdo(["type", "--file", "/dev/null"]);
        if (probe.code === 0) {
            await xdo(["type", "--delay", "20", "--file", "-"], { input: String(text), timeout: 6000 + String(text).length * 100 });
        } else {
            await xdo(["type", "--delay", "20", String(text)], { timeout: 6000 + String(text).length * 100 });
        }
    }

    async function captureFullPng(tag = "frame") {
        if (s.closed || s.display === null) return null;
        const file = path.join(s.tmpDir, `${tag}_${Date.now()}.png`);
        const r = await runCmd("import", ["-window", "root", file], { envObj: env(), timeout: 8000 });
        if (r.code === 0 && fs.existsSync(file)) return file;
        return null;
    }

    async function ocrWordsOnFile(file, rect = null, { scale = 2, psm = "11", negate = false } = {}) {
        if (!file || !s.hasTesseract) return [];
        let src = file;
        let tmpCrop = null;
        let rx = 0;
        let ry = 0;
        try {
            if (rect && s.hasConvert) {
                const [rw, rh, ox, oy] = rect;
                rx = Math.max(0, Math.round(ox));
                ry = Math.max(0, Math.round(oy));
                tmpCrop = path.join(s.tmpDir, `ocr_${process.pid}_${Date.now()}.png`);
                const args = [
                    file,
                    "-crop", `${Math.max(20, Math.round(rw))}x${Math.max(20, Math.round(rh))}+${rx}+${ry}`,
                    "+repage",
                    "-colorspace", "Gray",
                    ...(negate ? ["-negate", "-level", "20%,85%"] : []),
                    "-resize", `${scale * 100}%`,
                    tmpCrop,
                ];
                const cr = await runCmd("convert", args, { timeout: 8000 });
                if (cr.code === 0 && fs.existsSync(tmpCrop)) src = tmpCrop;
            }
            const tRes = await runCmd("tesseract", [src, "stdout", "--psm", String(psm), "tsv"], { timeout: 10000 });
            if (tRes.code !== 0) return [];
            const lines = tRes.stdout.split(/\r?\n/).slice(1);
            const words = [];
            for (const line of lines) {
                const cols = line.split("\t");
                if (cols.length < 12) continue;
                const word = (cols[11] || "").trim();
                const conf = Number(cols[10]);
                if (!word || conf < 15) continue;
                const mult = src === tmpCrop ? scale : 1;
                words.push({
                    text: word,
                    x: rx + Math.round(Number(cols[6]) / mult),
                    y: ry + Math.round(Number(cols[7]) / mult),
                    w: Math.max(4, Math.round(Number(cols[8]) / mult)),
                    h: Math.max(4, Math.round(Number(cols[9]) / mult)),
                    conf,
                });
            }
            return words;
        } finally {
            if (tmpCrop) {
                try { fs.unlinkSync(tmpCrop); } catch (_) {}
            }
        }
    }

    function regionToRect(regionName = "full") {
        const r = String(regionName || "full").toLowerCase();
        if (r === "sidebar") return [180, SCREEN_H - 60, SCREEN_W - 180, 30];
        if (r === "menubar") return [SCREEN_W, 95, 0, 0];
        if (r === "dialog") return [760, 480, 300, 140];
        if (r === "top") return [SCREEN_W, 240, 0, 0];
        return [SCREEN_W, SCREEN_H, 0, 0];
    }

    async function findTextOnScreen(targetText, region = "full", matchIndex = 1) {
        const shot = await captureFullPng("ocr_find");
        if (!shot) return { found: false, shot: null, allText: "" };
        const escaped = String(targetText || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!escaped) return { found: false, shot, allText: "" };
        const tokens = String(targetText || "").trim().split(/\s+/).filter(Boolean);
        const searchRect = regionToRect(region);
        const wantIdx = Number(matchIndex) || 1;

        const searchPasses = [
            { rect: searchRect, scale: 2, psm: "11", negate: false },
            { rect: searchRect, scale: 2, psm: "11", negate: true },
            { rect: searchRect, scale: 3, psm: "6", negate: true },
        ];
        if (region !== "full") {
            searchPasses.push({ rect: [SCREEN_W, SCREEN_H, 0, 0], scale: 2, psm: "11", negate: false });
        }

        let lastAllText = "";
        for (const p of searchPasses) {
            const words = await ocrWordsOnFile(shot, p.rect, p);
            lastAllText = words.map((w) => w.text).join(" ");
            const hits = [];
            const pushHit = (h) => {
                if (!hits.some((e) => Math.abs(e.x - h.x) <= 18 && Math.abs(e.y - h.y) <= 14)) hits.push(h);
            };

            const normalizeOcrToken = (t) =>
                t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[Il1|]/g, "[Il1|]");

            if (tokens.length === 1) {
                const re = new RegExp(normalizeOcrToken(tokens[0]), "i");
                for (const w of words) {
                    if (re.test(w.text)) {
                        pushHit({ x: Math.round(w.x + w.w / 2), y: Math.round(w.y + w.h / 2), matchedText: w.text });
                    }
                }
            } else {
                const tokenRegexes = tokens.map((t) => new RegExp(normalizeOcrToken(t), "i"));
                const joinedRe = new RegExp(tokens.map((t) => normalizeOcrToken(t)).join("[\\s\\W]*"), "i");
                for (let i = 0; i < words.length; i++) {
                    if (!tokenRegexes[0].test(words[i].text)) continue;

                    const rowWords = words
                        .filter((w) => Math.abs(w.y - words[i].y) <= 14 && w.x >= words[i].x - 12 && w.x <= words[i].x + 300)
                        .sort((a, b) => a.x - b.x);
                    const rowJoined = rowWords.map((w) => w.text).join(" ");
                    if (joinedRe.test(rowJoined)) {
                        const startIdx = Math.max(0, rowWords.findIndex((w) => w === words[i]));
                        const matchedSlice = rowWords.slice(startIdx, startIdx + tokens.length);
                        const first = matchedSlice[0] || words[i];
                        const last = matchedSlice[matchedSlice.length - 1] || first;
                        pushHit({ x: Math.round((first.x + last.x + last.w) / 2), y: Math.round(first.y + first.h / 2), matchedText: rowJoined });
                        continue;
                    }

                    const stackWords = words
                        .filter((w) => Math.abs(w.x - words[i].x) <= 90 && w.y >= words[i].y - 6 && w.y <= words[i].y + 48)
                        .sort((a, b) => (Math.abs(a.y - b.y) <= 10 ? a.x - b.x : a.y - b.y));
                    const stackJoined = stackWords.map((w) => w.text).join(" ");
                    if (joinedRe.test(stackJoined)) {
                        const minX = Math.min(...stackWords.map((w) => w.x));
                        const maxX = Math.max(...stackWords.map((w) => w.x + w.w));
                        const minY = Math.min(...stackWords.map((w) => w.y));
                        const maxY = Math.max(...stackWords.map((w) => w.y + w.h));
                        pushHit({ x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2), matchedText: stackJoined });
                    }
                }
            }

            if (hits.length > 0) {
                hits.sort((a, b) => (Math.abs(a.y - b.y) <= 12 ? a.x - b.x : a.y - b.y));
                const chosen = wantIdx < 0 ? hits[hits.length - 1] : hits[wantIdx - 1];
                if (chosen) {
                    return { found: true, ...chosen, shot, allText: lastAllText };
                }
            }
        }
        return { found: false, shot, allText: lastAllText };
    }

    async function ocrLabelAtPoint(x, y) {
        const shot = await captureFullPng("rec_click");
        if (!shot || !s.hasTesseract) return { label: "", shot };
        const cropW = 240;
        const cropH = 72;
        const cropX = Math.max(0, Math.min(SCREEN_W - cropW, Math.round(x - cropW / 2)));
        const cropY = Math.max(0, Math.min(SCREEN_H - cropH, Math.round(y - cropH / 2)));
        const words = await ocrWordsOnFile(shot, [cropW, cropH, cropX, cropY], { scale: 2, psm: "11" });
        const wordsNeg = words.length ? [] : await ocrWordsOnFile(shot, [cropW, cropH, cropX, cropY], { scale: 2, psm: "11", negate: true });
        const pool = words.length ? words : wordsNeg;
        if (!pool.length) return { label: "", shot };

        // Pick words vertically aligned near cursor Y and horizontally close to X
        const nearby = pool
            .filter((w) => Math.abs(w.y + w.h / 2 - y) <= 22 && Math.abs(w.x + w.w / 2 - x) <= 105)
            .sort((a, b) => a.x - b.x);
        const label = (nearby.length ? nearby : pool)
            .map((w) => w.text)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 60);
        return { label, shot };
    }

    async function startDisplayAndRdp() {
        // 1. Start Xvfb
        for (let n = STUDIO_DISPLAY_START; n < STUDIO_DISPLAY_START + 80; n++) {
            if (displayInUse(n)) continue;
            const xvfb = spawn("Xvfb", [`:${n}`, "-screen", "0", `${SCREEN_W}x${SCREEN_H}x24`, "-nolisten", "tcp", "-noreset"], {
                stdio: ["ignore", "ignore", "pipe"],
            });
            s.display = n;
            s.procs.xvfb = xvfb;
            const end = Date.now() + 4000;
            let ok = false;
            while (Date.now() < end && xvfb.exitCode === null) {
                await sleep(150);
                const probe = await xdo(["getdisplaygeometry"], { timeout: 2000 });
                if (probe.code === 0) {
                    ok = true;
                    break;
                }
            }
            if (ok) {
                log(`Xvfb :${n} started (${SCREEN_W}x${SCREEN_H})`);
                break;
            }
            try { xvfb.kill("SIGKILL"); } catch (_) {}
            s.display = null;
        }
        if (s.display === null) throw new Error("No free Xvfb display available for Studio.");

        // 2. Start borderless Openbox
        const rcPath = path.join(s.tmpDir, `openbox_${sessionId}.xml`);
        fs.writeFileSync(
            rcPath,
            `<?xml version="1.0" encoding="UTF-8"?><openbox_config xmlns="http://openbox.org/3.4/rc"><applications><application class="*"><decor>no</decor></application></applications></openbox_config>`,
            "utf8"
        );
        s.openboxRcPath = rcPath;
        const ob = spawn("openbox", ["--config-file", rcPath], { env: env(), stdio: ["ignore", "ignore", "ignore"] });
        s.procs.openbox = ob;
        await sleep(900);
        if (findBinary("setxkbmap")) await runCmd("setxkbmap", ["-display", `:${s.display}`, "us"], { envObj: env() });
        if (findBinary("xsetroot")) await runCmd("xsetroot", ["-solid", "#0f2b4c"], { envObj: env() });

        // 3. Start Live Video Stream loop (ffmpeg 15 FPS -> JPEG, plus scrot/import fallback & cross-worker frame file)
        s.liveLoopActive = true;
        const publishFrameBuffer = (frameBuf) => {
            if (!frameBuf || frameBuf.length < 100 || s.closed) return;
            const dataUri = `data:image/jpeg;base64,${frameBuf.toString("base64")}`;
            s.latestFrame = dataUri;
            const now = Date.now();
            if (now - (s.lastDiskFrameAt || 0) >= 65) {
                s.lastDiskFrameAt = now;
                const tmpF = `${framePath}.${process.pid}.tmp`;
                fs.promises.writeFile(tmpF, frameBuf)
                    .then(() => fs.promises.rename(tmpF, framePath))
                    .catch(() => {});
            }
            try { onFrame(dataUri, { cursor: s.cursor }); } catch (_) {}
            broadcast({ type: "frame", image: dataUri, cursor: s.cursor });
        };

        const startFallbackPollingLoop = () => {
            const hasScrot = !!findBinary("scrot");
            const tick = async () => {
                if (!s.liveLoopActive || s.closed || s.display === null) return;
                if (!s.liveInFlight) {
                    s.liveInFlight = true;
                    try {
                        const tmpJpg = path.join(s.tmpDir, `poll_${process.pid}.jpg`);
                        const r = hasScrot
                            ? await runCmd("scrot", ["-z", "-p", "-q", "58", "-o", tmpJpg], { envObj: env(), timeout: 2500 })
                            : await runCmd("import", ["-window", "root", "-sample", "960x542", "-quality", "58", tmpJpg], { envObj: env(), timeout: 2500 });
                        if (r.code === 0 && fs.existsSync(tmpJpg)) {
                            const buf = await fs.promises.readFile(tmpJpg);
                            publishFrameBuffer(buf);
                        }
                        try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch (_) {}
                    } catch (_) {
                    } finally {
                        s.liveInFlight = false;
                    }
                }
                if (s.liveLoopActive && !s.closed) {
                    s.liveTimer = setTimeout(tick, 90);
                    if (s.liveTimer.unref) s.liveTimer.unref();
                }
            };
            tick();
        };

        let ffFrames = 0;
        if (findBinary("ffmpeg")) {
            const ff = spawn(
                "ffmpeg",
                ["-loglevel", "error", "-f", "x11grab", "-framerate", "15", "-draw_mouse", "1", "-video_size", `${SCREEN_W}x${SCREEN_H}`, "-i", `:${s.display}`, "-vf", "scale=1280:720", "-c:v", "mjpeg", "-q:v", "5", "-f", "image2pipe", "-"],
                { env: env(), stdio: ["ignore", "pipe", "pipe"] }
            );
            s.procs.ffmpeg = ff;
            let acc = Buffer.alloc(0);
            let lastEmit = 0;
            ff.stdout.on("data", (chunk) => {
                if (!s.liveLoopActive || s.closed) return;
                acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
                if (acc.length > 3 * 1024 * 1024) acc = acc.slice(-1024 * 1024);
                while (true) {
                    const soi = acc.indexOf(Buffer.from([0xff, 0xd8]));
                    if (soi < 0) { acc = Buffer.alloc(0); break; }
                    if (soi > 0) acc = acc.slice(soi);
                    const eoi = acc.indexOf(Buffer.from([0xff, 0xd9]), 2);
                    if (eoi < 0) break;
                    const frameBuf = acc.slice(0, eoi + 2);
                    acc = acc.slice(eoi + 2);
                    const now = Date.now();
                    if (now - lastEmit >= 65) {
                        lastEmit = now;
                        ffFrames++;
                        publishFrameBuffer(frameBuf);
                    }
                }
            });
            ff.on("error", () => {
                if (s.procs.ffmpeg === ff) s.procs.ffmpeg = null;
                if (s.liveLoopActive && !s.closed && ffFrames === 0) startFallbackPollingLoop();
            });
            const ffWatch = setTimeout(() => {
                if (s.liveLoopActive && !s.closed && ffFrames === 0) {
                    try { ff.kill("SIGKILL"); } catch (_) {}
                    s.procs.ffmpeg = null;
                    startFallbackPollingLoop();
                }
            }, 2500);
            if (ffWatch.unref) ffWatch.unref();
        } else {
            startFallbackPollingLoop();
        }

        // 4. Launch Desktop Home UI (unless explicitly skipped) or Direct RDP
        async function disconnectRdp() {
            if (s.procs.xfreerdp) {
                try { s.procs.xfreerdp.kill("SIGKILL"); } catch (_) {}
                s.procs.xfreerdp = null;
                s.xfreerdpExit = null;
                log("🔌 Active RDP disconnected — returned to Linux Desktop Home.");
            }
        }

        async function launchRdpConnection({ shortcut = "", serverId = null, host = "", port = "3389", username = "", password = "", domain = "" } = {}) {
            await disconnectRdp();

            const allServers = await rpaModel.getVynfinanceServers(compCode).catch(() => []);
            let srv = serverId ? allServers.find((x) => Number(x.id) === Number(serverId)) : null;
            if (!srv && shortcut) {
                const clean = String(shortcut).toLowerCase().replace(/\.rdp$/i, "");
                srv = allServers.find((x) => String(x.shortcut_name || "").toLowerCase().replace(/\.rdp$/i, "") === clean || String(x.server_name || "").toLowerCase() === clean);
            }

            let cleanHostInput = String(host || "").trim().replace(/^rdp:\/\//i, "").replace(/\/+$/, "");
            let cleanPortInput = String(port || "3389").trim() || "3389";
            const hostPortMatch = cleanHostInput.match(/^([^:\s]+):(\d+)$/);
            if (hostPortMatch) {
                cleanHostInput = hostPortMatch[1];
                if (!port || String(port).trim() === "3389") {
                    cleanPortInput = hostPortMatch[2];
                }
            }

            let targetRdp = { host: cleanHostInput, port: cleanPortInput, alias: "" };
            if (shortcut || srv) {
                const parsed = readRdpFile(shortcut || srv?.shortcut_name || "", srv?.server_ip || cleanHostInput || "");
                targetRdp = {
                    host: cleanHostInput || parsed.host || "",
                    port: cleanHostInput ? cleanPortInput : (parsed.port || "3389"),
                    alias: parsed.alias || "",
                };
                if (srv?.server_ip && !cleanHostInput) {
                    const [dbH, dbP] = String(srv.server_ip).trim().split(":");
                    if (dbH) { targetRdp.host = dbH; if (dbP) targetRdp.port = dbP; }
                }
            }
            if (!targetRdp.host) {
                throw new Error("Could not resolve RDP Host/IP.");
            }

            let rdpUser = String(username || srv?.rdp_username || "Administrator").trim();
            let rdpDom = String(domain || "").trim();
            const dm = String(rdpUser).match(/^([^\\]+)\\(.+)$/);
            if (dm) { rdpDom = dm[1]; rdpUser = dm[2]; }
            if (!rdpDom && /unicorn/i.test(`${shortcut} ${srv?.shortcut_name || ""} ${targetRdp.host}`)) {
                rdpDom = "AUTOVYN-68";
            }
            const rdpPass = password !== undefined && password !== "" ? String(password) : (srv?.rdp_password || "");

            s.xfreerdpLines = [];
            s.xfreerdpExit = null;
            let rpaDownloadDir = process.env.RPA_DOWNLOAD_DIR || (fs.existsSync("/home/autovyn-uat/RPA/downloads") ? "/home/autovyn-uat/RPA/downloads" : path.resolve(__dirname, "../../downloads/rpa"));
            try { fs.mkdirSync(rpaDownloadDir, { recursive: true }); } catch (_) {
                rpaDownloadDir = path.resolve(__dirname, "../../downloads/rpa");
                try { fs.mkdirSync(rpaDownloadDir, { recursive: true }); } catch (_) {}
            }
            const args = [
                `/v:${targetRdp.host}:${targetRdp.port}`,
                `/u:${rdpUser}`,
                ...(rdpDom ? [`/d:${rdpDom}`] : []),
                "/cert:ignore",
                ...(fs.existsSync(rpaDownloadDir) ? [`/drive:RPA_DOWNLOAD,${rpaDownloadDir}`] : []),
                `/size:${SCREEN_W}x${SCREEN_H}`,
                `/kbd:${XFREERDP_KBD}`,
                "/from-stdin",
            ];
            log(`🖥️ Connecting RDP: ${targetRdp.host}:${targetRdp.port} (User: ${rdpUser}) — 100% Manual Control...`);
            const proc = spawn(XFREERDP_BIN, args, { env: env(), stdio: ["pipe", "pipe", "pipe"] });
            s.procs.xfreerdp = proc;
            let pending = "";
            let passSent = false;
            const onOut = (chunk) => {
                pending += chunk.toString();
                const lines = pending.split(/\r?\n/);
                pending = lines.pop();
                for (const l of lines) if (l.trim()) s.xfreerdpLines.push(l);
                if (/Password:\s*$/i.test(pending) && !passSent) {
                    proc.stdin.write(`${rdpPass}\n`);
                    proc.stdin.end();
                    passSent = true;
                }
            };
            proc.stdout.on("data", onOut);
            proc.stderr.on("data", onOut);
            proc.on("close", (code) => {
                if (s.procs.xfreerdp === proc) s.procs.xfreerdp = null;
                s.xfreerdpExit = code;
                log(`ℹ️ RDP connection ended (code ${code}).`);
            });

            const deadline = Date.now() + 30000;
            while (Date.now() < deadline && !s.closed) {
                if (s.xfreerdpExit !== null) {
                    throw new Error(`RDP exited (code ${s.xfreerdpExit}): ${s.xfreerdpLines.slice(-4).join(" | ")}`);
                }
                const xw = await runCmd("xwininfo", ["-root", "-tree"], { envObj: env(), timeout: 2000 });
                if (/xfreerdp|FreeRDP/i.test(xw.stdout || "") || s.xfreerdpLines.some((l) => /connected to|channel.*opened|RDP.*connected/i.test(l))) {
                    await runCmd("xdotool", ["search", "--name", "FreeRDP", "windowraise", "windowactivate"], { envObj: env(), timeout: 1500 });
                    log(`✅ RDP window connected (${targetRdp.host}:${targetRdp.port}). Click/type directly on screen!`);
                    return true;
                }
                await sleep(500);
            }
            throw new Error("Timed out waiting for RDP window.");
        }

        async function startDesktopHomeApp() {
            // Tiny loopback HTTP server strictly on 127.0.0.1 for Desktop Home Page inside Xvfb
            const srv = http.createServer(async (req, res) => {
                try {
                    const u = new URL(req.url, "http://127.0.0.1");
                    const checkTok = u.searchParams.get("token");
                    if (req.method === "GET" && u.pathname === "/") {
                        if (checkTok !== desktopToken) { res.writeHead(403); return res.end("Forbidden"); }
                        const workspaceData = await listDesktopWorkspaceFiles(compCode);
                        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                        return res.end(buildDesktopHomeHtml({ token: desktopToken, workspaceData }));
                    }
                    if (req.method === "GET" && u.pathname === "/api/files") {
                        if (checkTok !== desktopToken) { res.writeHead(403); return res.end("{}"); }
                        const workspaceData = await listDesktopWorkspaceFiles(compCode);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        return res.end(JSON.stringify(workspaceData));
                    }
                    if (req.method === "GET" && u.pathname === "/api/read-file") {
                        if (checkTok !== desktopToken) { res.writeHead(403); return res.end("{}"); }
                        const name = path.basename(u.searchParams.get("name") || "");
                        const fpath = path.join(DESKTOP_FILES_DIR, name);
                        const content = fs.existsSync(fpath) ? fs.readFileSync(fpath, "utf8").slice(0, 64000) : "File not found.";
                        res.writeHead(200, { "Content-Type": "application/json" });
                        return res.end(JSON.stringify({ name, content }));
                    }
                    if (req.method === "POST") {
                        let body = "";
                        req.on("data", (c) => (body += c));
                        req.on("end", async () => {
                            try {
                                const data = JSON.parse(body || "{}");
                                if (data.token !== desktopToken) { res.writeHead(403); return res.end("{}"); }
                                if (u.pathname === "/api/launch-rdp") {
                                    await launchRdpConnection(data);
                                    res.writeHead(200, { "Content-Type": "application/json" });
                                    return res.end(JSON.stringify({ success: true }));
                                }
                                if (u.pathname === "/api/disconnect-rdp") {
                                    await disconnectRdp();
                                    res.writeHead(200, { "Content-Type": "application/json" });
                                    return res.end(JSON.stringify({ success: true }));
                                }
                                if (u.pathname === "/api/launch-app") {
                                    if (data.app === "chrome") {
                                        let chromeBin = findBinary("google-chrome") || findBinary("chromium") || findBinary("chromium-browser");
                                        if (!chromeBin) {
                                            try {
                                                const { chromium } = require("playwright");
                                                const pwExe = typeof chromium.executablePath === "function" ? chromium.executablePath() : "";
                                                if (pwExe && fs.existsSync(pwExe)) chromeBin = pwExe;
                                            } catch (_) {}
                                        }
                                        if (chromeBin) {
                                            const prof = path.join(s.tmpDir, "chrome_user_browser");
                                            const newTabUrl = "data:text/html," + encodeURIComponent('<title>New Tab</title><body style="margin:0;background:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;color:#334155"><h2>New Tab</h2></body>');
                                            const cp = spawn(chromeBin, ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check", "--window-position=40,20", "--window-size=1260,700", `--user-data-dir=${prof}`, newTabUrl], { env: env(), stdio: ["ignore", "ignore", "pipe"], detached: true });
                                            cp.stderr.on("data", (d) => {
                                                const msg = d.toString().trim();
                                                if (/error|fatal|cannot/i.test(msg)) log(`⚠️ [CHROME] ${msg.slice(0, 180)}`, "warn");
                                            });
                                            cp.unref();
                                            s.procs.userChrome = cp;
                                            setTimeout(() => {
                                                runCmd("xdotool", ["search", "--name", "New Tab", "windowmap", "windowraise", "windowactivate"], { envObj: env(), timeout: 1500 }).catch(() => {});
                                            }, 1400);
                                            log("🌐 Google Chrome window launched on Virtual Desktop.");
                                            res.writeHead(200, { "Content-Type": "application/json" });
                                            return res.end(JSON.stringify({ success: true }));
                                        }
                                        res.writeHead(200, { "Content-Type": "application/json" });
                                        return res.end(JSON.stringify({ success: false, error: "Chrome/Chromium binary not found on Linux server." }));
                                    } else if (data.app === "terminal") {
                                        const termBin = findBinary("xfce4-terminal") || findBinary("gnome-terminal") || findBinary("xterm") || findBinary("lxterminal");
                                        if (termBin) {
                                            const tp = spawn(termBin, [], { env: env(), stdio: "ignore", detached: true });
                                            tp.unref();
                                            log("⬛ Native Linux terminal launched.");
                                            res.writeHead(200, { "Content-Type": "application/json" });
                                            return res.end(JSON.stringify({ success: true }));
                                        }
                                        log("⬛ Built-in Linux Shell Terminal opened on Desktop Home.");
                                        res.writeHead(200, { "Content-Type": "application/json" });
                                        return res.end(JSON.stringify({ success: true, builtinTerminal: true }));
                                    }
                                }
                                if (u.pathname === "/api/term-exec") {
                                    const cmdStr = String(data.cmd || "").trim();
                                    if (!cmdStr) {
                                        res.writeHead(200, { "Content-Type": "application/json" });
                                        return res.end(JSON.stringify({ output: "" }));
                                    }
                                    const r = await runCmd("/bin/bash", ["-lc", cmdStr], { envObj: env(), timeout: 15000 });
                                    const combined = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
                                    res.writeHead(200, { "Content-Type": "application/json" });
                                    return res.end(JSON.stringify({ success: r.code === 0, output: combined.slice(0, 12000) || `(exit ${r.code})` }));
                                }
                                res.writeHead(404);
                                res.end("{}");
                            } catch (e) {
                                res.writeHead(500, { "Content-Type": "application/json" });
                                res.end(JSON.stringify({ success: false, error: e.message }));
                            }
                        });
                        return;
                    }
                    res.writeHead(404);
                    res.end("Not found");
                } catch (_) {
                    res.writeHead(500);
                    res.end("Error");
                }
            });

            await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
            s.desktopServer = srv;
            s.desktopPort = srv.address().port;
            const desktopUrl = `http://127.0.0.1:${s.desktopPort}/?token=${desktopToken}`;

            const waitForDesktopWindow = async (timeoutMs = 5000) => {
                const end = Date.now() + timeoutMs;
                while (Date.now() < end && !s.closed) {
                    const xw = await runCmd("xwininfo", ["-root", "-tree"], { envObj: env(), timeout: 1500 });
                    if (/AUTOVYN Linux Virtual Desktop|Chromium|Chrome/i.test(xw.stdout || "") && /\d{3,4}x\d{3,4}/.test(xw.stdout || "")) {
                        return true;
                    }
                    await sleep(250);
                }
                return false;
            };

            const appArgs = [
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--disable-dev-shm-usage",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-infobars",
                `--app=${desktopUrl}`,
                "--window-position=0,0",
                `--window-size=${SCREEN_W},${SCREEN_H}`,
                "--start-maximized",
                `--user-data-dir=${path.join(s.tmpDir, "chrome_profile")}`,
            ];

            // Strategy 1: Launch Playwright's bundled Chromium binary directly in frameless --app mode
            try {
                const { chromium } = require("playwright");
                const pwExe = typeof chromium.executablePath === "function" ? chromium.executablePath() : "";
                if (pwExe && fs.existsSync(pwExe)) {
                    const p = spawn(pwExe, appArgs, { env: env(), stdio: ["ignore", "ignore", "pipe"] });
                    let errTail = "";
                    p.stderr.on("data", (d) => (errTail = (errTail + d.toString()).slice(-300)));
                    s.procs.desktopApp = p;
                    if (await waitForDesktopWindow(5500)) {
                        await runCmd("xdotool", ["search", "--name", "AUTOVYN Linux Virtual Desktop", "windowmove", "0", "0", "windowsize", String(SCREEN_W), String(SCREEN_H)], { envObj: env(), timeout: 1500 });
                        log("🖥️ Clean Linux Desktop Home opened in frameless app mode (100% Manual Control).");
                        return true;
                    }
                    log(`⚠️ Chromium --app did not map window (${errTail.trim() || "no window"}); trying Playwright page.goto fallback...`, "warn");
                    try { p.kill("SIGKILL"); } catch (_) {}
                    s.procs.desktopApp = null;
                }

                // Strategy 2: Playwright browser -> newContext -> newPage -> page.goto(desktopUrl)
                let browser = null;
                try {
                    browser = await chromium.launch({
                        headless: false,
                        env: env(),
                        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--window-position=0,0", `--window-size=${SCREEN_W},${SCREEN_H}`],
                    });
                } catch (_) {
                    for (const ch of ["chrome", "chromium", "msedge"]) {
                        try {
                            browser = await chromium.launch({
                                headless: false,
                                channel: ch,
                                env: env(),
                                args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--window-position=0,0", `--window-size=${SCREEN_W},${SCREEN_H}`],
                            });
                            break;
                        } catch (_) {}
                    }
                }
                if (browser) {
                    const context = await browser.newContext({ viewport: { width: SCREEN_W, height: SCREEN_H } });
                    const page = await context.newPage();
                    await page.goto(desktopUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
                    s.desktopBrowser = browser;
                    log("🖥️ Clean Linux Desktop Home opened via Playwright window (100% Manual Control).");
                    return true;
                }
            } catch (e) {
                log(`⚠️ Playwright desktop home fallback error (${e.message}); trying system browser...`, "warn");
            }

            // Strategy 3: System google-chrome / chromium binary
            const chromeBin = findBinary("google-chrome") || findBinary("chromium") || findBinary("chromium-browser");
            if (chromeBin) {
                const p = spawn(chromeBin, appArgs, { env: env(), stdio: "ignore" });
                s.procs.desktopApp = p;
                if (await waitForDesktopWindow(5000)) {
                    log("🖥️ Linux Desktop Home opened via system Chrome.");
                    return true;
                }
            }
            log("❌ Could not open a visible Desktop Home browser window on Xvfb.", "error");
            return false;
        }

        async function refreshDesktopHome() {
            await runCmd("xdotool", ["search", "--name", "AUTOVYN Linux Virtual Desktop", "windowactivate"], { envObj: env(), timeout: 2000 });
            await sleep(100);
            await keyPress("F5");
        }

        async function showDesktopHome() {
            // Send any RDP window down or minimize active non-desktop windows, keeping Desktop Home on top
            const xw = await runCmd("xdotool", ["search", "--name", "FreeRDP"], { envObj: env(), timeout: 2000 });
            const rdpIds = (xw.stdout || "").split(/\s+/).filter((id) => /^\d+$/.test(id));
            for (const wid of rdpIds) {
                await xdo(["windowminimize", wid]);
            }
            const dt = await runCmd("xdotool", ["search", "--name", "AUTOVYN Linux Virtual Desktop"], { envObj: env(), timeout: 2000 });
            const dtIds = (dt.stdout || "").split(/\s+/).filter((id) => /^\d+$/.test(id));
            for (const wid of dtIds) {
                await xdo(["windowmap", wid]);
                await xdo(["windowactivate", wid]);
            }
        }

        s.launchRdpConnection = launchRdpConnection;
        s.disconnectRdp = disconnectRdp;
        s.showDesktopHome = showDesktopHome;
        s.refreshDesktopHome = refreshDesktopHome;
        s.activateRdpWindow = () => runCmd("xdotool", ["search", "--name", "FreeRDP", "windowraise", "windowactivate"], { envObj: env(), timeout: 1500 }).catch(() => {});

        if (startMode === "desktop") {
            await startDesktopHomeApp();
            return;
        }

        // Direct RDP mode (used by automated Workflow Replay / Scheduler — never auto-clicks if autoLogin=false)
        await launchRdpConnection({
            shortcut: server?.shortcut_name || "",
            serverId: server?.id || null,
            host: rdp.host,
            port: rdp.port,
        });

        // 5. Optional Auto-Setup (ONLY runs for automated Replay/Scheduler when autoLogin === true)
        if (autoLogin) {
            log("Auto-Setup ON: Opening VYNAUTO - Shortcut & logging into Accounts Module...");
            await keyPress("Super_L+d");
            await sleep(400);
            await keyPress("Super_L+r");
            await sleep(500);
            await typeText('cmd /c "taskkill /f /im AUTOVYN*.exe /im VYNFINANCE*.exe /im VYNAUTO*.exe 2>nul"');
            await sleep(150);
            await keyPress("Return");
            await sleep(900);
            await keyPress("Super_L+d");
            await sleep(400);

            const foundVyn = await findTextOnScreen("VYNAUTO", "full");
            const vx = foundVyn.found ? foundVyn.x : 109;
            const vy = foundVyn.found ? Math.max(24, foundVyn.y - 32) : 34;
            log(`Double-clicking VYNAUTO - Shortcut at (${vx}, ${vy})...`);
            await click(vx, vy, "dblclick");

            const gwEnd = Date.now() + 45000;
            let gwReady = false;
            while (Date.now() < gwEnd && !s.closed) {
                await sleep(1500);
                const sh = await captureFullPng("gw_poll");
                const words = await ocrWordsOnFile(sh, [SCREEN_W, SCREEN_H, 0, 0], { scale: 1, psm: "11" });
                const txt = words.map((w) => w.text).join(" ");
                if (/Security\s*Warning|Open\s*File/i.test(txt) && /Run/i.test(txt)) {
                    await keyPress("Alt+r");
                    await sleep(200);
                    await keyPress("Return");
                    continue;
                }
                if (/Home\s*Screen|Gateway\s*of\s*Software|Welcome\s*to\s*Accounts/i.test(txt)) {
                    gwReady = true;
                    break;
                }
            }
            if (gwReady) {
                await keyPress("F1");
                await sleep(2500);
                const appUser = server?.app_username || "admin";
                const appPass = server?.app_password || "";
                if (appPass) {
                    const userField = await findTextOnScreen("User Name", "dialog");
                    if (userField.found) {
                        await click(userField.x + 120, userField.y);
                        await sleep(150);
                    }
                    await keyPress("Control_L+a");
                    await typeText(appUser);
                    await sleep(200);
                    await keyPress("Tab");
                    await sleep(150);
                    await typeText(appPass);
                    await sleep(200);
                    await keyPress("Return");
                    await sleep(3000);
                    await keyPress("Return");
                    await sleep(1500);
                    log("✅ Auto-Setup complete: Accounts Module ready.");
                }
            }
        }
    }

    async function close() {
        if (s.closed) return;
        s.closed = true;
        s.liveLoopActive = false;
        if (s.liveTimer) clearTimeout(s.liveTimer);
        if (s.idleTimer) clearInterval(s.idleTimer);
        if (s.cmdTimer) clearInterval(s.cmdTimer);
        writeJsonAtomic(metaPath, {
            id: sessionId,
            ownerPid: process.pid,
            closed: true,
            closedAt: Date.now(),
        });
        if (s.desktopBrowser) {
            try { await s.desktopBrowser.close(); } catch (_) {}
            s.desktopBrowser = null;
        }
        if (s.desktopServer) {
            try { s.desktopServer.close(); } catch (_) {}
            s.desktopServer = null;
        }
        for (const k of ["ffmpeg", "xfreerdp", "userChrome", "desktopApp", "openbox", "xvfb"]) {
            const p = s.procs[k];
            if (p) {
                try { p.kill("SIGKILL"); } catch (_) {}
            }
        }
        for (const res of s.clients) {
            if (!res.writableEnded) {
                try {
                    res.write(`data: ${JSON.stringify({ type: "closed", message: "Studio RDP session closed." })}\n\n`);
                    res.end();
                } catch (_) {}
            }
        }
        activeSessions.delete(sessionId);
        // Keep tmpDir briefly so cross-worker tailer reads closed meta.json, then clean up
        const rmTimer = setTimeout(() => {
            try { fs.rmSync(s.tmpDir, { recursive: true, force: true }); } catch (_) {}
        }, 5000);
        if (rmTimer.unref) rmTimer.unref();
    }

    s.startDisplayAndRdp = startDisplayAndRdp;
    s.click = click;
    s.scrollWheel = scrollWheel;
    s.dragMouse = dragMouse;
    s.keyPress = keyPress;
    s.typeText = typeText;
    s.captureFullPng = captureFullPng;
    s.ocrWordsOnFile = ocrWordsOnFile;
    s.findTextOnScreen = findTextOnScreen;
    s.ocrLabelAtPoint = ocrLabelAtPoint;
    s.log = log;
    s.broadcast = broadcast;
    s.close = close;

    // Cross-worker command queue processor (allows any PM2 cluster worker to control this session)
    let cmdBusy = false;
    s.cmdTimer = setInterval(async () => {
        if (s.closed || cmdBusy) return;
        cmdBusy = true;
        try {
            if (!fs.existsSync(cmdDir)) return;
            const reqFiles = fs.readdirSync(cmdDir).filter((f) => f.endsWith(".req.json")).sort();
            for (const f of reqFiles) {
                const reqFile = path.join(cmdDir, f);
                const resFile = path.join(cmdDir, f.replace(/\.req\.json$/, ".res.json"));
                try {
                    const reqData = JSON.parse(fs.readFileSync(reqFile, "utf8"));
                    try { fs.unlinkSync(reqFile); } catch (_) {}
                    if (reqData.kind === "close") {
                        writeJsonAtomic(resFile, { success: true, message: "Session closing." });
                        await close();
                        break;
                    } else if (reqData.kind === "input") {
                        const result = await executeSessionInput(s, reqData.payload || {});
                        writeJsonAtomic(resFile, result);
                    }
                } catch (cmdErr) {
                    writeJsonAtomic(resFile, { success: false, error: cmdErr.message });
                }
            }
        } catch (_) {
        } finally {
            cmdBusy = false;
        }
    }, 25);
    if (s.cmdTimer.unref) s.cmdTimer.unref();

    // 15-minute inactivity timeout safety
    s.idleTimer = setInterval(() => {
        if (Date.now() - s.lastActivityAt > 15 * 60 * 1000) {
            log("Session idle for 15 minutes — auto-closing RDP session.");
            close();
        }
    }, 60000);
    if (s.idleTimer.unref) s.idleTimer.unref();

    return s;
}

async function executeSessionInput(session, payload = {}) {
    const { type, x, y, value, key, record = false } = payload;
    let recordedStep = null;

    if (type === "click" || type === "dblclick" || type === "rightclick") {
        const sx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const sy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));

        let detectedLabel = "";
        if (record) {
            const ocrRes = await session.ocrLabelAtPoint(sx, sy);
            detectedLabel = ocrRes.label || "";
        }

        await session.click(sx, sy, type);
        session.log(`🖱️ [${type.toUpperCase()}] (${sx}, ${sy})${detectedLabel ? ` | OCR: "${detectedLabel}"` : ""}`);

        if (record) {
            const id = `rec_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
            if (detectedLabel && type !== "rightclick") {
                const isDbl = type === "dblclick";
                recordedStep = {
                    id,
                    type: isDbl ? "DOUBLE_CLICK_TEXT" : "CLICK_TEXT",
                    label: `${isDbl ? "Double-Click" : "Click"} "${detectedLabel}"`,
                    text: detectedLabel,
                    region: sx > SCREEN_W - 180 ? "sidebar" : sy < 95 ? "menubar" : "full",
                    x: sx,
                    y: sy,
                    timeoutMs: 15000,
                    waitMs: 500,
                    stopOnDryRun: /e-?mail/i.test(detectedLabel),
                };
            } else {
                const mapType = type === "dblclick" ? "DOUBLE_CLICK_COORD" : type === "rightclick" ? "RIGHT_CLICK_COORD" : "CLICK_COORD";
                recordedStep = {
                    id,
                    type: mapType,
                    label: `${type} (${sx}, ${sy})`,
                    x: sx,
                    y: sy,
                    waitMs: 400,
                    stopOnDryRun: false,
                };
            }
        }
    } else if (type === "type") {
        await session.typeText(value || "");
        session.log(`⌨️ [TYPE] "${value || ""}"`);
        if (record && value) {
            recordedStep = {
                id: `rec_${Date.now()}`,
                type: "TYPE_TEXT",
                label: `Type "${value}"`,
                value: String(value),
                clearFirst: false,
                waitMs: 350,
                stopOnDryRun: false,
            };
        }
    } else if (type === "key") {
        const normKey = normalizeXdoKey(key || "Return");
        await session.keyPress(normKey);
        session.log(`⌨️ [KEY] ${normKey}`);
        if (record) {
            recordedStep = {
                id: `rec_${Date.now()}`,
                type: "PRESS_KEY",
                label: `Press Key "${normKey}"`,
                key: normKey,
                waitMs: 450,
                stopOnDryRun: false,
            };
        }
    } else if (type === "scroll") {
        await session.scrollWheel(payload.x || 680, payload.y || 384, payload.deltaY || 0);
    } else if (type === "drag") {
        await session.dragMouse(payload.x1, payload.y1, payload.x2, payload.y2);
    } else if (type === "launch_rdp") {
        if (session.launchRdpConnection) {
            await session.launchRdpConnection(payload);
        }
    } else if (type === "disconnect_rdp") {
        if (session.disconnectRdp) await session.disconnectRdp();
    } else if (type === "show_desktop") {
        if (session.showDesktopHome) await session.showDesktopHome();
    } else if (type === "refresh_desktop") {
        if (session.refreshDesktopHome) await session.refreshDesktopHome();
    } else {
        throw new Error(`Unsupported input type '${type}'.`);
    }

    return { success: true, recordedStep };
}

async function dispatchRemoteSessionCommand(sessionId, kind, payload = {}, timeoutMs = 15000) {
    const dir = getSessionDir(sessionId);
    const cmdDir = dir ? path.join(dir, "commands") : null;
    if (!dir || !fs.existsSync(dir)) return null;
    fs.mkdirSync(cmdDir, { recursive: true });

    const cmdId = `cmd_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const reqFile = path.join(cmdDir, `${cmdId}.req.json`);
    const resFile = path.join(cmdDir, `${cmdId}.res.json`);
    writeJsonAtomic(reqFile, { kind, payload, at: Date.now() });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(resFile)) {
            try {
                const raw = fs.readFileSync(resFile, "utf8");
                try { fs.unlinkSync(resFile); } catch (_) {}
                return JSON.parse(raw);
            } catch (_) {}
        }
        await sleep(20);
    }
    try { fs.unlinkSync(reqFile); } catch (_) {}
    throw new Error("Timed out waiting for Studio owner worker to process input.");
}

// ---------------------------------------------------------------------------
// Generic Step Executor (Replay / Dry Run / Scheduler / Audit History)
// ---------------------------------------------------------------------------
async function saveStepScreenshot(session, runId, stepIdx) {
    try {
        const png = await session.captureFullPng(`run_${runId}_s${stepIdx}`);
        if (!png) return null;
        const fname = `studio_run_${runId}_step_${stepIdx}_${Date.now()}.png`;
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
        const dest = path.join(SCREENSHOT_DIR, fname);
        fs.copyFileSync(png, dest);
        return fname;
    } catch (_) {
        return null;
    }
}

async function executeCustomWorkflow({
    workflow,
    server,
    compCode = rpaModel.DEFAULT_COMP_CODE,
    dryRun = false,
    triggerSource = "API",
    dateFrom = "",
    dateUpto = "",
    customVars = {},
    dealerProfileId = null,
    dealerName = "",
    onEvent = () => {},
}) {
    const startedAt = Date.now();
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);

    const isDesktopTarget = !server || Number(server?.id) === 0 || workflow.server_id === 0;
    const runInserted = await sequelize.query(
        `
        INSERT INTO dbo.RPA_Workflow_Runs (
            comp_code, workflow_id, process_key, workflow_label, server_id, server_name, trigger_source, status
        )
        OUTPUT INSERTED.run_id
        VALUES (:compCode, :workflowId, :processKey, :workflowLabel, :serverId, :serverName, :triggerSource, 'RUNNING')
        `,
        {
            replacements: {
                compCode,
                workflowId: workflow.id || null,
                processKey: workflow.process_key || null,
                workflowLabel: workflow.label || "Custom Workflow",
                serverId: isDesktopTarget ? 0 : (server.id || null),
                serverName: isDesktopTarget ? "Linux Virtual Desktop (Local)" : (server.server_name || server.shortcut_name || ""),
                triggerSource,
            },
            type: QueryTypes.SELECT,
        }
    );
    const runId = runInserted?.[0]?.run_id || null;
    const stepResults = [];
    const vars = buildRuntimeVars({
        dateFrom,
        dateUpto,
        compCode,
        appUser: server?.app_username || "admin",
        appPass: server?.app_password || "",
        rdpIp: server?.server_ip || "",
        rdpUser: server?.rdp_username || "Administrator",
        rdpPass: server?.rdp_password || "",
        customVars,
    });
    const steps = Array.isArray(workflow.steps) ? workflow.steps : [];

    let session = null;
    let finalStatus = "SUCCESS";
    let finalError = null;

    try {
        session = await createLinuxRdpSession(isDesktopTarget ? null : server, {
            startMode: isDesktopTarget ? "desktop" : "rdp",
            compCode,
            autoLogin: isDesktopTarget ? false : workflow.auto_login !== false,
            onLog: (line) => onEvent({ type: "log", message: line }),
            onFrame: (image, meta) => onEvent({ type: "frame", image, ...(meta || {}) }),
            onCursor: (c) => onEvent({ type: "cursor", ...c }),
        });
        onEvent({
            type: "step",
            step: 1,
            title: isDesktopTarget ? "Linux Virtual Desktop" : "RDP & Session Setup",
            detail: isDesktopTarget ? "Opening Linux Desktop Home (Local Chrome / Terminal)..." : `Connecting ${server.server_name || server.shortcut_name}...`,
        });
        await session.startDisplayAndRdp();
        if (isDesktopTarget) await sleep(1400);

        const setupShot = await saveStepScreenshot(session, runId || 0, 0);
        stepResults.push({
            index: 0,
            label: isDesktopTarget ? "Linux Desktop Home Ready" : "RDP Connect & Auto-Setup",
            status: "OK",
            screenshot: setupShot,
        });

        let prevStepFailed = false;
        for (let i = 0; i < steps.length; i++) {
            const st = steps[i];
            const stepNum = i + 1;
            const stStart = Date.now();
            const label = st.label || `${st.type} ${st.text || st.value || st.key || ""}`.trim();

            if (st.fallbackOnPrevFail && !prevStepFailed) {
                session.log(`⏭️ [STEP ${stepNum}/${steps.length}] Skipped fallback '${label}' (previous step succeeded).`);
                stepResults.push({ index: stepNum, type: st.type, label, status: "SKIPPED", detail: "Previous step succeeded", durationMs: 0 });
                continue;
            }
            if (st.fallbackOnPrevFail && prevStepFailed) {
                session.log(`🛟 [STEP ${stepNum}/${steps.length}] Previous step failed — running fallback '${label}'...`);
                prevStepFailed = false;
            }

            if (dryRun && st.stopOnDryRun) {
                session.log(`🧪 [DRY-RUN] Reached stop point before step #${stepNum}: ${label}`);
                const dryShot = await saveStepScreenshot(session, runId || 0, stepNum);
                stepResults.push({
                    index: stepNum,
                    type: st.type,
                    label,
                    status: "DRY_RUN_STOPPED",
                    durationMs: 0,
                    screenshot: dryShot,
                });
                onEvent({ type: "log", message: `🧪 [DRY-RUN] Safely stopped before '${label}'.` });
                break;
            }

            onEvent({ type: "step", step: stepNum + 1, title: label, detail: `Running step ${stepNum}/${steps.length}...` });
            session.log(`▶ [STEP ${stepNum}/${steps.length}] ${label}`);

            const maxRetries = Math.min(3, Math.max(0, Number(st.retries ?? 3)));
            let detail = "";
            let stepSucceeded = false;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    if (attempt > 0) {
                        session.log(`🔄 [STEP ${stepNum}] Retry attempt ${attempt}/${maxRetries}...`);
                        onEvent({ type: "step", step: stepNum + 1, title: label, detail: `Retrying (${attempt}/${maxRetries})...` });
                    }
            if (st.type === "CLICK_TEXT" || st.type === "DOUBLE_CLICK_TEXT") {
                const target = expandStepVariables(st.text, vars);
                const deadline = Date.now() + (Number(st.timeoutMs) || 12000);
                const matchIdx = Number(st.matchIndex) || 1;
                let hit = null;
                let scrollCount = 0;
                const shortPrefix = /-?\s*Shortcut$/i.test(target) ? target.replace(/\s*-\s*Shortcut$/i, "").trim() : "";
                while (Date.now() < deadline) {
                    let res = await session.findTextOnScreen(target, st.region || "full", matchIdx);
                    if (!res.found && shortPrefix) {
                        res = await session.findTextOnScreen(shortPrefix, st.region || "full", matchIdx);
                    }
                    if (res.found) { hit = res; break; }
                    if (st.autoScroll && scrollCount < 20) {
                        await session.scrollWheel(Math.round(SCREEN_W / 2), Math.round(SCREEN_H / 2), 120);
                        await session.scrollWheel(Math.round(SCREEN_W / 2), Math.round(SCREEN_H / 2), 120);
                        scrollCount++;
                        await sleep(350);
                    } else {
                        await sleep(700);
                    }
                }
                const kind = st.type === "DOUBLE_CLICK_TEXT" ? "dblclick" : "click";
                if (hit) {
                    await session.click(hit.x, hit.y, kind);
                    st.calibratedX = hit.x;
                    st.calibratedY = hit.y;
                    detail = `OCR matched '${hit.matchedText}' at (${hit.x}, ${hit.y})`;
                } else if (!st.autoScroll && Number.isFinite(Number(st.x)) && Number.isFinite(Number(st.y))) {
                    await session.click(Number(st.x), Number(st.y), kind);
                    detail = `OCR missed '${target}'; used fallback (${st.x}, ${st.y})`;
                } else if (st.type === "DOUBLE_CLICK_TEXT" && shortPrefix) {
                    await session.keyPress("Super_L+r");
                    await sleep(600);
                    await session.keyPress("Control_L+a");
                    await sleep(120);
                    await session.typeText(`cmd /c start "" "%USERPROFILE%\\Desktop\\${target}.lnk" || start "" "C:\\Users\\Public\\Desktop\\${target}.lnk"`);
                    await sleep(250);
                    await session.keyPress("Return");
                    await sleep(2500);
                    detail = `OCR missed '${target}'; launched via Win+R cmd`;
                } else {
                    throw new Error(`Text '${target}' not found on screen within timeout.`);
                }
                await sleep(Number(st.waitMs) || 600);
            } else if (st.type === "CLICK_COORD" || st.type === "DOUBLE_CLICK_COORD" || st.type === "RIGHT_CLICK_COORD") {
                const kind = st.type === "DOUBLE_CLICK_COORD" ? "dblclick" : st.type === "RIGHT_CLICK_COORD" ? "rightclick" : "click";
                await session.click(Number(st.x) || 0, Number(st.y) || 0, kind);
                detail = `${kind} at (${st.x}, ${st.y})`;
                await sleep(Number(st.waitMs) || 400);
            } else if (st.type === "TYPE_TEXT") {
                const val = expandStepVariables(st.value, vars);
                if (st.x && st.y) {
                    await session.click(Number(st.x), Number(st.y), "click");
                    await sleep(150);
                }
                if (st.clearFirst !== false) {
                    await session.keyPress("Control_L+a");
                    await sleep(120);
                }
                await session.typeText(val);
                const isSecret = /\{\{\s*[A-Z0-9_]*(?:PASS|SECRET|PIN|PWD|TOKEN)[A-Z0-9_]*\s*\}\}/i.test(String(st.value || ""));
                detail = `Typed "${isSecret ? "******" : val}"`;
                await sleep(Number(st.waitMs) || 350);
            } else if (st.type === "PRESS_KEY") {
                const nk = normalizeXdoKey(st.key || "Return");
                await session.keyPress(nk);
                detail = `Pressed key ${st.key || "Return"}`;
                await sleep(Number(st.waitMs) || 450);
            } else if (st.type === "WAIT_FOR_TEXT") {
                const target = expandStepVariables(st.text, vars);
                const timeoutMs = Number(st.timeoutMs) || 30000;
                const deadline = Date.now() + timeoutMs;
                let foundHit = null;
                while (Date.now() < deadline) {
                    const res = await session.findTextOnScreen(target, st.region || "full");
                    if (res.found) { foundHit = res; break; }
                    await sleep(900);
                }
                if (!foundHit) throw new Error(`Timed out waiting for text '${target}' (${timeoutMs}ms).`);
                detail = `Screen text '${target}' detected at (${foundHit.x}, ${foundHit.y})`;
            } else if (st.type === "FILL_DATES") {
                const dfVal = expandStepVariables(st.dateFrom || "{{DATE_FROM}}", vars);
                const duVal = expandStepVariables(st.dateUpto || "{{DATE_UPTO}}", vars);
                const dfLabel = await session.findTextOnScreen("Date From", "full");
                const duLabel = await session.findTextOnScreen("Date Upto", "full");
                const dfX = dfLabel.found ? dfLabel.x + 68 : 505;
                const dfY = dfLabel.found ? dfLabel.y : 240;
                const duX = duLabel.found ? duLabel.x + 68 : 685;
                const duY = duLabel.found ? duLabel.y : 240;

                await session.click(dfX, dfY, "click");
                await sleep(150);
                await session.keyPress("Control_L+a");
                await sleep(120);
                await session.typeText(dfVal);
                await sleep(200);

                await session.keyPress("Tab");
                await sleep(150);
                await session.keyPress("Control_L+a");
                await sleep(120);
                await session.typeText(duVal);
                await sleep(300);
                detail = `Dates filled: ${dfVal} .. ${duVal}`;
            } else if (st.type === "POPUP_CONFIRM") {
                await sleep(500);
                const okHit = await session.findTextOnScreen(st.text || "Yes", "dialog");
                if (okHit.found) {
                    await session.click(okHit.x, okHit.y, "click");
                    detail = `Clicked '${st.text || "Yes"}' at (${okHit.x}, ${okHit.y})`;
                } else {
                    await session.keyPress("Alt+r");
                    await sleep(150);
                    await session.keyPress("Return");
                    detail = `Sent confirmation Enter/Alt+R`;
                }
                await sleep(800);
            } else if (st.type === "SLEEP") {
                const w = Number(st.waitMs) || 1000;
                await sleep(w);
                detail = `Waited ${w}ms`;
            } else if (st.type === "CLEAN_DESKTOP") {
                await session.keyPress("Super_L+r");
                await sleep(600);
                await session.keyPress("Control_L+a");
                await sleep(120);
                await session.typeText('cmd /c "taskkill /f /im AUTOVYN*.exe /im VYNFINANCE*.exe /im VYNAUTO*.exe /im EXCEL.exe /im chrome.exe 2>nul"');
                await sleep(250);
                await session.keyPress("Return");
                await sleep(1000);
                await session.keyPress("Super_L+d");
                await sleep(400);
                detail = `Force-closed running apps and revealed clean Desktop`;
            } else if (st.type === "LAUNCH_SHORTCUT") {
                const targetName = expandStepVariables(st.value || st.text || "VYNAUTO - Shortcut", vars).trim();
                const shortPrefix = targetName.replace(/\s*-\s*Shortcut$/i, "").trim();
                let hit = await session.findTextOnScreen(targetName, "full").catch(() => ({ found: false }));
                if (!hit.found && shortPrefix && shortPrefix !== targetName) {
                    hit = await session.findTextOnScreen(shortPrefix, "full").catch(() => ({ found: false }));
                }
                if (hit.found) {
                    await session.click(hit.x, Math.max(20, hit.y - 18), "dblclick");
                    detail = `Double-clicked '${targetName}' via OCR at (${hit.x}, ${Math.max(20, hit.y - 18)})`;
                } else {
                    const cleanLnk = targetName.replace(/\.lnk$/i, "");
                    await session.keyPress("Super_L+r");
                    await sleep(600);
                    await session.keyPress("Control_L+a");
                    await sleep(120);
                    await session.typeText(`cmd /c start "" "%USERPROFILE%\\Desktop\\${cleanLnk}.lnk" || start "" "C:\\Users\\Public\\Desktop\\${cleanLnk}.lnk"`);
                    await sleep(250);
                    await session.keyPress("Return");
                    await sleep(2500);
                    detail = `Launched '${cleanLnk}.lnk' directly via Win+R cmd`;
                }
                await sleep(Number(st.waitMs) || 1500);
            } else if (st.type === "SAVE_EXCEL") {
                const nowD = new Date();
                const dateTag = `${String(nowD.getDate()).padStart(2, "0")}-${String(nowD.getMonth() + 1).padStart(2, "0")}-${String(nowD.getFullYear()).slice(-2)}`;
                const excelWaitEnd = Date.now() + 45000;
                while (Date.now() < excelWaitEnd) {
                    const ex = await session.findTextOnScreen("Excel", "top").catch(() => ({ found: false }));
                    if (ex.found) break;
                    await sleep(1000);
                }
                await sleep(1000);
                await session.keyPress("F12");
                await sleep(1400);
                await session.keyPress("Home");
                await sleep(150);
                const prefixPath = `\\\\tsclient\\RPA_DOWNLOAD\\${dateTag}_`;
                await session.typeText(prefixPath);
                const savedLabel = `${prefixPath}<sheet_name>.csv`;
                await sleep(250);
                await session.keyPress("Return");
                await sleep(1000);
                // Dismiss "already exists" or "Some features might be lost (CSV)" Yes popup
                for (let p = 0; p < 2; p++) {
                    const yesBtn = await session.findTextOnScreen("Yes", "dialog").catch(() => ({ found: false }));
                    if (yesBtn.found) {
                        await session.click(yesBtn.x, yesBtn.y, "click");
                    } else {
                        await session.keyPress("Return");
                    }
                    await sleep(700);
                }
                await session.keyPress("Alt+F4");
                await sleep(900);
                const dontSave = await session.findTextOnScreen("Don't Save", "dialog").catch(() => ({ found: false }));
                if (dontSave.found) {
                    await session.click(dontSave.x, dontSave.y, "click");
                    await sleep(400);
                } else {
                    await session.keyPress("Alt+n");
                    await sleep(300);
                }
                detail = `Auto-saved Excel to ${savedLabel} and closed Excel`;
            } else if (st.type === "SEND_EMAIL") {
                const stripUnreplaced = (s) => String(s || "").replace(/\{\{[^}]+\}\}/g, "").trim();
                const toVal = stripUnreplaced(expandStepVariables(st.to || "{{MAIL_TO}}", vars));
                const ccVal = stripUnreplaced(expandStepVariables(st.cc || "{{MAIL_CC}}", vars));
                const subjVal = stripUnreplaced(expandStepVariables(st.subject || "{{MAIL_SUBJECT}}", vars)) || `${workflow.label || "RPA"} Report`;
                if (!toVal) throw new Error("SEND_EMAIL failed: 'To' email ({{MAIL_TO}}) is empty.");
                const latestFile = findLatestDownloadedFile(startedAt - 5000, st.filePattern || "");
                const attachments = latestFile ? [{ filename: path.basename(latestFile), path: latestFile }] : [];
                const mailHtml = `
                    <div style="font-family:Segoe UI,Arial,sans-serif;padding:16px;color:#0f172a;">
                        <h3 style="margin:0 0 8px;">Autovyn RPA Automated Report</h3>
                        <p style="margin:4px 0;"><b>Workflow:</b> ${workflow.label || "Custom Workflow"}</p>
                        <p style="margin:4px 0;"><b>Attachment:</b> ${latestFile ? path.basename(latestFile) : "No new downloaded file found"}</p>
                        <p style="margin-top:12px;font-size:12px;color:#64748b;">Sent automatically by Autovyn RPA Studio.</p>
                    </div>
                `;
                const mailRes = await sendStudioEmail({ to: toVal, cc: ccVal, subject: subjVal, html: mailHtml, attachments });
                if (!mailRes.sent) throw new Error(`SEND_EMAIL failed: ${mailRes.error}`);
                let movedInfo = "";
                if (latestFile && fs.existsSync(latestFile)) {
                    try {
                        const successDir = path.join(path.dirname(latestFile), "success");
                        fs.mkdirSync(successDir, { recursive: true });
                        const destFile = path.join(successDir, `${Date.now()}_${path.basename(latestFile)}`);
                        try {
                            fs.renameSync(latestFile, destFile);
                        } catch (_) {
                            fs.copyFileSync(latestFile, destFile);
                            fs.unlinkSync(latestFile);
                        }
                        movedInfo = ` (moved to success/)`;
                    } catch (_) {}
                }
                detail = `Email sent to ${toVal}${ccVal ? ` (CC: ${ccVal})` : ""}${latestFile ? ` [File: ${path.basename(latestFile)}]${movedInfo}` : ""}`;
            }
                    stepSucceeded = true;
                    break;
                } catch (stepErr) {
                    if (attempt < maxRetries) {
                        session.log(`⚠️ [STEP ${stepNum}] Failed: ${stepErr.message} — retrying in 1.5s (${attempt + 1}/${maxRetries})...`);
                        await sleep(1500);
                        continue;
                    }
                    const nextStep = steps[i + 1];
                    if (nextStep && nextStep.fallbackOnPrevFail) {
                        prevStepFailed = true;
                        detail = `Failed (${stepErr.message}) — handing over to fallback step #${stepNum + 1}`;
                        session.log(`⚠️ [STEP ${stepNum}] ${detail}`);
                        break;
                    }
                    throw stepErr;
                }
            }
            if (stepSucceeded) prevStepFailed = false;

            const stepShot = await saveStepScreenshot(session, runId || 0, stepNum);
            session.log(`✅ [STEP ${stepNum}] ${detail}`);
            stepResults.push({
                index: stepNum,
                type: st.type,
                label,
                status: "OK",
                detail,
                durationMs: Date.now() - stStart,
                screenshot: stepShot,
            });
        }

        // Save calibrated coordinates back to workflow if test succeeded
        if (workflow.id) {
            await sequelize.query(
                `
                UPDATE dbo.RPA_Custom_Workflows
                SET steps_json = :steps_json,
                    is_verified = 1,
                    last_run_at = SYSUTCDATETIME(),
                    last_run_status = :status,
                    last_run_summary = :summary,
                    updated_at = SYSUTCDATETIME()
                WHERE id = :id
                `,
                {
                    replacements: {
                        id: workflow.id,
                        steps_json: JSON.stringify(steps),
                        status: dryRun ? "DRY_RUN_OK" : "SUCCESS",
                        summary: `Executed ${stepResults.length} step(s) cleanly in ${Math.round((Date.now() - startedAt) / 1000)}s`,
                    },
                }
            );
        }
        if (dealerProfileId) {
            await sequelize.query(
                `UPDATE dbo.RPA_Dealer_Profiles SET last_run_at = SYSUTCDATETIME(), last_run_status = :status, last_run_summary = :summary, updated_at = SYSUTCDATETIME() WHERE id = :id AND comp_code = :compCode`,
                {
                    replacements: {
                        id: Number(dealerProfileId),
                        compCode,
                        status: dryRun ? "DRY_RUN_OK" : "SUCCESS",
                        summary: `Executed ${stepResults.length} step(s) in ${Math.round((Date.now() - startedAt) / 1000)}s`,
                    },
                }
            ).catch(() => {});
        }
    } catch (err) {
        finalStatus = "FAILED";
        finalError = err.message;
        const failShot = session ? await saveStepScreenshot(session, runId || 0, stepResults.length + 1) : null;
        stepResults.push({
            index: stepResults.length + 1,
            label: "Failure Snapshot",
            status: "FAILED",
            detail: err.message,
            screenshot: failShot,
        });
        if (workflow.id) {
            await sequelize.query(
                `UPDATE dbo.RPA_Custom_Workflows SET last_run_at = SYSUTCDATETIME(), last_run_status = 'FAILED', last_run_summary = :summary WHERE id = :id`,
                { replacements: { id: workflow.id, summary: String(err.message).slice(0, 1000) } }
            ).catch(() => {});
        }
        if (dealerProfileId) {
            await sequelize.query(
                `UPDATE dbo.RPA_Dealer_Profiles SET last_run_at = SYSUTCDATETIME(), last_run_status = 'FAILED', last_run_summary = :summary, updated_at = SYSUTCDATETIME() WHERE id = :id AND comp_code = :compCode`,
                { replacements: { id: Number(dealerProfileId), compCode, summary: String(err.message).slice(0, 1000) } }
            ).catch(() => {});
        }
    } finally {
        if (session) await session.close();
    }

    const durationMs = Date.now() - startedAt;
    if (runId) {
        await sequelize.query(
            `
            UPDATE dbo.RPA_Workflow_Runs
            SET status = :status,
                step_results_json = :stepResults,
                completed_at = SYSUTCDATETIME(),
                duration_ms = :durationMs,
                error_message = :errorMessage
            WHERE run_id = :runId
            `,
            {
                replacements: {
                    runId,
                    status: finalStatus,
                    stepResults: JSON.stringify(stepResults),
                    durationMs,
                    errorMessage: finalError ? String(finalError).slice(0, 2000) : null,
                },
            }
        ).catch(() => {});
    }

    // await sendRpaWhatsAppAlert({
    //     compCode,
    //     dealerName: dealerName || (isDesktopTarget ? "Linux Desktop" : (server?.server_name || "Default")),
    //     processName: workflow.label || "Custom Workflow",
    //     statusMessage: finalStatus === "SUCCESS"
    //         ? `SUCCESS - Completed ${stepResults.length} steps in ${Math.round(durationMs / 1000)}s`
    //         : `FAILED - ${String(finalError || "Error").slice(0, 180)}`,
    // });
    await sendRpaWhatsAppAlert({
        compCode: compCode,
        dealerName: dealerName || (isDesktopTarget ? "Linux Desktop" : (server?.server_name || "Default")),
        processName: workflow.label || workflow.process_key || "Custom Workflow",
        statusMessage: finalStatus === "SUCCESS"
            ? `SUCCESS - Completed ${stepResults.length} steps in ${Math.round(durationMs / 1000)}s`
            : `FAILED - ${String(finalError || "Error").slice(0, 180)}`,
    });
    return {
        success: finalStatus === "SUCCESS",
        status: finalStatus,
        runId,
        durationMs,
        stepResults,
        error: finalError,
    };
}

// ---------------------------------------------------------------------------
// Express HTTP / SSE Controllers for RPA Automation Studio
// ---------------------------------------------------------------------------
async function listWorkflowsController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const workflows = await listCustomWorkflows(compCode);
        res.json({ success: true, workflows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function createWorkflowController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const workflow = await createCustomWorkflow(req.body || {}, compCode);
        res.json({ success: true, workflow });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
}

async function updateWorkflowController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const workflow = await updateCustomWorkflow(req.params.id, req.body || {}, compCode);
        res.json({ success: true, workflow });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
}

async function deleteWorkflowController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        await deleteCustomWorkflow(req.params.id, compCode);
        res.json({ success: true, message: "Workflow deleted." });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function parseInstructionsController(req, res) {
    try {
        const instructions = req.body?.instructions || req.body?.text || "";
        const steps = parseInstructionsToSteps(instructions);
        res.json({ success: true, steps, count: steps.length });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
}

async function listRunsController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const runs = await listWorkflowRuns(compCode, req.query?.workflowId || null, req.query?.limit || 25);
        res.json({ success: true, runs });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function listDesktopFilesController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const data = await listDesktopWorkspaceFiles(compCode);
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function createRdpShortcutController(req, res) {
    try {
        ensureDesktopDirs();
        const { name, host, port = "3389", username = "", alias = "" } = req.body || {};
        const cleanName = String(name || "").trim().replace(/[\\/:*?"<>|]/g, "_").replace(/\.rdp$/i, "");
        if (!cleanName || !host) {
            return res.status(400).json({ success: false, error: "Shortcut name and host/IP are required." });
        }
        const addr = String(host).includes(":") ? String(host).trim() : `${String(host).trim()}:${String(port || "3389").trim()}`;
        const lines = [
            `full address:s:${addr}`,
            `server port:i:${String(addr.split(":")[1] || port || "3389")}`,
            ...(username ? [`username:s:${String(username).trim()}`] : []),
            ...(alias ? [`remoteapplicationprogram:s:||${String(alias).replace(/^\|\|/, "").trim()}`] : []),
            "prompt for credentials:i:1",
        ];
        const fileName = `${cleanName}.rdp`;
        fs.writeFileSync(path.join(SHORTCUT_DIR, fileName), lines.join("\r\n") + "\r\n", "utf8");
        res.json({ success: true, fileName, message: `.rdp shortcut '${fileName}' created on Linux server.` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function uploadDesktopFileController(req, res) {
    try {
        ensureDesktopDirs();
        const { fileName, content = "", isBase64 = false, target = "desktop" } = req.body || {};
        const safeName = path.basename(String(fileName || "").trim()).replace(/[<>:"/\\|?*]/g, "_");
        if (!safeName) {
            return res.status(400).json({ success: false, error: "Valid fileName is required." });
        }
        const destDir = target === "shortcut" || /\.rdp$/i.test(safeName) ? SHORTCUT_DIR : DESKTOP_FILES_DIR;
        const destPath = path.join(destDir, safeName);
        if (isBase64) {
            const rawB64 = String(content).replace(/^data:[^;]+;base64,/, "");
            fs.writeFileSync(destPath, Buffer.from(rawB64, "base64"));
        } else {
            fs.writeFileSync(destPath, String(content), "utf8");
        }
        res.json({ success: true, fileName: safeName, path: destPath, message: `'${safeName}' saved to Linux workspace.` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function toggleDesktopPinController(req, res) {
    try {
        const { id, pinned } = req.body || {};
        if (!id) return res.status(400).json({ success: false, error: "Item id is required." });
        const cfg = readDesktopConfig();
        const set = new Set(cfg.hiddenIds || []);
        if (pinned) set.delete(String(id));
        else set.add(String(id));
        writeDesktopConfig({ hiddenIds: [...set] });
        res.json({ success: true, hiddenIds: [...set] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function deleteDesktopFileController(req, res) {
    try {
        ensureDesktopDirs();
        const kind = req.query?.kind || req.body?.kind || "file";
        const name = path.basename(String(req.query?.name || req.body?.name || ""));
        if (!name || name.startsWith("_")) {
            return res.status(400).json({ success: false, error: "Valid file name is required." });
        }
        const targetPath = kind === "rdp" ? path.join(SHORTCUT_DIR, name) : path.join(DESKTOP_FILES_DIR, name);
        if (!fs.existsSync(targetPath)) {
            return res.status(404).json({ success: false, error: "File not found." });
        }
        fs.unlinkSync(targetPath);
        res.json({ success: true, message: `'${name}' removed from Linux workspace.` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function startInteractiveSessionController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const startMode = req.body?.mode === "rdp" ? "rdp" : "desktop";
        const autoLogin = Boolean(req.body?.autoLogin);
        const serverId = req.body?.serverId;

        let server = null;
        if (serverId || startMode === "rdp") {
            const allServers = await rpaModel.getVynfinanceServers(compCode).catch(() => []);
            server = serverId
                ? allServers.find((s) => Number(s.id) === Number(serverId)) || (await rpaModel.getVynfinanceServerByShortcutOrId(serverId, compCode))
                : allServers[0];
            if (startMode === "rdp" && !server) {
                return res.status(404).json({ success: false, error: "Target server not found in dbo.RPA_Vynfinance_Servers." });
            }
        }

        const session = await createLinuxRdpSession(server, { autoLogin, compCode, startMode });
        activeSessions.set(session.id, session);

        // Initialize display + Desktop Home (or direct RDP) asynchronously
        session.startDisplayAndRdp().catch((err) => {
            session.log(`❌ Session init failed: ${err.message}`, "error");
            session.broadcast({ type: "error", message: err.message });
        });

        res.json({
            success: true,
            sessionId: session.id,
            startMode,
            serverName: server ? server.server_name : "Linux Desktop Home",
            screenWidth: SCREEN_W,
            screenHeight: SCREEN_H,
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

function streamInteractiveSessionController(req, res) {
    const sid = sanitizeSessionId(req.params.sessionId);
    const localSession = activeSessions.get(sid);
    const sessionDir = getSessionDir(sid);

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const safeWrite = (payload) => {
        if (!res.writableEnded) {
            try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (_) {}
        }
    };

    if (localSession) {
        localSession.clients.add(res);
        safeWrite({ type: "log", message: `[${new Date().toISOString().slice(11, 19)}] ✅ Attached to Studio session ${sid} (worker PID ${process.pid})` });
        for (const l of localSession.logs.slice(-40)) {
            safeWrite({ type: "log", message: l });
        }
        if (localSession.latestFrame) {
            safeWrite({ type: "frame", image: localSession.latestFrame, cursor: localSession.cursor });
        }
        const keepalive = setInterval(() => {
            if (!res.writableEnded) res.write(": keepalive\n\n");
        }, 15000);
        if (keepalive.unref) keepalive.unref();
        req.on("close", () => {
            clearInterval(keepalive);
            localSession.clients.delete(res);
        });
        return;
    }

    // Cross-worker tailer: PM2 routed this SSE connection to a sibling worker — tail shared IPC directory
    if (!sessionDir || !fs.existsSync(sessionDir)) {
        safeWrite({ type: "error", message: `Studio session '${sid}' not found or already closed.` });
        return res.end();
    }

    const metaPath = path.join(sessionDir, "meta.json");
    const eventsPath = path.join(sessionDir, "events.jsonl");
    const framePath = path.join(sessionDir, "latest.jpg");
    const cursorPath = path.join(sessionDir, "cursor.json");

    safeWrite({ type: "log", message: `[${new Date().toISOString().slice(11, 19)}] ✅ Attached via cluster IPC to session ${sid} (worker PID ${process.pid})` });

    let lastEventsLen = 0;
    let lastFrameMtime = 0;
    let lastErrorSent = null;
    let clientGone = false;

    const tailTick = () => {
        if (clientGone || res.writableEnded) return;
        try {
            if (!fs.existsSync(sessionDir)) {
                safeWrite({ type: "closed", message: "Studio session ended." });
                return res.end();
            }
            if (fs.existsSync(eventsPath)) {
                const raw = fs.readFileSync(eventsPath, "utf8");
                const lines = raw.split("\n").filter(Boolean);
                if (lines.length > lastEventsLen) {
                    const startIdx = lastEventsLen === 0 ? Math.max(0, lines.length - 40) : lastEventsLen;
                    for (let i = startIdx; i < lines.length; i++) {
                        try { safeWrite(JSON.parse(lines[i])); } catch (_) {}
                    }
                    lastEventsLen = lines.length;
                }
            }
            if (fs.existsSync(framePath)) {
                const st = fs.statSync(framePath);
                if (st.mtimeMs > lastFrameMtime && st.size > 100) {
                    lastFrameMtime = st.mtimeMs;
                    const jpgBuf = fs.readFileSync(framePath);
                    let cur = null;
                    try {
                        if (fs.existsSync(cursorPath)) cur = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
                    } catch (_) {}
                    safeWrite({
                        type: "frame",
                        image: `data:image/jpeg;base64,${jpgBuf.toString("base64")}`,
                        cursor: cur,
                    });
                }
            }
            if (fs.existsSync(metaPath)) {
                const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
                if (meta.error && meta.error !== lastErrorSent) {
                    lastErrorSent = meta.error;
                    safeWrite({ type: "error", message: meta.error });
                }
                if (meta.closed) {
                    safeWrite({ type: "closed", message: "Studio RDP session closed." });
                    return res.end();
                }
            }
        } catch (_) {}
    };

    tailTick();
    const tailTimer = setInterval(tailTick, 70);
    const keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(": keepalive\n\n");
    }, 15000);
    if (keepalive.unref) keepalive.unref();

    req.on("close", () => {
        clientGone = true;
        clearInterval(tailTimer);
        clearInterval(keepalive);
    });
}

async function interactiveInputController(req, res) {
    try {
        const sid = sanitizeSessionId(req.params.sessionId);
        const session = activeSessions.get(sid);
        if (session) {
            const result = await executeSessionInput(session, req.body || {});
            return res.json(result);
        }
        const ipcRes = await dispatchRemoteSessionCommand(sid, "input", req.body || {});
        if (!ipcRes) {
            return res.status(404).json({ success: false, error: "Studio session not found or expired." });
        }
        res.json(ipcRes);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function closeInteractiveSessionController(req, res) {
    try {
        const sid = sanitizeSessionId(req.params.sessionId);
        const session = activeSessions.get(sid);
        if (session) {
            await session.close();
            return res.json({ success: true, message: "Session closed." });
        }
        await dispatchRemoteSessionCommand(sid, "close", {}, 6000).catch(() => {});
        res.json({ success: true, message: "Session closed." });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function runWorkflowStreamController(req, res) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const writeSse = (payload) => {
        if (!res.writableEnded) {
            try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (_) {}
        }
    };

    try {
        const compCode = resolveCompCode(req);
        const workflow = await getCustomWorkflowById(req.params.id, compCode);
        if (!workflow) {
            writeSse({ type: "error", completed: true, success: false, error: "Workflow not found." });
            return res.end();
        }
        const rawServerId = req.query?.serverId !== undefined ? req.query.serverId : workflow.server_id;
        const isDesktop = String(rawServerId || "").toUpperCase() === "DESKTOP" || rawServerId === 0 || rawServerId === "0";
        const servers = await rpaModel.getVynfinanceServers(compCode);
        const server = isDesktop ? { id: 0, server_name: "Linux Virtual Desktop (Local)" } : (rawServerId ? servers.find((s) => Number(s.id) === Number(rawServerId)) : servers[0]);
        if (!server) {
            writeSse({ type: "error", completed: true, success: false, error: "No target server configured." });
            return res.end();
        }

        const dryRun = req.query?.dryRun === "1" || req.query?.dryRun === "true";
        const result = await executeCustomWorkflow({
            workflow,
            server,
            compCode,
            dryRun,
            triggerSource: dryRun ? "DRY_RUN" : "LIVE_TEST",
            dateFrom: req.query?.dateFrom || "",
            dateUpto: req.query?.dateUpto || "",
            onEvent: writeSse,
        });
        writeSse({ type: "complete", completed: true, ...result });
    } catch (err) {
        writeSse({ type: "error", completed: true, success: false, error: err.message });
    } finally {
        if (!res.writableEnded) res.end();
    }
}

async function runWorkflowSchedulerController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const allWorkflows = await listCustomWorkflows(compCode);
        const targetId = req.query?.workflowId || req.body?.workflowId;
        const toRun = targetId
            ? allWorkflows.filter((w) => Number(w.id) === Number(targetId))
            : allWorkflows.filter((w) => w.is_active);

        if (!toRun.length) {
            return res.json({ success: true, message: "No active custom workflows queued.", results: [] });
        }

        const servers = await rpaModel.getVynfinanceServers(compCode);
        const results = [];
        for (const wf of toRun) {
            const isDesktop = wf.server_id === 0;
            const server = isDesktop ? { id: 0, server_name: "Linux Virtual Desktop (Local)" } : (wf.server_id ? servers.find((s) => Number(s.id) === Number(wf.server_id)) : servers[0]);
            if (!server) {
                results.push({ workflowId: wf.id, label: wf.label, success: false, error: "Target server not found." });
                continue;
            }
            const runRes = await executeCustomWorkflow({
                workflow: wf,
                server,
                compCode,
                dryRun: false,
                triggerSource: "SCHEDULER",
            });
            results.push({ workflowId: wf.id, label: wf.label, ...runRes });
        }
        res.json({ success: results.every((r) => r.success), executed: results.length, results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

// ---------------------------------------------------------------------------
// Multi-Dealer Profiles (1 Master Workflow -> Many Dealers with Dynamic Vars)
// ---------------------------------------------------------------------------
function hydrateProfileRow(row) {
    if (!row) return null;
    let variables = {};
    try {
        const parsed = typeof row.variables_json === "string" ? JSON.parse(row.variables_json) : row.variables_json;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) variables = parsed;
    } catch (_) {}
    return {
        ...row,
        variables,
        is_active: Boolean(row.is_active),
    };
}

async function listDealerProfiles(compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    const rows = await sequelize.query(
        `SELECT * FROM dbo.RPA_Dealer_Profiles WHERE comp_code = :compCode ORDER BY id DESC`,
        { replacements: { compCode }, type: QueryTypes.SELECT }
    );
    return (rows || []).map(hydrateProfileRow);
}

async function getDealerProfileById(id, compCode = rpaModel.DEFAULT_COMP_CODE) {
    await ensureStudioTables(compCode);
    const sequelize = await rpaModel.getSequelize(compCode);
    const rows = await sequelize.query(
        `SELECT TOP 1 * FROM dbo.RPA_Dealer_Profiles WHERE id = :id AND comp_code = :compCode`,
        { replacements: { id: Number(id), compCode }, type: QueryTypes.SELECT }
    );
    return rows && rows[0] ? hydrateProfileRow(rows[0]) : null;
}

async function listDealerProfilesController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const profiles = await listDealerProfiles(compCode);
        res.json({ success: true, profiles });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function createDealerProfileController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        await ensureStudioTables(compCode);
        const sequelize = await rpaModel.getSequelize(compCode);
        const dealerName = String(req.body?.dealer_name || "").trim();
        const workflowId = Number(req.body?.workflow_id);
        if (!dealerName) return res.status(400).json({ success: false, error: "dealer_name is required." });
        if (!workflowId) return res.status(400).json({ success: false, error: "workflow_id is required." });
        const rawSrv = req.body?.server_id;
        const serverId = (rawSrv === 0 || rawSrv === "0" || String(rawSrv || "").toUpperCase() === "DESKTOP") ? 0 : (rawSrv ? Number(rawSrv) : null);
        const variables = req.body?.variables && typeof req.body.variables === "object" ? req.body.variables : {};
        const isActive = req.body?.is_active === false ? 0 : 1;

        const inserted = await sequelize.query(
            `INSERT INTO dbo.RPA_Dealer_Profiles (comp_code, dealer_name, workflow_id, server_id, variables_json, is_active)
             OUTPUT INSERTED.*
             VALUES (:compCode, :dealerName, :workflowId, :serverId, :variablesJson, :isActive)`,
            {
                replacements: {
                    compCode,
                    dealerName: dealerName.slice(0, 120),
                    workflowId,
                    serverId,
                    variablesJson: JSON.stringify(variables),
                    isActive,
                },
                type: QueryTypes.SELECT,
            }
        );
        res.json({ success: true, profile: hydrateProfileRow(inserted?.[0]) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function updateDealerProfileController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const existing = await getDealerProfileById(req.params.id, compCode);
        if (!existing) return res.status(404).json({ success: false, error: "Dealer profile not found." });
        const sequelize = await rpaModel.getSequelize(compCode);

        const dealerName = req.body?.dealer_name !== undefined ? String(req.body.dealer_name).trim() : existing.dealer_name;
        const workflowId = req.body?.workflow_id !== undefined ? Number(req.body.workflow_id) : existing.workflow_id;
        const rawSrv = req.body?.server_id;
        const serverId = rawSrv !== undefined
            ? ((rawSrv === 0 || rawSrv === "0" || String(rawSrv || "").toUpperCase() === "DESKTOP") ? 0 : (rawSrv ? Number(rawSrv) : null))
            : existing.server_id;
        const variables = req.body?.variables !== undefined && typeof req.body.variables === "object" ? req.body.variables : existing.variables;
        const isActive = req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : (existing.is_active ? 1 : 0);

        await sequelize.query(
            `UPDATE dbo.RPA_Dealer_Profiles
             SET dealer_name = :dealerName, workflow_id = :workflowId, server_id = :serverId,
                 variables_json = :variablesJson, is_active = :isActive, updated_at = SYSUTCDATETIME()
             WHERE id = :id AND comp_code = :compCode`,
            {
                replacements: {
                    id: Number(req.params.id),
                    compCode,
                    dealerName: dealerName.slice(0, 120),
                    workflowId,
                    serverId,
                    variablesJson: JSON.stringify(variables),
                    isActive,
                },
            }
        );
        const updated = await getDealerProfileById(req.params.id, compCode);
        res.json({ success: true, profile: updated });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function deleteDealerProfileController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        await ensureStudioTables(compCode);
        const sequelize = await rpaModel.getSequelize(compCode);
        await sequelize.query(
            `DELETE FROM dbo.RPA_Dealer_Profiles WHERE id = :id AND comp_code = :compCode`,
            { replacements: { id: Number(req.params.id), compCode } }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function runDealerProfileStreamController(req, res) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    const writeSse = (payload) => {
        if (!res.writableEnded) {
            try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (_) {}
        }
    };
    try {
        const compCode = resolveCompCode(req);
        const profile = await getDealerProfileById(req.params.id, compCode);
        if (!profile) {
            writeSse({ type: "error", completed: true, success: false, error: "Dealer profile not found." });
            return res.end();
        }
        const workflow = await getCustomWorkflowById(profile.workflow_id, compCode);
        if (!workflow) {
            writeSse({ type: "error", completed: true, success: false, error: "Linked workflow not found." });
            return res.end();
        }
        const rawSrv = profile.server_id !== null && profile.server_id !== undefined ? profile.server_id : workflow.server_id;
        const isDesktop = rawSrv === 0 || String(rawSrv || "").toUpperCase() === "DESKTOP";
        const servers = await rpaModel.getVynfinanceServers(compCode);
        const server = isDesktop ? { id: 0, server_name: "Linux Virtual Desktop (Local)" } : (rawSrv ? servers.find((s) => Number(s.id) === Number(rawSrv)) : servers[0]);
        if (!server) {
            writeSse({ type: "error", completed: true, success: false, error: "Target server not found." });
            return res.end();
        }
        writeSse({ type: "log", message: `🏷️ Running Dealer Profile: ${profile.dealer_name} -> ${workflow.label}` });
        const result = await executeCustomWorkflow({
            workflow,
            server,
            compCode,
            dryRun: req.query?.dryRun === "1" || req.query?.dryRun === "true",
            triggerSource: "PROFILE_LIVE",
            customVars: profile.variables || {},
            dealerProfileId: profile.id,
            dealerName: profile.dealer_name,
            onEvent: writeSse,
        });
        writeSse({ type: "complete", completed: true, ...result });
    } catch (err) {
        writeSse({ type: "error", completed: true, success: false, error: err.message });
    } finally {
        if (!res.writableEnded) res.end();
    }
}

async function runActiveProfilesSchedulerController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const allProfiles = await listDealerProfiles(compCode);
        const targetProfileId = req.query?.profileId || req.body?.profileId;
        const toRun = targetProfileId
            ? allProfiles.filter((p) => Number(p.id) === Number(targetProfileId))
            : allProfiles.filter((p) => p.is_active);

        if (!toRun.length) {
            return res.json({ success: true, executed: 0, message: "No active (ON) dealer profiles found in DB.", results: [] });
        }

        const servers = await rpaModel.getVynfinanceServers(compCode);
        const results = [];
        for (const profile of toRun) {
            try {
                const workflow = await getCustomWorkflowById(profile.workflow_id, compCode);
                if (!workflow) {
                    results.push({ profileId: profile.id, dealerName: profile.dealer_name, success: false, error: "Workflow not found." });
                    continue;
                }
                const rawSrv = profile.server_id !== null && profile.server_id !== undefined ? profile.server_id : workflow.server_id;
                const isDesktop = rawSrv === 0 || String(rawSrv || "").toUpperCase() === "DESKTOP";
                const server = isDesktop ? { id: 0, server_name: "Linux Virtual Desktop (Local)" } : (rawSrv ? servers.find((s) => Number(s.id) === Number(rawSrv)) : servers[0]);
                if (!server) {
                    results.push({ profileId: profile.id, dealerName: profile.dealer_name, success: false, error: "Target server not found." });
                    continue;
                }
                const runRes = await executeCustomWorkflow({
                    workflow,
                    server,
                    compCode,
                    dryRun: false,
                    triggerSource: "PROFILE_SCHEDULER",
                    customVars: profile.variables || {},
                    dealerProfileId: profile.id,
                    dealerName: profile.dealer_name,
                });
                results.push({ profileId: profile.id, dealerName: profile.dealer_name, workflowLabel: workflow.label, ...runRes });
                if (!runRes.success) {
                    const alertTo = profile.variables?.ALERT_EMAIL || process.env.RPA_ALERT_EMAIL || "atendra@autovyn.com";
                    await sendStudioEmail({
                        to: alertTo,
                        subject: `[RPA ALERT] Failed: ${profile.dealer_name} (${workflow.label})`,
                        html: `<div style="font-family:Segoe UI,Arial,sans-serif;padding:16px;"><h3 style="color:#dc2626;">RPA Dealer Run Failed</h3><p><b>Dealer:</b> ${profile.dealer_name}</p><p><b>Workflow:</b> ${workflow.label}</p><p><b>Error:</b> ${runRes.error || "Unknown error"}</p></div>`,
                    }).catch(() => {});
                }
            } catch (pErr) {
                results.push({ profileId: profile.id, dealerName: profile.dealer_name, success: false, error: pErr.message });
                const alertTo = profile.variables?.ALERT_EMAIL || process.env.RPA_ALERT_EMAIL || "atendra@autovyn.com";
                await sendStudioEmail({
                    to: alertTo,
                    subject: `[RPA ALERT] Error: ${profile.dealer_name}`,
                    html: `<div style="font-family:Segoe UI,Arial,sans-serif;padding:16px;"><h3 style="color:#dc2626;">RPA Dealer Run Error</h3><p><b>Dealer:</b> ${profile.dealer_name}</p><p><b>Error:</b> ${pErr.message}</p></div>`,
                }).catch(() => {});
            }
        }
        res.json({ success: results.every((r) => r.success), executed: results.length, results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function deleteRunController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        await ensureStudioTables(compCode);
        const sequelize = await rpaModel.getSequelize(compCode);
        const rows = await sequelize.query(
            `SELECT TOP 1 step_results_json FROM dbo.RPA_Workflow_Runs WHERE run_id = :runId AND comp_code = :compCode`,
            { replacements: { runId: Number(req.params.runId), compCode }, type: QueryTypes.SELECT }
        );
        if (rows?.[0]) deleteRunScreenshots(rows[0].step_results_json);
        await sequelize.query(
            `DELETE FROM dbo.RPA_Workflow_Runs WHERE run_id = :runId AND comp_code = :compCode`,
            { replacements: { runId: Number(req.params.runId), compCode } }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

async function clearAllRunsController(req, res) {
    try {
        const compCode = resolveCompCode(req);
        await ensureStudioTables(compCode);
        const sequelize = await rpaModel.getSequelize(compCode);
        const rows = await sequelize.query(
            `SELECT step_results_json FROM dbo.RPA_Workflow_Runs WHERE comp_code = :compCode`,
            { replacements: { compCode }, type: QueryTypes.SELECT }
        );
        for (const r of rows || []) deleteRunScreenshots(r.step_results_json);
        await sequelize.query(`DELETE FROM dbo.RPA_Workflow_Runs WHERE comp_code = :compCode`, { replacements: { compCode } });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
}

module.exports = {
    ensureStudioTables,
    listCustomWorkflows,
    getCustomWorkflowById,
    executeCustomWorkflow,
    sendRpaWhatsAppAlert,
    parseInstructionsToSteps,
    extractWorkflowVariables,
    listWorkflowsController,
    createWorkflowController,
    updateWorkflowController,
    deleteWorkflowController,
    parseInstructionsController,
    listRunsController,
    deleteRunController,
    clearAllRunsController,
    startInteractiveSessionController,
    streamInteractiveSessionController,
    interactiveInputController,
    closeInteractiveSessionController,
    listDesktopFilesController,
    createRdpShortcutController,
    uploadDesktopFileController,
    toggleDesktopPinController,
    deleteDesktopFileController,
    runWorkflowStreamController,
    runWorkflowSchedulerController,
    listDealerProfilesController,
    createDealerProfileController,
    updateDealerProfileController,
    deleteDealerProfileController,
    runDealerProfileStreamController,
    runActiveProfilesSchedulerController,
};
