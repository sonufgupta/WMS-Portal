
const admin = require("firebase-admin");
const ExcelJS = require("exceljs");
const nodemailer = require("nodemailer");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

admin.initializeApp();

const GMAIL_USER = defineSecret("GMAIL_USER");
const GMAIL_APP_PASSWORD = defineSecret("GMAIL_APP_PASSWORD");
const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");

const db = admin.database();
const ROOT = "wms_data";

const QUEUE_PATH = `${ROOT}/dispatch_email_queue`;
const CONFIG_PATH = `${ROOT}/email_config`;
const HISTORY_PATH = `${ROOT}/dispatch_email_history`;
const STUCK_PROCESSING_TIMEOUT_MS = 10 * 60 * 1000;

function sanitizeExcelCell(value) {
  const str = String(value ?? "");
  return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
}

function parseAddresses(value) {
  if (Array.isArray(value)) return value.flatMap(parseAddresses);
  if (typeof value !== "string") return [];
  return value
    .split(/[;,\n\r]+/)
    .map(address => address.trim())
    .filter(Boolean);
}

function makeSheetName(name, used) {
  const base = String(name || "Packed Serials")
    .replace(/[\\/?*[\]:]/g, "")
    .substring(0, 25)
    .trim() || "Packed Serials";

  let candidate = base;
  let counter = 1;

  while (used.has(candidate.toLowerCase())) {
    const suffix = `_${counter++}`;
    candidate = base.substring(0, 31 - suffix.length) + suffix;
  }

  used.add(candidate.toLowerCase());
  return candidate;
}

async function makeOutboundWorkbook(log) {
  const workbook = new ExcelJS.Workbook();
  const items = Array.isArray(log.items) ? log.items : [];
  const serials = Array.isArray(log.serials) ? log.serials : [];

  let invoice = String(log.invoiceNo || "").trim();
  const match = invoice.match(/\/([^/]+)$/);
  if (match) invoice = match[1].trim();

  const date = new Date(Number(log.id) || Date.now());
  const dateText = date.toLocaleDateString("en-GB", {
    timeZone: "Asia/Kolkata"
  }).replace(/\//g, "-");

  const timeText = date.toLocaleTimeString("en-GB", {
    timeZone: "Asia/Kolkata",
    hour12: false
  });

  let header = `${log.shopName || "Outbound"} - ${invoice} - ${dateText} ${timeText}`;

  if (log.pincode) {
    header += ` - PIN: ${log.pincode} (${log.odaStatus || "Normal"})`;
  }

  const usedNames = new Set();

  for (const item of items) {
    const itemName = String(item.name || "Packed Serials");
    const matchingSerials = serials.filter(
      serial => serial && serial.itemName === item.name
    );

    const sheet = workbook.addWorksheet(makeSheetName(itemName, usedNames));

    sheet.addRow([sanitizeExcelCell(header)]);
    sheet.addRow([]);
    sheet.addRow(["S.No.", "Box Number", "Serial Number", "Product Name"]);

    if (matchingSerials.length) {
      matchingSerials.forEach((serial, index) => {
        const value = String(serial.serial || "");
        const displaySerial =
          value.startsWith("Without Serial Number") ||
          value.startsWith("WOS-OUT-") ||
          value.includes("WOS-")
            ? "Without Serial Number"
            : value;

        sheet.addRow([
          index + 1,
          serial.boxNo !== undefined ? sanitizeExcelCell(`Box ${serial.boxNo}`) : "N/A",
          sanitizeExcelCell(displaySerial),
          sanitizeExcelCell(serial.itemName || itemName)
        ]);
      });
    } else {
      sheet.addRow([1, "N/A", "No serial numbers packed", sanitizeExcelCell(itemName)]);
    }

    sheet.getRow(3).font = { bold: true };
    sheet.columns = [
      { width: 10 },
      { width: 18 },
      { width: 34 },
      { width: 38 }
    ];
  }

  if (!workbook.worksheets.length) {
    const sheet = workbook.addWorksheet("Outbound");
    sheet.addRow([sanitizeExcelCell(header)]);
    sheet.addRow([]);
    sheet.addRow(["S.No.", "Box Number", "Serial Number", "Product Name"]);
    sheet.addRow([1, "N/A", "No item details available", ""]);
  }

  return workbook.xlsx.writeBuffer();
}

exports.sendDueDispatchEmails = onSchedule(
  {
    schedule: "every 1 minutes",
    timeZone: "Asia/Kolkata",
    region: "asia-south1",
    retryCount: 0,
    secrets: [GMAIL_USER, GMAIL_APP_PASSWORD]
  },
  async () => {
    const now = Date.now();

    // Recover jobs stuck in "processing" beyond STUCK_PROCESSING_TIMEOUT_MS
    const processingSnapshot = await db.ref(QUEUE_PATH)
      .orderByChild("status")
      .equalTo("processing")
      .get();

    if (processingSnapshot.exists()) {
      const processingJobs = processingSnapshot.val() || {};
      for (const [queueKey, job] of Object.entries(processingJobs)) {
        if (!job || !job.processingAt) continue;
        if (now - Number(job.processingAt) > STUCK_PROCESSING_TIMEOUT_MS) {
          const attempts = Number(job.attempts || 1);
          const failed = attempts >= 5;
          await db.ref(`${QUEUE_PATH}/${queueKey}`).update({
            status: failed ? "failed" : "pending",
            dueAt: failed ? job.dueAt : now,
            lastError: "Recovered from stuck processing state after timeout."
          });
          logger.warn("Recovered stuck dispatch email job", { queueKey, attempts, failed });
        }
      }
    }

    const queueSnapshot = await db.ref(QUEUE_PATH)
      .orderByChild("status")
      .equalTo("pending")
      .get();

    if (!queueSnapshot.exists()) return;

    const queue = queueSnapshot.val() || {};
    let transporter = null;

    for (const [queueKey, job] of Object.entries(queue)) {
      if (
        !job ||
        job.status !== "pending" ||
        Number(job.dueAt) > now
      ) {
        continue;
      }

      // Claim each job transactionally to reduce duplicate sending.
      const claim = await db.ref(`${QUEUE_PATH}/${queueKey}`).transaction(current => {
        if (
          !current ||
          current.status !== "pending" ||
          Number(current.dueAt) > Date.now()
        ) {
          return;
        }

        current.status = "processing";
        current.processingAt = Date.now();
        current.attempts = Number(current.attempts || 0) + 1;

        return current;
      });

      if (!claim.committed || !claim.snapshot.exists()) continue;

      const claimedJob = claim.snapshot.val();

      try {
        const configSnapshot = await db.ref(CONFIG_PATH).get();
        const config = configSnapshot.val() || {};

        const enabled =
          config.enabled !== false &&
          (claimedJob.manualRequested === true || config.autoEmailEnabled !== false);

        const to = parseAddresses(
          config.to || config.toEmails || config.recipientsTo
        );

        const cc = parseAddresses(
          config.cc || config.ccEmails || config.recipientsCc
        );

        if (!enabled) {
          throw new Error("Automatic email is disabled.");
        }

        if (!to.length) {
          throw new Error("No fixed To recipients are configured.");
        }

        const log = claimedJob.dispatch || claimedJob.log || {};
        const dispatchId = String(log.id || queueKey);
        const sentSnapshot = await db.ref(HISTORY_PATH).orderByChild("dispatchId").equalTo(dispatchId).get();
        const alreadySent = Object.values(sentSnapshot.val() || {}).some(item => item && item.status === "sent");
        if (alreadySent) {
          await db.ref(`${QUEUE_PATH}/${queueKey}`).update({ status: "sent", sentAt: Date.now(), lastError: null, duplicateSkipped: true });
          logger.info("Duplicate dispatch email skipped", { queueKey, dispatchId });
          continue;
        }
        const buffer = await makeOutboundWorkbook(log);

        const safeShop = String(log.shopName || "Outbound")
          .replace(/[^a-z0-9]/gi, "_");

        const safeInvoice = String(log.invoiceNo || "Dispatch")
          .replace(/[^a-z0-9]/gi, "_");

        const filename = `${safeShop}_${safeInvoice}_OUTBOUND.xlsx`
          .toUpperCase();

        if (!transporter) {
          transporter = nodemailer.createTransport({
            service: "gmail",
            auth: {
              user: GMAIL_USER.value(),
              pass: GMAIL_APP_PASSWORD.value()
            }
          });
        }

        const subject =
          `Outbound Dispatch: ${log.shopName || "Vendor"} - ` +
          `${log.invoiceNo || log.id || queueKey}`;

        const body = [
          "WMS Outbound Dispatch Details",
          "",
          `Shop / Vendor: ${log.shopName || "-"}`,
          `Invoice / SO No.: ${log.invoiceNo || "-"}`,
          `PIN Code: ${log.pincode || "-"}`,
          `Address: ${log.address || "-"}`,
          `ODA Status: ${log.odaStatus || "Normal"}`,
          `Courier Recommendation: ${log.courierRecommendation || "-"}`,
          `Dispatch ID: ${log.id || queueKey}`,
          "",
          "The outbound Excel report is attached."
        ].join("\n");

        await transporter.sendMail({
          from: GMAIL_USER.value(),
          to,
          ...(cc.length ? { cc } : {}),
          subject,
          text: body,
          attachments: [{
            filename,
            content: Buffer.from(buffer),
            contentType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          }]
        });

        await db.ref(`${QUEUE_PATH}/${queueKey}`).update({
          status: "sent",
          sentAt: Date.now(),
          lastError: null
        });

        await db.ref(HISTORY_PATH).push({
          queueKey,
          dispatchId: log.id || queueKey,
          status: "sent",
          sentAt: Date.now(),
          to,
          cc,
          filename
        });

        logger.info("Dispatch email sent", { queueKey });
      } catch (error) {
        const attempts = Number(claimedJob.attempts || 1);
        const failed = attempts >= 5;
        const message = String(error?.message || error).slice(0, 500);

        await db.ref(`${QUEUE_PATH}/${queueKey}`).update({
          status: failed ? "failed" : "pending",
          dueAt: failed
            ? claimedJob.dueAt
            : Date.now() + attempts * 5 * 60 * 1000,
          lastError: message,
          lastAttemptAt: Date.now()
        });

        await db.ref(HISTORY_PATH).push({
          queueKey,
          dispatchId: (claimedJob.dispatch || claimedJob.log || {}).id || queueKey,
          status: failed ? "failed" : "retry_scheduled",
          attemptedAt: Date.now(),
          error: message,
          attempts
        });

        logger.error("Dispatch email attempt failed", {
          queueKey,
          attempts,
          error: message
        });
      }
    }
  }
);

const DOCKET_ALLOWED_ORIGINS = [
  "https://wms-portal-olive.vercel.app",
  "http://localhost:3000",
  "http://localhost:5000",
  "http://127.0.0.1:8080"
];

exports.extractCourierDocket = onRequest(
  {
    region: "asia-south1",
    timeoutSeconds: 45,
    memory: "512MiB",
    cors: DOCKET_ALLOWED_ORIGINS,
    secrets: [GEMINI_API_KEY]
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed. Use POST." });
      return;
    }

    // Require a valid Firebase Auth ID token from an authenticated WMS user
    const authHeader = String(req.headers.authorization || "");
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      res.status(401).json({ error: "Missing Firebase Auth Bearer token." });
      return;
    }
    try {
      await admin.auth().verifyIdToken(match[1]);
    } catch (err) {
      res.status(401).json({ error: "Invalid or expired Firebase Auth token." });
      return;
    }

    const { imageBase64, mimeType, isSecondPass, knownParties } = req.body || {};
    const cleanB64 = String(imageBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
    const safeMime = ["image/jpeg", "image/png", "image/webp", "image/heic"].includes(mimeType)
      ? mimeType
      : "image/jpeg";

    if (!cleanB64 || cleanB64.length < 100) {
      res.status(400).json({ error: "Valid imageBase64 payload is required." });
      return;
    }
    if (cleanB64.length > 8 * 1024 * 1024) {
      res.status(413).json({ error: "Image payload too large (max ~6 MB)." });
      return;
    }

    const apiKey = GEMINI_API_KEY.value();
    if (!apiKey) {
      res.status(500).json({ error: "GEMINI_API_KEY secret is not configured." });
      return;
    }

    const safeParties = Array.isArray(knownParties)
      ? knownParties.map(p => String(p || "").trim()).filter(Boolean).slice(0, 60)
      : [];
    const partyHint = safeParties.length
      ? `Known receiver shop names for spelling help ONLY (use clean spelling if handwritten name closely matches; otherwise transcribe literally): ${safeParties.join(" | ")}`
      : "";

    const prompt = [
      "You are reading a photo of an Indian courier shipping docket / POD copy / thermal B2B label.",
      isSecondPass
        ? "This image has been rotated upright. Read every printed and handwritten character carefully."
        : "The photo may be rotated 90, 180, or 270 degrees. First determine rotationNeededCW (0, 90, 180, or 270 degrees clockwise) so the courier logo is upright at the top.",
      "Critical accuracy rule: Transcribe ONLY what is visible in THIS image. If any field is blurry or unreadable, return empty string or null — NEVER guess or invent values.",
      "Critical layout rules for XPRESSBEES handwritten POD slips:",
      "- Receiver (under CONSIGNEE DETAILS) is partyName. NEVER return GEONIX (sender).",
      "- Pincode (under CONSIGNEE DETAILS) is the 6-digit receiver pincode. NEVER return sender pincode.",
      "- Under SHIPMENT DETAILS: Dimensions (cm) is LxBxH (IGNORE for weight). Actual weight (kg) is the rightmost cell DIRECTLY RIGHT of Dimensions — read handwritten digits LITERALLY. NEVER compute volumetric weight! NEVER confuse Declared Value with weight!",
      "- Total Pkgs is boxCount (integer only). The printed number below the barcode is docketNo.",
      "Critical layout rules for DELHIVERY SPOTON thermal labels:",
      "- TO: has partyName and 6-digit pincode. BOX:/COUNT is boxCount. WT: is weightKg. Barcode is docketNo.",
      partyHint,
      "Return ONLY valid JSON with keys: rotationNeededCW (0|90|180|270), courierName, docketNo, partyName, pincode, rawBoxText, boxCount, rawWeightText, weightKg, invoiceNo, date."
    ].filter(Boolean).join("\n");

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
      const apiRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: safeMime, data: cleanB64 } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
            thinkingConfig: { thinkingBudget: 512 }
          }
        })
      });

      if (!apiRes.ok) {
        const errText = await apiRes.text().catch(() => "");
        logger.error("Gemini API failed", { status: apiRes.status, errText: errText.slice(0, 300) });
        res.status(502).json({ error: `Gemini API error (${apiRes.status})` });
        return;
      }

      const data = await apiRes.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const textPart = parts.find(p => !p.thought && typeof p.text === "string") || parts[parts.length - 1];
      const rawText = textPart?.text || "{}";
      const parsed = JSON.parse(rawText);

      const wtCandidate = (parsed.weightKg !== null && parsed.weightKg !== undefined && parsed.weightKg !== "")
        ? parsed.weightKg : parsed.rawWeightText;
      const boxCandidate = (parsed.boxCount !== null && parsed.boxCount !== undefined && parsed.boxCount !== "")
        ? parsed.boxCount : parsed.rawBoxText;
      const rot = parseInt(parsed.rotationNeededCW, 10);

      const normalized = {
        rotationNeededCW: [0, 90, 180, 270].includes(rot) ? rot : 0,
        courierName: String(parsed.courierName || "").trim(),
        docketNo: String(parsed.docketNo || "").replace(/\s+/g, "").trim(),
        partyName: String(parsed.partyName || "").trim(),
        pincode: String(parsed.pincode || "").replace(/\D/g, "").slice(0, 6),
        boxCount: boxCandidate !== null && boxCandidate !== undefined && boxCandidate !== ""
          ? parseInt(String(boxCandidate).replace(/[^0-9]/g, ""), 10) || null
          : null,
        weightKg: wtCandidate !== null && wtCandidate !== undefined && wtCandidate !== ""
          ? parseFloat(String(wtCandidate).replace(/[^0-9.]/g, "")) || null
          : null,
        invoiceNo: String(parsed.invoiceNo || "").trim(),
        date: String(parsed.date || "").trim()
      };

      res.status(200).json({ ok: true, data: normalized });
    } catch (err) {
      logger.error("extractCourierDocket error", { message: String(err?.message || err) });
      res.status(500).json({ error: "Failed to extract docket details from image." });
    }
  }
);
