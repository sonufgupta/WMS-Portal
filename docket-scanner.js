/**
 * Geonix WMS — Courier Docket AI Camera Scanner & 4-Way Auto-Matcher
 *
 * Match rules (ALL 4 MUST MATCH to auto-attach tracking to a dispatch):
 *   1. Party Name  (normalized exact / substring / token / Levenshtein similarity)
 *   2. Box Count   (exact integer match, > 0)
 *   3. Weight (kg) (within ±5% tolerance of dispatch computed weight)
 *   4. Pincode     (exact 6-digit Indian pincode match)
 *
 * If ANY of the 4 fails, OR multiple dispatches match ambiguously, the docket
 * goes into the synced `wms_data/unmatched_dockets` Pending Queue where staff
 * can edit misread digits, inspect the 4-point checklist, and press Yes / No.
 */
(function () {
    'use strict';

    const DEFAULT_FN_URL = 'https://asia-south1-wms-portal-g.cloudfunctions.net/extractCourierDocket';
    const LS_FN_URL = 'wms_docket_fn_url';
    const LS_LOCAL_KEY = 'wms_docket_gemini_key';
    const LS_PENDING_CACHE = 'wms_unmatched_dockets_cache';
    const WEIGHT_TOLERANCE = 0.05; // Exact ±5% tolerance requested by user

    let pendingList = [];
    let firebaseListenerAttached = false;
    let isBusy = false;

    /* ---------------- Helpers ---------------- */
    function bridge() {
        return window.__wmsDocketBridge || null;
    }

    function esc(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function cleanPin(val) {
        return String(val ?? '').replace(/\D/g, '').slice(0, 6);
    }

    function normName(val) {
        return String(val ?? '')
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\b(pvt|ltd|private|limited|llp|co|company|m\s*s|ms|shri|sri)\b/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function levenshtein(a, b) {
        if (!a) return b.length;
        if (!b) return a.length;
        const m = a.length;
        const n = b.length;
        const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
        for (let i = 0; i <= m; i++) dp[i][0] = i;
        for (let j = 0; j <= n; j++) dp[0][j] = j;
        for (let i = 1; i <= m; i++) {
            for (let j = 1; j <= n; j++) {
                const cost = a[i - 1] === b[j - 1] ? 0 : 1;
                dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
            }
        }
        return dp[m][n];
    }

    function nameSimilarity(aRaw, bRaw) {
        const a = normName(aRaw);
        const b = normName(bRaw);
        if (!a || !b) return 0;
        if (a === b) return 1;
        const aCompact = a.replace(/\s+/g, '');
        const bCompact = b.replace(/\s+/g, '');
        if (aCompact === bCompact) return 1;
        if ((aCompact.length >= 4 && bCompact.includes(aCompact)) || (bCompact.length >= 4 && aCompact.includes(bCompact))) {
            return 0.92;
        }
        const tA = new Set(a.split(' ').filter(Boolean));
        const tB = new Set(b.split(' ').filter(Boolean));
        let common = 0;
        tA.forEach((t) => { if (tB.has(t)) common++; });
        const union = new Set([...tA, ...tB]).size;
        const jaccard = union ? common / union : 0;
        const dist = levenshtein(aCompact, bCompact);
        const maxLen = Math.max(aCompact.length, bCompact.length);
        const lev = maxLen ? 1 - dist / maxLen : 0;
        return Math.max(jaccard, lev);
    }

    function evaluateMatch(docket, disp) {
        const nameScore = nameSimilarity(docket.partyName, disp.shopName);
        const nameOk = nameScore >= 0.78;

        const dBoxes = parseInt(docket.boxCount, 10);
        const boxOk = Number.isFinite(dBoxes) && dBoxes > 0 && disp.totalBoxes > 0 && dBoxes === disp.totalBoxes;

        const dWt = parseFloat(docket.weightKg);
        const hasWt = Number.isFinite(dWt) && dWt > 0 && disp.totalWeight > 0;
        const wtDiffPct = hasWt ? (Math.abs(dWt - disp.totalWeight) / disp.totalWeight) : Infinity;
        const weightOk = hasWt && wtDiffPct <= WEIGHT_TOLERANCE;

        const dPin = cleanPin(docket.pincode);
        const sPin = cleanPin(disp.pincode);
        const pinOk = dPin.length === 6 && sPin.length === 6 && dPin === sPin;

        const matchedCount = (nameOk ? 1 : 0) + (boxOk ? 1 : 0) + (weightOk ? 1 : 0) + (pinOk ? 1 : 0);
        const allFourOk = nameOk && boxOk && weightOk && pinOk;
        // Ranking score (out of 100) for sorting suggested candidates in pending queue
        const rankScore = (nameOk ? 35 : nameScore * 28) + (pinOk ? 25 : 0) + (boxOk ? 20 : 0) + (weightOk ? 20 : Math.max(0, 14 - wtDiffPct * 40));

        return {
            nameOk,
            nameScore,
            boxOk,
            weightOk,
            wtDiffPct: Number.isFinite(wtDiffPct) ? wtDiffPct : null,
            pinOk,
            matchedCount,
            allFourOk,
            rankScore,
            alreadyTracked: !!(disp.docketNo && disp.docketNo !== docket.docketNo)
        };
    }

    function findMatchResult(docket) {
        const b = bridge();
        const dispatches = b ? b.getOutboundSummaries() : [];
        if (!dispatches.length) {
            return { status: 'unmatched', reason: 'No outbound dispatch records loaded', exactMatches: [], candidates: [] };
        }

        const evaluated = dispatches.map((disp) => ({
            disp,
            ev: evaluateMatch(docket, disp)
        }));

        const exactMatches = evaluated.filter((x) => x.ev.allFourOk && !x.ev.alreadyTracked);
        const byRank = (a, b2) => b2.ev.rankScore - a.ev.rankScore;

        // Strictly show RELEVANT candidates — never pollute the list with unrelated 0/4 or random 1/4 parties
        const bothNameAndPin = evaluated.filter((x) => x.ev.nameOk && x.ev.pinOk).sort(byRank);
        const nameOrPin = evaluated.filter((x) => x.ev.nameOk || x.ev.pinOk).sort(byRank);
        const atLeastTwo = evaluated.filter((x) => x.ev.matchedCount >= 2).sort(byRank);

        let candidates = [];
        let candidateScope = 'none';
        if (bothNameAndPin.length) {
            // Same party + same PIN: show only that party's records (untracked first, max 8)
            candidates = bothNameAndPin.slice(0, 8);
            candidateScope = 'name_and_pin';
        } else if (nameOrPin.length) {
            candidates = nameOrPin.slice(0, 8);
            candidateScope = 'name_or_pin';
        } else if (atLeastTwo.length) {
            candidates = atLeastTwo.slice(0, 5);
            candidateScope = 'partial';
        } else {
            candidates = evaluated.filter((x) => x.ev.matchedCount >= 1).sort(byRank).slice(0, 3);
            candidateScope = candidates.length ? 'weak' : 'none';
        }

        if (exactMatches.length === 1) {
            return { status: 'auto_matched', target: exactMatches[0], exactMatches, candidates, candidateScope: 'exact' };
        }
        if (exactMatches.length > 1) {
            return {
                status: 'unmatched',
                reason: `${exactMatches.length} dispatches match all 4 fields — confirm manually`,
                exactMatches,
                candidates: exactMatches.concat(candidates.filter((c) => !exactMatches.includes(c))).slice(0, 8),
                candidateScope: 'multiple_exact'
            };
        }

        const best = candidates[0];
        if (!best) {
            return { status: 'unmatched', reason: 'No matching dispatch found', exactMatches: [], candidates: [], candidateScope: 'none' };
        }
        return {
            status: 'unmatched',
            reason: `Only ${best.ev.matchedCount}/4 matched — verify & tap Yes/No`,
            exactMatches: [],
            candidates,
            candidateScope
        };
    }

    /* ---------------- Image Compression & Rotation ---------------- */
    function readAndCompressImage(file, maxDim, quality) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(new Error('Could not read photo file.'));
            reader.onload = () => {
                const img = new Image();
                img.onerror = () => reject(new Error('Unsupported or corrupted image.'));
                img.onload = () => {
                    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                    const w = Math.max(1, Math.round(img.width * scale));
                    const h = Math.max(1, Math.round(img.height * scale));
                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, w, h);
                    const dataUrl = canvas.toDataURL('image/jpeg', quality);
                    resolve({ dataUrl, base64: dataUrl.split(',')[1], mimeType: 'image/jpeg' });
                };
                img.src = reader.result;
            };
            reader.readAsDataURL(file);
        });
    }

    function rotateDataUrl(dataUrl, degreesCW, maxDim, quality) {
        return new Promise((resolve, reject) => {
            const deg = ((parseInt(degreesCW, 10) || 0) % 360 + 360) % 360;
            const img = new Image();
            img.onerror = () => reject(new Error('Image rotation failed.'));
            img.onload = () => {
                const swap = deg === 90 || deg === 270;
                const srcW = img.width;
                const srcH = img.height;
                const outW = swap ? srcH : srcW;
                const outH = swap ? srcW : srcH;
                const scale = maxDim ? Math.min(1, maxDim / Math.max(outW, outH)) : 1;
                const cw = Math.max(1, Math.round(outW * scale));
                const ch = Math.max(1, Math.round(outH * scale));
                const canvas = document.createElement('canvas');
                canvas.width = cw;
                canvas.height = ch;
                const ctx = canvas.getContext('2d');
                ctx.translate(cw / 2, ch / 2);
                ctx.rotate((deg * Math.PI) / 180);
                const dw = swap ? ch : cw;
                const dh = swap ? cw : ch;
                ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
                const outUrl = canvas.toDataURL('image/jpeg', quality || 0.90);
                resolve({ dataUrl: outUrl, base64: outUrl.split(',')[1], mimeType: 'image/jpeg' });
            };
            img.src = dataUrl;
        });
    }

    /* ---------------- Gemini Extraction ---------------- */
    function getFnUrl() {
        return (localStorage.getItem(LS_FN_URL) || DEFAULT_FN_URL).trim();
    }

    function getLocalGeminiKey() {
        return (localStorage.getItem(LS_LOCAL_KEY) || '').trim();
    }

    function getKnownPartyNames() {
        const b = bridge();
        if (!b || !b.getOutboundSummaries) return [];
        const seen = new Set();
        const names = [];
        for (const d of b.getOutboundSummaries()) {
            const n = String(d.shopName || '').trim();
            if (n && !seen.has(n.toUpperCase())) {
                seen.add(n.toUpperCase());
                names.push(n);
                if (names.length >= 60) break;
            }
        }
        return names;
    }

    function buildDocketPrompt(isSecondPass) {
        const parties = getKnownPartyNames();
        const partyHint = parties.length
            ? `Known receiver shop names for spelling help ONLY (if handwritten letters clearly match one, use its clean spelling; otherwise transcribe literally; NEVER pick a name from this list if it does not clearly match): ${parties.join(' | ')}`
            : '';
        return [
            'You are reading a photo of an Indian courier shipping docket / POD copy / thermal B2B label.',
            isSecondPass
                ? 'This image has been rotated upright. Read every printed and handwritten character carefully.'
                : 'The photo may be rotated 90, 180, or 270 degrees. First determine how many degrees CLOCKWISE (0, 90, 180, or 270) the image must be rotated so the printed courier logo (XPRESSBEES / DELHIVERY SPOTON) is upright at the top and readable left-to-right.',
            'Critical accuracy rule: Transcribe ONLY what is actually visible in THIS image. If any field (partyName, pincode, boxCount, weightKg, docketNo) is blurry, cut off, or unreadable, return "" (empty string) or null — NEVER guess or invent values!',
            'Critical layout rules for XPRESSBEES handwritten POD slips:',
            '- "Receiver" (under CONSIGNEE DETAILS, right half) is the partyName. NEVER return GEONIX (the sender).',
            '- "Pincode" (under CONSIGNEE DETAILS) is the 6-digit receiver pincode. NEVER return the sender pincode (CONSIGNOR DETAILS).',
            '- Under "SHIPMENT DETAILS":',
            '  * "Dimensions (cm)" contains L×B×H measurements — IGNORE for weight.',
            '  * "Actual weight (kg)" is the rightmost cell DIRECTLY RIGHT of Dimensions (cm). It holds ONE handwritten number. Read those handwritten digits LITERALLY!',
            '  * NEVER compute volumetric weight (L×B×H/divisor). NEVER confuse "Declared Value" (currency amount) with weight!',
            '  * "Total Pkgs" (number + optional BOX text) is boxCount (integer only).',
            '- The printed number directly below the barcode is docketNo.',
            'Critical layout rules for DELHIVERY SPOTON thermal labels:',
            '- "TO:" line has partyName and 6-digit pincode.',
            '- "BOX:" / "COUNT" is boxCount. "WT:" is weightKg. Printed barcode number is docketNo.',
            partyHint,
            'Return ONLY valid JSON with these exact keys:',
            '{',
            '  "rotationNeededCW": 0 | 90 | 180 | 270,',
            '  "courierName": "string",',
            '  "docketNo": "string (digits/letters only, no spaces)",',
            '  "partyName": "string",',
            '  "pincode": "string (6 digits only)",',
            '  "rawBoxText": "exact text seen in Total Pkgs / BOX cell",',
            '  "boxCount": integer or null,',
            '  "rawWeightText": "exact text seen in Actual weight (kg) / WT cell",',
            '  "weightKg": number or null,',
            '  "invoiceNo": "string (Tax Invoice / OID if visible, else empty)",',
            '  "date": "string (DD/MM/YYYY if visible, else empty)"',
            '}'
        ].filter(Boolean).join('\n');
    }

    function normalizeExtracted(raw) {
        const rot = parseInt(raw?.rotationNeededCW, 10);
        // Fallback parse from rawWeightText / rawBoxText if numeric field came back null
        const wtCandidate = (raw?.weightKg !== null && raw?.weightKg !== undefined && raw?.weightKg !== '')
            ? raw.weightKg
            : raw?.rawWeightText;
        const boxCandidate = (raw?.boxCount !== null && raw?.boxCount !== undefined && raw?.boxCount !== '')
            ? raw.boxCount
            : raw?.rawBoxText;
        const wtNum = wtCandidate !== null && wtCandidate !== undefined && wtCandidate !== ''
            ? parseFloat(String(wtCandidate).replace(/[^0-9.]/g, ''))
            : NaN;
        const boxNum = boxCandidate !== null && boxCandidate !== undefined && boxCandidate !== ''
            ? parseInt(String(boxCandidate).replace(/[^0-9]/g, ''), 10)
            : NaN;

        return {
            rotationNeededCW: [0, 90, 180, 270].includes(rot) ? rot : 0,
            courierName: String(raw?.courierName || '').trim(),
            docketNo: String(raw?.docketNo || '').replace(/\s+/g, '').trim(),
            partyName: String(raw?.partyName || '').trim(),
            pincode: cleanPin(raw?.pincode || ''),
            boxCount: Number.isFinite(boxNum) && boxNum > 0 ? boxNum : null,
            weightKg: Number.isFinite(wtNum) && wtNum > 0 ? wtNum : null,
            invoiceNo: String(raw?.invoiceNo || '').trim(),
            date: String(raw?.date || '').trim()
        };
    }

    async function extractViaCloudFunction(base64, mimeType, isSecondPass) {
        const b = bridge();
        const token = b && b.getAuthToken ? await b.getAuthToken() : '';
        if (!token) throw new Error('NO_AUTH_TOKEN');

        const url = getFnUrl();
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`
            },
            body: JSON.stringify({
                imageBase64: base64,
                mimeType,
                isSecondPass: !!isSecondPass,
                knownParties: getKnownPartyNames()
            })
        });
        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            throw new Error(errJson.error || `Cloud Function HTTP ${res.status}`);
        }
        const json = await res.json();
        if (!json || !json.data) throw new Error('Empty response from Cloud Function');
        return normalizeExtracted(json.data);
    }

    async function callGeminiGenerate(url, payload) {
        let res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        // Safe fallback if thinkingConfig is unsupported by an older key/model endpoint
        if (!res.ok && res.status === 400 && payload.generationConfig?.thinkingConfig) {
            const cleanPayload = {
                ...payload,
                generationConfig: { ...payload.generationConfig }
            };
            delete cleanPayload.generationConfig.thinkingConfig;
            res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(cleanPayload)
            });
        }
        return res;
    }

    async function extractViaLocalGeminiKey(base64, mimeType, apiKey, isSecondPass) {
        const prompt = buildDocketPrompt(isSecondPass);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
        const payload = {
            contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: base64 } }] }],
            generationConfig: {
                temperature: 0,
                responseMimeType: 'application/json',
                thinkingConfig: { thinkingBudget: 512 }
            }
        };
        const res = await callGeminiGenerate(url, payload);
        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            throw new Error(`Gemini API HTTP ${res.status}${errBody ? ': ' + errBody.slice(0, 120) : ''}`);
        }
        const json = await res.json();
        const parts = json?.candidates?.[0]?.content?.parts || [];
        // Skip any thought part if returned separately
        const textPart = parts.find((p) => !p.thought && typeof p.text === 'string') || parts[parts.length - 1];
        const text = textPart?.text || '{}';
        return normalizeExtracted(JSON.parse(text));
    }

    async function extractDocketFromImage(base64, mimeType, isSecondPass) {
        const localKey = getLocalGeminiKey();
        if (localKey) {
            return await extractViaLocalGeminiKey(base64, mimeType, localKey, isSecondPass);
        }
        return await extractViaCloudFunction(base64, mimeType, isSecondPass);
    }

    /* ---------------- Pending Queue Persistence (Firebase RTDB) ---------------- */
    function loadLocalPending() {
        try {
            const arr = JSON.parse(localStorage.getItem(LS_PENDING_CACHE) || '[]');
            return Array.isArray(arr) ? arr : [];
        } catch {
            return [];
        }
    }

    function savePendingList(list, forceRerender) {
        pendingList = Array.isArray(list) ? list : [];
        try {
            localStorage.setItem(LS_PENDING_CACHE, JSON.stringify(pendingList));
        } catch {
            // Ignore quota issues if thumbnails exceed localStorage
        }
        const b = bridge();
        if (b && b.isFirebaseReady() && b.getDb()) {
            b.getDb().ref('wms_data/unmatched_dockets').set(pendingList).catch((err) => {
                console.warn('Could not sync unmatched_dockets:', err);
            });
        }
        renderPendingQueue(forceRerender);
    }

    function attachFirebaseListener() {
        if (firebaseListenerAttached) return;
        const b = bridge();
        if (!b || !b.isFirebaseReady() || !b.getDb()) return;
        firebaseListenerAttached = true;
        b.getDb().ref('wms_data/unmatched_dockets').on('value', (snap) => {
            const val = snap.val();
            if (!val) pendingList = [];
            else if (Array.isArray(val)) pendingList = val.filter(Boolean);
            else if (typeof val === 'object') pendingList = Object.values(val).filter(Boolean);
            try {
                localStorage.setItem(LS_PENDING_CACHE, JSON.stringify(pendingList));
            } catch { /* ignore */ }
            renderPendingQueue();
        });
    }

    /* ---------------- UI Status Toast ---------------- */
    function setStatus(msg, tone) {
        const el = document.getElementById('docketScanStatus');
        if (!el) return;
        if (!msg) {
            el.style.display = 'none';
            el.innerHTML = '';
            return;
        }
        el.style.display = 'flex';
        el.className = `docket-status-bar ${tone || 'info'}`;
        el.innerHTML = msg;
    }

    /* ---------------- Session HD Preview Cache & Drive HD Helper ---------------- */
    const hdPreviewCache = new Map();
    function cacheHdPreview(id, dataUrl) {
        if (!id || !dataUrl) return;
        hdPreviewCache.set(id, dataUrl);
        if (hdPreviewCache.size > 25) {
            const oldestKey = hdPreviewCache.keys().next().value;
            if (oldestKey) hdPreviewCache.delete(oldestKey);
        }
    }
    function extractDriveFileId(item) {
        if (item?.driveFileId) return String(item.driveFileId).trim();
        const url = String(item?.driveUrl || '');
        const m1 = url.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
        if (m1) return m1[1];
        const m2 = url.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
        return m2 ? m2[1] : '';
    }

    /* ---------------- Core Processing Flow ---------------- */
    function processExtractedDocket(docketData, thumbDataUrl, driveMeta, fullDataUrl) {
        const normalized = normalizeExtracted(docketData);
        const match = findMatchResult(normalized);

        const dupDisp = normalized.docketNo
            ? (bridge()?.getOutboundSummaries() || []).find((d) => d.docketNo && d.docketNo === normalized.docketNo)
            : null;
        const dupPending = normalized.docketNo
            ? pendingList.find((p) => p.docketNo && p.docketNo === normalized.docketNo)
            : null;

        if (match.status === 'auto_matched' && !dupDisp && !dupPending) {
            const disp = match.target.disp;
            const b = bridge();
            const ok = b && b.attachDocket(disp.id, {
                courierName: normalized.courierName || 'Courier',
                docketNo: normalized.docketNo,
                docketMatchedAt: Date.now(),
                docketMatchMode: 'auto',
                docketWeightKg: normalized.weightKg,
                docketBoxes: normalized.boxCount,
                docketInvoiceNo: normalized.invoiceNo || '',
                docketDriveUrl: driveMeta?.fileUrl || '',
                docketDriveFileId: driveMeta?.fileId || ''
            });
            if (ok) {
                setStatus(
                    `<span><strong>Auto-matched (4/4)</strong> — ${esc(normalized.courierName || 'Courier')} <code class="font-mono">${esc(normalized.docketNo || 'N/A')}</code> → <strong>${esc(disp.shopName)}</strong> (${esc(disp.invoiceNo)})${driveMeta?.fileUrl ? ' · Saved to Drive' : ''}</span>`,
                    'ok'
                );
                return { autoMatched: true, disp };
            }
        }

        // Unmatched, ambiguous, or duplicate docket # → add to Pending Queue for Yes/No review
        const pendingReason = dupDisp
            ? `Duplicate Docket # (already on ${dupDisp.shopName}) — check photo & edit`
            : dupPending
                ? `Duplicate Docket # (already in Pending) — check photo & edit`
                : match.reason;
        const item = {
            id: `dkt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            createdAt: Date.now(),
            courierName: normalized.courierName,
            docketNo: normalized.docketNo,
            partyName: normalized.partyName,
            pincode: normalized.pincode,
            boxCount: normalized.boxCount,
            weightKg: normalized.weightKg,
            invoiceNo: normalized.invoiceNo,
            date: normalized.date,
            reason: pendingReason,
            thumb: thumbDataUrl || '',
            driveUrl: driveMeta?.fileUrl || '',
            driveFileId: driveMeta?.fileId || ''
        };
        if (fullDataUrl) cacheHdPreview(item.id, fullDataUrl);
        savePendingList([...pendingList, item].slice(0, 80));
        setStatus(
            `<span><strong>Moved to Unmatched Pending:</strong> ${esc(pendingReason)}.</span>`,
            'warn'
        );
        return { autoMatched: false, item };
    }

    async function processSingleImageFile(file, progressPrefix, isBatch) {
        let full = null;
        let thumb = null;
        try {
            setStatus(`<span class="docket-spinner"></span><span>${progressPrefix}Reading docket with Gemini Vision AI...</span>`, 'info');
            [full, thumb] = await Promise.all([
                readAndCompressImage(file, 2048, 0.92),
                readAndCompressImage(file, 220, 0.72)
            ]);
            let uploadSource = full;
            let extracted = await extractDocketFromImage(full.base64, full.mimeType, false);

            // Auto-rotate sideways/upside-down slips (like Xpressbees POD photos) upright and re-read once!
            if (extracted.rotationNeededCW && extracted.rotationNeededCW !== 0) {
                setStatus(`<span class="docket-spinner"></span><span>${progressPrefix}Auto-rotating slip upright &amp; checking digits...</span>`, 'info');
                const [rotFull, rotThumb] = await Promise.all([
                    rotateDataUrl(full.dataUrl, extracted.rotationNeededCW, 2048, 0.92),
                    rotateDataUrl(thumb.dataUrl, extracted.rotationNeededCW, 220, 0.72)
                ]);
                uploadSource = rotFull;
                thumb = rotThumb;
                try {
                    const pass2 = await extractDocketFromImage(rotFull.base64, rotFull.mimeType, true);
                    extracted = {
                        ...extracted,
                        courierName: pass2.courierName || extracted.courierName,
                        docketNo: pass2.docketNo || extracted.docketNo,
                        partyName: pass2.partyName || extracted.partyName,
                        pincode: pass2.pincode || extracted.pincode,
                        boxCount: pass2.boxCount !== null ? pass2.boxCount : extracted.boxCount,
                        weightKg: pass2.weightKg !== null ? pass2.weightKg : extracted.weightKg,
                        invoiceNo: pass2.invoiceNo || extracted.invoiceNo,
                        date: pass2.date || extracted.date
                    };
                } catch (e2) {
                    console.warn('Upright second pass skipped:', e2);
                }
            }

            // Optional free Google Drive upload (keeps Firebase RTDB light!)
            let driveMeta = null;
            if (window.__wmsDriveUpload && window.__wmsDriveUpload.isConfigured()) {
                try {
                    setStatus(`<span class="docket-spinner"></span><span>${progressPrefix}Saving photo to Google Drive...</span>`, 'info');
                    const up = await window.__wmsDriveUpload.uploadDocketPhoto({
                        base64: uploadSource.base64,
                        mimeType: uploadSource.mimeType,
                        shopName: extracted.partyName,
                        invoiceNo: extracted.invoiceNo,
                        docketNo: extracted.docketNo
                    });
                    if (up && up.ok) driveMeta = up;
                } catch (upErr) {
                    console.warn('Drive auto-upload skipped:', upErr);
                }
            }

            const result = processExtractedDocket(extracted, thumb.dataUrl, driveMeta, uploadSource.dataUrl);
            return result.autoMatched ? 'auto' : 'pending';
        } catch (err) {
            const msg = String(err?.message || err);
            console.warn('Docket AI extract failed:', msg);
            // Still back up photo to Google Drive even if Gemini AI is busy/rate-limited!
            let driveMeta = null;
            if (full && window.__wmsDriveUpload && window.__wmsDriveUpload.isConfigured()) {
                try {
                    setStatus(`<span class="docket-spinner"></span><span>${progressPrefix}AI busy — saving photo to Google Drive...</span>`, 'info');
                    const up = await window.__wmsDriveUpload.uploadDocketPhoto({
                        base64: full.base64,
                        mimeType: full.mimeType,
                        shopName: 'UNREAD_DOCKET',
                        invoiceNo: '',
                        docketNo: String(Date.now())
                    });
                    if (up && up.ok) driveMeta = up;
                } catch (upErr) {
                    console.warn('Fallback Drive upload failed:', upErr);
                }
            }
            if (full) {
                const reasonText = /429|quota|demand|RESOURCE_EXHAUSTED/i.test(msg)
                    ? 'AI busy / high demand — fill details & tap Yes/No'
                    : `AI unread (${msg.slice(0, 60)}) — fill details & tap Yes/No`;
                const item = {
                    id: `dkt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    createdAt: Date.now(),
                    courierName: '',
                    docketNo: '',
                    partyName: '',
                    pincode: '',
                    boxCount: null,
                    weightKg: null,
                    invoiceNo: '',
                    date: '',
                    reason: reasonText,
                    thumb: thumb ? thumb.dataUrl : '',
                    driveUrl: driveMeta?.fileUrl || '',
                    driveFileId: driveMeta?.fileId || ''
                };
                cacheHdPreview(item.id, full.dataUrl);
                savePendingList([...pendingList, item].slice(0, 80));
                if (!isBatch) {
                    setStatus(
                        `<span>${esc(reasonText)}${driveMeta?.fileUrl ? ' · <strong>Saved to Drive</strong>' : ''}</span>`,
                        'warn'
                    );
                }
                return 'pending';
            }
            if (!isBatch) {
                setStatus(`<span><strong>Upload failed:</strong> ${esc(msg.slice(0, 120))}</span>`, 'bad');
            }
            return 'failed';
        }
    }

    async function handleFilesSelected(fileList) {
        const files = Array.from(fileList || []).filter(Boolean);
        if (!files.length || isBusy) return;
        isBusy = true;

        const isBatch = files.length > 1;
        let autoCount = 0;
        let pendCount = 0;
        let failCount = 0;

        try {
            for (let i = 0; i < files.length; i++) {
                const prefix = isBatch ? `<strong>Photo ${i + 1}/${files.length}:</strong> ` : '';
                const outcome = await processSingleImageFile(files[i], prefix, isBatch);
                if (outcome === 'auto') autoCount++;
                else if (outcome === 'pending') pendCount++;
                else failCount++;

                // Small breather between batch Gemini calls to avoid free-tier rate limits
                if (isBatch && i < files.length - 1) {
                    await new Promise((r) => setTimeout(r, 600));
                }
            }

            if (isBatch) {
                const parts = [`<strong>Done (${files.length} photos):</strong>`];
                parts.push(`${autoCount} auto-matched`);
                if (pendCount > 0) parts.push(`${pendCount} pending — tap "Pending: ${pendingList.length}" to review`);
                if (failCount > 0) parts.push(`${failCount} failed`);
                const tone = failCount > 0 && autoCount === 0 && pendCount === 0 ? 'bad' : (pendCount > 0 ? 'warn' : 'ok');
                setStatus(`<span>${parts.join(' · ')}</span>`, tone);
            }
        } finally {
            isBusy = false;
        }
    }

    /* ---------------- Pending Queue Renderer (ONE card at a time, FIFO) ---------------- */
    const expandedShowAllIds = new Set();
    let renderedPendingId = null;

    function buildChip(label, ok, extra) {
        return `<span class="docket-check-chip ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✕'} ${esc(label)}${extra ? ` <small>${esc(extra)}</small>` : ''}</span>`;
    }

    function renderPendingQueue(forceRerender) {
        const container = document.getElementById('docketPendingList');
        const badge = document.getElementById('docketPendingCount');
        const pendingModal = document.getElementById('docketPendingModal');
        const modalTitle = document.getElementById('docketPendingModalTitle');
        if (badge) {
            badge.textContent = `Pending: ${pendingList.length}`;
            badge.classList.toggle('has-items', pendingList.length > 0);
        }
        if (modalTitle) {
            modalTitle.textContent = pendingList.length
                ? `Pending Dockets (${pendingList.length})`
                : 'Pending Dockets';
        }
        if (!container) return;

        if (!pendingList.length) {
            renderedPendingId = null;
            container.innerHTML = '';
            container.style.display = 'none';
            if (pendingModal) pendingModal.classList.remove('active');
            return;
        }
        container.style.display = 'flex';

        // Strict 1-card-at-a-time FIFO queue: always show ONLY pendingList[0]
        const currentItem = pendingList[0];
        const remainingCount = pendingList.length - 1;

        // Don't wipe active typing if a background batch photo appended a new item at the end
        if (!forceRerender && renderedPendingId === currentItem.id && container.querySelector('.docket-pending-item')) {
            const strip = container.querySelector('.docket-queue-strip');
            if (strip) {
                strip.innerHTML = `<span>Unmatched 1 of ${pendingList.length}</span>` +
                    (remainingCount > 0 ? `<span class="q-more">${remainingCount} more waiting</span>` : `<span class="q-more">Last one</span>`);
            }
            return;
        }
        renderedPendingId = currentItem.id;

        const b = bridge();
        const allDispatches = b ? b.getOutboundSummaries() : [];

        const stripHtml = `<div class="docket-queue-strip"><span>Unmatched 1 of ${pendingList.length}</span>` +
            (remainingCount > 0 ? `<span class="q-more">${remainingCount} more waiting</span>` : `<span class="q-more">Last one</span>`) +
            `</div>`;

        container.innerHTML = stripHtml + [currentItem]
            .map((item) => {
                const match = findMatchResult(item);
                const showAll = expandedShowAllIds.has(item.id);
                const sortedOptions = showAll
                    ? allDispatches
                          .map((disp) => ({ disp, ev: evaluateMatch(item, disp) }))
                          .sort((a, b2) => b2.ev.rankScore - a.ev.rankScore)
                    : (match.candidates.length ? match.candidates : []);
                const top = sortedOptions[0];
                const ev = top ? top.ev : { nameOk: false, boxOk: false, weightOk: false, pinOk: false, wtDiffPct: null };
                const wtExtra = ev.wtDiffPct !== null ? `(${(ev.wtDiffPct * 100).toFixed(1)}%)` : '';

                const optionsHtml = sortedOptions.length
                    ? sortedOptions
                          .map((c, idx) => {
                              const d = c.disp;
                              const label = `${d.shopName} · ${d.invoiceNo} · PIN ${d.pincode || '—'} · ${d.totalBoxes} box · ${d.totalWeight.toFixed(1)} kg [${c.ev.matchedCount}/4]`;
                              return `<option value="${esc(d.id)}" ${idx === 0 ? 'selected' : ''}>${esc(label)}</option>`;
                          })
                          .join('')
                    : `<option value="">No related dispatch found — tap "Show all dispatches"</option>`;

                const scopeLabel = match.candidateScope === 'name_and_pin'
                    ? 'Matching party & PIN only'
                    : match.candidateScope === 'name_or_pin'
                        ? 'Matching party or PIN only'
                        : 'Closest matches';

                return `
                    <div class="docket-pending-item" data-pending-id="${esc(item.id)}">
                        <div class="docket-pending-top">
                            <div style="display:flex;flex-direction:column;align-items:center;gap:4px;flex-shrink:0;">
                                ${item.thumb ? `<img src="${esc(item.thumb)}" alt="Docket photo" class="docket-thumb" data-action="zoom-thumb">` : `<div class="docket-thumb-empty">📄</div>`}
                                ${item.driveUrl ? `<a href="${esc(item.driveUrl)}" target="_blank" rel="noopener noreferrer" class="btn-view-docket-photo" style="font-size:0.62rem;padding:2px 6px;">HD ↗</a>` : ''}
                            </div>
                            <div class="docket-pending-meta">
                                <div class="docket-pending-head">
                                    <span class="docket-courier-pill">${esc(item.courierName || 'COURIER?')}</span>
                                    <span class="font-mono docket-no-pill">${esc(item.docketNo || 'No Docket #')}</span>
                                </div>
                                <div class="docket-pending-reason">${esc(item.reason || 'Needs staff confirmation')}</div>
                                <div class="docket-edit-grid">
                                    <label>Party<input type="text" class="dkt-fld" data-fld="partyName" value="${esc(item.partyName || '')}" placeholder="Party name"></label>
                                    <label>PIN<input type="text" class="dkt-fld font-mono" data-fld="pincode" value="${esc(item.pincode || '')}" maxlength="6" placeholder="6 digits"></label>
                                    <label>Boxes<input type="number" class="dkt-fld font-mono" data-fld="boxCount" value="${item.boxCount ?? ''}" min="1" placeholder="Boxes"></label>
                                    <label>Weight (kg)<input type="number" step="0.1" class="dkt-fld font-mono" data-fld="weightKg" value="${item.weightKg ?? ''}" min="0" placeholder="kg"></label>
                                    <label>Courier<input type="text" class="dkt-fld" data-fld="courierName" value="${esc(item.courierName || '')}" placeholder="Courier"></label>
                                    <label>Docket #<input type="text" class="dkt-fld font-mono" data-fld="docketNo" value="${esc(item.docketNo || '')}" placeholder="Tracking ID"></label>
                                </div>
                            </div>
                        </div>

                        <div class="docket-check-row">
                            ${buildChip('Name', ev.nameOk)}
                            ${buildChip('Boxes', ev.boxOk)}
                            ${buildChip('Weight ±5%', ev.weightOk, wtExtra)}
                            ${buildChip('PIN', ev.pinOk)}
                        </div>

                        <div class="docket-match-select-row">
                            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                                <label class="docket-select-label">Match to dispatch (${esc(showAll ? 'All dispatches' : scopeLabel)}):</label>
                                <button type="button" data-action="toggle-show-all" data-pending-id="${esc(item.id)}" style="background:none;border:none;padding:0;font-size:0.68rem;font-weight:700;color:var(--text-secondary);text-decoration:underline;cursor:pointer;">${showAll ? 'Related only' : 'Show all dispatches'}</button>
                            </div>
                            <select class="docket-candidate-select" data-pending-id="${esc(item.id)}">${optionsHtml}</select>
                        </div>

                        <div class="docket-yn-actions">
                            <button type="button" class="btn-secondary btn-sm" data-action="recheck" data-pending-id="${esc(item.id)}">Re-check</button>
                            <button type="button" class="docket-btn-no" data-action="reject" data-pending-id="${esc(item.id)}">No — Skip</button>
                            <button type="button" class="docket-btn-yes" data-action="confirm" data-pending-id="${esc(item.id)}">Yes — Match</button>
                        </div>
                    </div>
                `;
            })
            .join('');
    }

    function readEditedFields(cardEl, item) {
        const updated = { ...item };
        cardEl.querySelectorAll('.dkt-fld').forEach((inp) => {
            const k = inp.dataset.fld;
            if (k === 'boxCount') updated[k] = inp.value ? parseInt(inp.value, 10) : null;
            else if (k === 'weightKg') updated[k] = inp.value ? parseFloat(inp.value) : null;
            else if (k === 'pincode') updated[k] = cleanPin(inp.value);
            else updated[k] = inp.value.trim();
        });
        return updated;
    }

    /* ---------------- Modals ---------------- */
    let manualThumb = '';
    function openManualModal(prefill, thumbUrl) {
        manualThumb = thumbUrl || '';
        const modal = document.getElementById('docketManualModal');
        if (!modal) return;
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
        set('dktManualCourier', prefill?.courierName || '');
        set('dktManualDocketNo', prefill?.docketNo || '');
        set('dktManualParty', prefill?.partyName || '');
        set('dktManualPin', prefill?.pincode || '');
        set('dktManualBoxes', prefill?.boxCount ?? '');
        set('dktManualWeight', prefill?.weightKg ?? '');
        const thumbPreview = document.getElementById('dktManualThumb');
        if (thumbPreview) {
            if (manualThumb) { thumbPreview.src = manualThumb; thumbPreview.style.display = 'block'; }
            else { thumbPreview.style.display = 'none'; }
        }
        modal.classList.add('active');
    }

    function isAiConnected() {
        const customFn = (localStorage.getItem(LS_FN_URL) || '').trim();
        return Boolean(getLocalGeminiKey() || (customFn && customFn !== DEFAULT_FN_URL));
    }

    function updateAiStatusPill() {
        const pill = document.getElementById('btnDocketAiSetup');
        if (!pill) return;
        if (isAiConnected()) {
            pill.textContent = 'AI Connected';
            pill.classList.add('connected');
            pill.title = 'Gemini Vision AI connected (password protected)';
        } else {
            pill.textContent = 'AI Setup';
            pill.classList.remove('connected');
            pill.title = 'Configure Gemini Vision AI (password protected)';
        }
    }

    async function openAiConfigModal() {
        const b = bridge();
        if (!b || typeof b.verifyPasscode !== 'function') {
            alert('Security check unavailable. Please wait a second and try again.');
            return;
        }
        const authResult = await b.verifyPasscode('staff', 'Enter passcode to access AI Setup:');
        if (authResult !== true) {
            if (authResult === false) alert('Incorrect passcode! Access denied.');
            return;
        }
        const modal = document.getElementById('docketAiConfigModal');
        if (!modal) return;
        const fnInp = document.getElementById('dktCfgFnUrl');
        const keyInp = document.getElementById('dktCfgGeminiKey');
        if (fnInp) fnInp.value = getFnUrl();
        if (keyInp) keyInp.value = getLocalGeminiKey();
        modal.classList.add('active');
    }

    /* ---------------- Full-Screen Lightbox Zoom & Pan State ---------------- */
    const lbState = { scale: 1, tx: 0, ty: 0, minScale: 1, maxScale: 5 };
    function applyLbTransform(smooth) {
        const img = document.getElementById('docketPhotoPreviewImg');
        const pct = document.getElementById('dktLbZoomReset');
        if (img) {
            img.style.transition = smooth ? 'transform 0.18s ease-out' : 'none';
            img.style.transform = `translate3d(${lbState.tx}px, ${lbState.ty}px, 0) scale(${lbState.scale})`;
        }
        if (pct) pct.textContent = `${Math.round(lbState.scale * 100)}%`;
    }
    function clampLbPan() {
        const stage = document.getElementById('docketPhotoStage');
        const img = document.getElementById('docketPhotoPreviewImg');
        if (!stage || !img || lbState.scale <= 1.01) {
            lbState.tx = 0;
            lbState.ty = 0;
            return;
        }
        const sRect = stage.getBoundingClientRect();
        const baseW = img.offsetWidth || sRect.width;
        const baseH = img.offsetHeight || sRect.height;
        const maxX = Math.max(0, (baseW * lbState.scale - sRect.width) / 2 + 40);
        const maxY = Math.max(0, (baseH * lbState.scale - sRect.height) / 2 + 40);
        lbState.tx = Math.max(-maxX, Math.min(maxX, lbState.tx));
        lbState.ty = Math.max(-maxY, Math.min(maxY, lbState.ty));
    }
    function resetLbZoom(smooth) {
        lbState.scale = 1;
        lbState.tx = 0;
        lbState.ty = 0;
        applyLbTransform(smooth);
    }
    function setLbScale(nextScale, smooth, focalX, focalY) {
        const clamped = Math.max(lbState.minScale, Math.min(lbState.maxScale, nextScale));
        if (clamped <= 1.01) {
            resetLbZoom(smooth);
            return;
        }
        if (typeof focalX === 'number' && typeof focalY === 'number') {
            const stage = document.getElementById('docketPhotoStage');
            if (stage) {
                const r = stage.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                const cy = r.top + r.height / 2;
                const dx = focalX - cx;
                const dy = focalY - cy;
                const ratio = clamped / lbState.scale;
                lbState.tx = dx - (dx - lbState.tx) * ratio;
                lbState.ty = dy - (dy - lbState.ty) * ratio;
            }
        }
        lbState.scale = clamped;
        clampLbPan();
        applyLbTransform(smooth);
    }

    function openPhotoPreview(itemOrSrc) {
        const modal = document.getElementById('docketPhotoModal');
        const img = document.getElementById('docketPhotoPreviewImg');
        const note = document.getElementById('docketPhotoQualityNote');
        const driveLink = document.getElementById('docketPhotoDriveLink');
        const driveSep = document.getElementById('dktLbDriveSep');
        if (!modal || !img || !itemOrSrc) return;

        resetLbZoom(false);

        const isObj = typeof itemOrSrc === 'object';
        const thumbSrc = isObj ? String(itemOrSrc.thumb || '') : String(itemOrSrc);
        const itemId = isObj ? String(itemOrSrc.id || '') : '';
        const driveUrl = isObj ? String(itemOrSrc.driveUrl || '') : '';
        const fileId = isObj ? extractDriveFileId(itemOrSrc) : '';
        const sessionHd = itemId ? hdPreviewCache.get(itemId) : '';

        if (driveLink) {
            if (driveUrl) {
                driveLink.href = driveUrl;
                driveLink.style.display = 'inline-flex';
                if (driveSep) driveSep.style.display = 'block';
            } else {
                driveLink.href = '#';
                driveLink.style.display = 'none';
                if (driveSep) driveSep.style.display = 'none';
            }
        }

        // Prevent stale onload/onerror from a previous photo
        img.onload = null;
        img.onerror = null;

        if (sessionHd) {
            img.src = sessionHd;
            if (note) note.textContent = 'HD Original';
        } else if (fileId) {
            // Show thumb immediately so there's zero blank flash, then swap to Drive HD
            if (thumbSrc) img.src = thumbSrc;
            if (note) note.textContent = 'Loading HD…';
            const urls = [
                `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1600`,
                `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w1600`
            ];
            let tryIdx = 0;
            const tryLoad = () => {
                if (tryIdx >= urls.length) {
                    if (note) note.textContent = driveUrl ? 'Preview — tap Open ↗ for HD' : 'Preview only';
                    return;
                }
                const candidate = urls[tryIdx++];
                const probe = new Image();
                probe.referrerPolicy = 'no-referrer';
                probe.onload = () => {
                    if (modal.classList.contains('active')) {
                        img.src = candidate;
                        if (note) note.textContent = 'HD · Drive';
                    }
                };
                probe.onerror = tryLoad;
                probe.src = candidate;
            };
            tryLoad();
        } else {
            img.src = thumbSrc;
            if (note) note.textContent = 'Preview only';
        }

        modal.classList.add('active');
    }

    function bindLightboxGestures() {
        const modal = document.getElementById('docketPhotoModal');
        const stage = document.getElementById('docketPhotoStage');
        const img = document.getElementById('docketPhotoPreviewImg');
        if (!modal || !stage || !img) return;

        document.getElementById('dktLbZoomIn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            setLbScale(lbState.scale * 1.45, true);
        });
        document.getElementById('dktLbZoomOut')?.addEventListener('click', (e) => {
            e.stopPropagation();
            setLbScale(lbState.scale / 1.45, true);
        });
        document.getElementById('dktLbZoomReset')?.addEventListener('click', (e) => {
            e.stopPropagation();
            resetLbZoom(true);
        });

        // Escape key closes lightbox first, then Pending modal if open
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if (modal.classList.contains('active')) {
                modal.classList.remove('active');
                resetLbZoom(false);
                return;
            }
            const camModal = document.getElementById('docketMultiCamModal');
            if (camModal && camModal.classList.contains('active')) {
                dmcCloseModal(false);
                return;
            }
            const pendingModal = document.getElementById('docketPendingModal');
            if (pendingModal && pendingModal.classList.contains('active')) {
                pendingModal.classList.remove('active');
            }
        });

        // Desktop mouse wheel zoom centered on cursor
        stage.addEventListener('wheel', (e) => {
            if (!modal.classList.contains('active')) return;
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.18 : 0.85;
            setLbScale(lbState.scale * factor, false, e.clientX, e.clientY);
        }, { passive: false });

        // Unified pointer drag (1-finger / mouse pan) & 2-finger pinch zoom
        const pointers = new Map();
        let dragStart = null;
        let pinchStart = null;
        let downTarget = null;
        let movedDuringTap = false;
        let lastTapTime = 0;
        let lastTapPos = { x: 0, y: 0 };

        const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
        const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

        stage.addEventListener('pointerdown', (e) => {
            if (e.button && e.button !== 0) return;
            downTarget = e.target;
            stage.setPointerCapture?.(e.pointerId);
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            movedDuringTap = false;

            if (pointers.size === 1) {
                dragStart = { x: e.clientX, y: e.clientY, tx: lbState.tx, ty: lbState.ty };
                pinchStart = null;
                if (lbState.scale > 1.01) stage.classList.add('is-dragging');
            } else if (pointers.size === 2) {
                const [p1, p2] = Array.from(pointers.values());
                pinchStart = { dist: Math.max(10, dist(p1, p2)), scale: lbState.scale, center: mid(p1, p2) };
                dragStart = null;
                movedDuringTap = true;
            }
        });

        stage.addEventListener('pointermove', (e) => {
            if (!pointers.has(e.pointerId)) return;
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

            if (pointers.size === 2 && pinchStart) {
                const [p1, p2] = Array.from(pointers.values());
                const curDist = Math.max(10, dist(p1, p2));
                const nextScale = pinchStart.scale * (curDist / pinchStart.dist);
                const c = mid(p1, p2);
                setLbScale(nextScale, false, c.x, c.y);
                movedDuringTap = true;
            } else if (pointers.size === 1 && dragStart) {
                const dx = e.clientX - dragStart.x;
                const dy = e.clientY - dragStart.y;
                if (Math.hypot(dx, dy) > 6) movedDuringTap = true;
                if (lbState.scale > 1.01) {
                    lbState.tx = dragStart.tx + dx;
                    lbState.ty = dragStart.ty + dy;
                    clampLbPan();
                    applyLbTransform(false);
                }
            }
        });

        const endPointer = (e) => {
            if (!pointers.has(e.pointerId)) return;
            const wasSingleTap = pointers.size === 1 && !movedDuringTap;
            const tapTarget = downTarget;
            pointers.delete(e.pointerId);
            if (pointers.size < 2) pinchStart = null;
            if (pointers.size === 1) {
                const [rem] = Array.from(pointers.values());
                dragStart = { x: rem.x, y: rem.y, tx: lbState.tx, ty: lbState.ty };
            } else {
                dragStart = null;
                downTarget = null;
                stage.classList.remove('is-dragging');
            }

            if (wasSingleTap) {
                const now = Date.now();
                const nearPrev = Math.hypot(e.clientX - lastTapPos.x, e.clientY - lastTapPos.y) < 36;
                if (now - lastTapTime < 280 && nearPrev) {
                    // Double-tap / double-click toggles 1x <-> 2.5x at tap spot
                    lastTapTime = 0;
                    if (lbState.scale > 1.2) resetLbZoom(true);
                    else setLbScale(2.5, true, e.clientX, e.clientY);
                } else {
                    lastTapTime = now;
                    lastTapPos = { x: e.clientX, y: e.clientY };
                    // Single tap on empty dark backdrop outside image closes lightbox (when not zoomed)
                    if (tapTarget === stage && lbState.scale <= 1.01) {
                        modal.classList.remove('active');
                        resetLbZoom(false);
                    }
                }
            }
        };

        stage.addEventListener('pointerup', endPointer);
        stage.addEventListener('pointercancel', endPointer);
    }

    /* ---------------- Live Multi-Shot Camera Capture ---------------- */
    const dmc = {
        stream: null,
        shots: [], // { file, url }
        facingMode: 'environment',
        torchOn: false,
        audioCtx: null,
        flashSupported: false
    };

    function dmcPlayShutterBeep() {
        try {
            if (navigator.vibrate) navigator.vibrate(45);
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            if (!dmc.audioCtx) dmc.audioCtx = new AC();
            if (dmc.audioCtx.state === 'suspended') dmc.audioCtx.resume();
            const osc = dmc.audioCtx.createOscillator();
            const gain = dmc.audioCtx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(880, dmc.audioCtx.currentTime);
            gain.gain.setValueAtTime(0.09, dmc.audioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, dmc.audioCtx.currentTime + 0.08);
            osc.connect(gain);
            gain.connect(dmc.audioCtx.destination);
            osc.start();
            osc.stop(dmc.audioCtx.currentTime + 0.09);
        } catch { /* ignore */ }
    }

    function dmcStopStream() {
        dmc.torchOn = false;
        const flashBtn = document.getElementById('dmcFlashBtn');
        if (flashBtn) { flashBtn.classList.remove('active'); flashBtn.textContent = 'Flash'; }
        if (dmc.stream) {
            dmc.stream.getTracks().forEach((t) => {
                try { t.stop(); } catch { /* ignore */ }
            });
            dmc.stream = null;
        }
        const vid = document.getElementById('dmcVideo');
        if (vid) vid.srcObject = null;
    }

    function dmcClearShots() {
        dmc.shots.forEach((s) => {
            try { URL.revokeObjectURL(s.url); } catch { /* ignore */ }
        });
        dmc.shots = [];
        dmcRenderStrip();
    }

    function dmcRenderStrip() {
        const countPill = document.getElementById('dmcCountPill');
        const strip = document.getElementById('dmcThumbStrip');
        const empty = document.getElementById('dmcStripEmpty');
        const upBtn = document.getElementById('dmcUploadBtn');
        const clearBtn = document.getElementById('dmcClearBtn');
        const n = dmc.shots.length;

        if (countPill) {
            countPill.textContent = `${n} Captured`;
            countPill.classList.toggle('has-shots', n > 0);
        }
        if (upBtn) {
            upBtn.disabled = n === 0;
            upBtn.textContent = `Upload (${n})`;
        }
        if (clearBtn) {
            clearBtn.textContent = n > 0 ? 'Clear' : 'Cancel';
        }
        if (empty) empty.style.display = n === 0 ? 'block' : 'none';
        if (strip) {
            strip.innerHTML = dmc.shots
                .map((s, idx) => (
                    `<div class="dmc-thumb-item">` +
                    `<img src="${esc(s.url)}" alt="Shot ${idx + 1}">` +
                    `<span class="dmc-thumb-num">${idx + 1}</span>` +
                    `<button type="button" class="dmc-thumb-del" data-dmc-del="${idx}" aria-label="Remove shot ${idx + 1}">×</button>` +
                    `</div>`
                ))
                .join('');
            strip.scrollLeft = strip.scrollWidth;
        }
    }

    async function dmcStartCamera() {
        dmcStopStream();
        const vid = document.getElementById('dmcVideo');
        const fb = document.getElementById('dmcFallback');
        const fbMsg = document.getElementById('dmcFallbackMsg');
        const shutter = document.getElementById('dmcShutterBtn');
        const flashBtn = document.getElementById('dmcFlashBtn');
        const flipBtn = document.getElementById('dmcFlipBtn');

        if (fb) fb.classList.remove('active');
        if (shutter) shutter.disabled = true;

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            if (fbMsg) fbMsg.textContent = 'Live multi-shot camera not supported here. Use Phone Camera instead.';
            if (fb) fb.classList.add('active');
            return;
        }

        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: {
                    facingMode: { ideal: dmc.facingMode },
                    width: { ideal: 1920 },
                    height: { ideal: 1080 }
                },
                audio: false
            });
            dmc.stream = stream;
            if (vid) {
                vid.srcObject = stream;
                await vid.play().catch(() => { /* autoplay guard */ });
            }
            if (shutter) shutter.disabled = false;

            const track = stream.getVideoTracks()[0];
            const caps = track && track.getCapabilities ? track.getCapabilities() : {};
            dmc.flashSupported = Boolean(caps && caps.torch);
            if (flashBtn) flashBtn.style.display = dmc.flashSupported ? 'inline-flex' : 'none';

            if (flipBtn && navigator.mediaDevices.enumerateDevices) {
                const devs = await navigator.mediaDevices.enumerateDevices().catch(() => []);
                const cams = devs.filter((d) => d.kind === 'videoinput');
                flipBtn.style.display = cams.length > 1 ? 'inline-flex' : 'none';
            }
        } catch (err) {
            const msg = String(err?.message || err);
            if (fbMsg) {
                fbMsg.textContent = /Permission|NotAllowed/i.test(msg)
                    ? 'Camera permission denied — allow camera access or tap Open Phone Camera.'
                    : 'Camera unavailable right now — tap Open Phone Camera instead.';
            }
            if (fb) fb.classList.add('active');
            if (flashBtn) flashBtn.style.display = 'none';
        }
    }

    async function dmcOpenModal() {
        const modal = document.getElementById('docketMultiCamModal');
        if (!modal) return;
        dmcRenderStrip();
        modal.classList.add('active');
        await dmcStartCamera();
    }

    function dmcCloseModal(force) {
        if (!force && dmc.shots.length > 0) {
            if (!confirm(`Discard ${dmc.shots.length} captured photo${dmc.shots.length > 1 ? 's' : ''}?`)) return;
        }
        dmcStopStream();
        if (force !== 'keep') dmcClearShots();
        const modal = document.getElementById('docketMultiCamModal');
        if (modal) modal.classList.remove('active');
    }

    function dmcSnapPhoto() {
        const vid = document.getElementById('dmcVideo');
        if (!vid || !vid.videoWidth || !vid.videoHeight) return;

        // Subtle shutter flash + beep/vibrate
        const flashEl = document.getElementById('dmcFlashOverlay');
        if (flashEl) {
            flashEl.classList.add('blink');
            requestAnimationFrame(() => setTimeout(() => flashEl.classList.remove('blink'), 30));
        }
        dmcPlayShutterBeep();

        const canvas = document.createElement('canvas');
        canvas.width = vid.videoWidth;
        canvas.height = vid.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);

        canvas.toBlob((blob) => {
            if (!blob) return;
            const file = new File([blob], `docket_cam_${Date.now()}_${dmc.shots.length + 1}.jpg`, { type: 'image/jpeg' });
            const url = URL.createObjectURL(blob);
            dmc.shots.push({ file, url });
            dmcRenderStrip();
        }, 'image/jpeg', 0.90);
    }

    async function dmcToggleFlash() {
        if (!dmc.stream || !dmc.flashSupported) return;
        const track = dmc.stream.getVideoTracks()[0];
        if (!track) return;
        try {
            const next = !dmc.torchOn;
            await track.applyConstraints({ advanced: [{ torch: next }] });
            dmc.torchOn = next;
            const btn = document.getElementById('dmcFlashBtn');
            if (btn) {
                btn.classList.toggle('active', next);
                btn.textContent = next ? 'Flash On' : 'Flash';
            }
        } catch { /* ignore */ }
    }

    function bindMultiCamEvents() {
        document.getElementById('btnDocketMultiCam')?.addEventListener('click', dmcOpenModal);
        document.getElementById('dmcCloseBtn')?.addEventListener('click', () => dmcCloseModal(false));
        document.getElementById('dmcShutterBtn')?.addEventListener('click', dmcSnapPhoto);
        document.getElementById('dmcFlashBtn')?.addEventListener('click', dmcToggleFlash);
        document.getElementById('dmcFlipBtn')?.addEventListener('click', async () => {
            dmc.facingMode = dmc.facingMode === 'environment' ? 'user' : 'environment';
            await dmcStartCamera();
        });
        document.getElementById('dmcClearBtn')?.addEventListener('click', () => {
            if (dmc.shots.length > 0) {
                if (confirm(`Clear all ${dmc.shots.length} captured photos?`)) dmcClearShots();
            } else {
                dmcCloseModal(true);
            }
        });
        document.getElementById('dmcThumbStrip')?.addEventListener('click', (e) => {
            const delBtn = e.target.closest('[data-dmc-del]');
            if (!delBtn) return;
            const idx = parseInt(delBtn.dataset.dmcDel, 10);
            if (!Number.isFinite(idx) || !dmc.shots[idx]) return;
            try { URL.revokeObjectURL(dmc.shots[idx].url); } catch { /* ignore */ }
            dmc.shots.splice(idx, 1);
            dmcRenderStrip();
        });
        document.getElementById('dmcNativeFallbackBtn')?.addEventListener('click', () => {
            dmcCloseModal(true);
            const camInp = document.getElementById('docketCameraInput');
            if (camInp) { camInp.value = ''; camInp.click(); }
        });
        document.getElementById('dmcUploadBtn')?.addEventListener('click', () => {
            if (!dmc.shots.length) return;
            const files = dmc.shots.map((s) => s.file);
            dmcStopStream();
            dmcClearShots();
            document.getElementById('docketMultiCamModal')?.classList.remove('active');
            handleFilesSelected(files);
        });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && dmc.stream) dmcStopStream();
        });
    }

    /* ---------------- Event Wiring ---------------- */
    function bindUI() {
        const camInp = document.getElementById('docketCameraInput');
        const galInp = document.getElementById('docketGalleryInput');
        const btnCam = document.getElementById('btnDocketCamera');
        const btnGal = document.getElementById('btnDocketGallery');
        const btnManual = document.getElementById('btnDocketManual');
        const btnAiCfg = document.getElementById('btnDocketAiSetup');

        if (btnCam && camInp) btnCam.addEventListener('click', () => { camInp.value = ''; camInp.click(); });
        if (btnGal && galInp) btnGal.addEventListener('click', () => { galInp.value = ''; galInp.click(); });
        if (camInp) camInp.addEventListener('change', (e) => handleFilesSelected(e.target.files));
        if (galInp) galInp.addEventListener('change', (e) => handleFilesSelected(e.target.files));
        if (btnManual) btnManual.addEventListener('click', () => openManualModal({}, ''));
        if (btnAiCfg) btnAiCfg.addEventListener('click', openAiConfigModal);
        bindMultiCamEvents();

        const btnPending = document.getElementById('docketPendingCount');
        const pendingModal = document.getElementById('docketPendingModal');
        if (btnPending && pendingModal) {
            btnPending.addEventListener('click', () => {
                if (!pendingList.length) {
                    setStatus('<span>No pending dockets to review right now.</span>', 'info');
                    return;
                }
                renderPendingQueue(true);
                pendingModal.classList.add('active');
            });
            pendingModal.addEventListener('click', (e) => {
                if (e.target === pendingModal) pendingModal.classList.remove('active');
            });
        }

        // Close buttons on modals
        document.querySelectorAll('[data-close-docket-modal]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const m = document.getElementById(btn.dataset.closeDocketModal);
                if (m) m.classList.remove('active');
                if (btn.dataset.closeDocketModal === 'docketPhotoModal') resetLbZoom(false);
            });
        });
        bindLightboxGestures();

        // Save AI settings
        const saveCfgBtn = document.getElementById('btnSaveDocketAiCfg');
        if (saveCfgBtn) {
            saveCfgBtn.addEventListener('click', () => {
                const fnUrl = (document.getElementById('dktCfgFnUrl')?.value || '').trim();
                const gemKey = (document.getElementById('dktCfgGeminiKey')?.value || '').trim();
                const hasCustomFn = Boolean(fnUrl && fnUrl !== DEFAULT_FN_URL);
                if (hasCustomFn) localStorage.setItem(LS_FN_URL, fnUrl);
                else localStorage.removeItem(LS_FN_URL);
                if (gemKey) localStorage.setItem(LS_LOCAL_KEY, gemKey);
                else localStorage.removeItem(LS_LOCAL_KEY);
                updateAiStatusPill();
                document.getElementById('docketAiConfigModal')?.classList.remove('active');
                setStatus(
                    gemKey
                        ? '<span>AI settings saved locally — ready to scan dockets with Gemini Vision!</span>'
                        : hasCustomFn
                            ? '<span>Cloud Function URL saved — ready once deployed on Firebase Blaze.</span>'
                            : '<span>AI settings cleared.</span>',
                    gemKey || hasCustomFn ? 'ok' : 'info'
                );
            });
        }

        // Manual form submit → run exact same 4-way matcher
        const manualForm = document.getElementById('docketManualForm');
        if (manualForm) {
            manualForm.addEventListener('submit', (e) => {
                e.preventDefault();
                const data = {
                    courierName: document.getElementById('dktManualCourier')?.value || '',
                    docketNo: document.getElementById('dktManualDocketNo')?.value || '',
                    partyName: document.getElementById('dktManualParty')?.value || '',
                    pincode: document.getElementById('dktManualPin')?.value || '',
                    boxCount: document.getElementById('dktManualBoxes')?.value || '',
                    weightKg: document.getElementById('dktManualWeight')?.value || ''
                };
                if (!data.docketNo.trim()) {
                    alert('Please enter the Docket / Tracking Number.');
                    return;
                }
                document.getElementById('docketManualModal')?.classList.remove('active');
                processExtractedDocket(data, manualThumb);
                manualThumb = '';
            });
        }

        // Pending Queue delegation (Confirm Yes / Reject No / Re-check / Candidate change / Photo zoom)
        const pendingEl = document.getElementById('docketPendingList');
        if (pendingEl) {
            pendingEl.addEventListener('change', (e) => {
                const sel = e.target.closest('.docket-candidate-select');
                if (!sel) return;
                const card = sel.closest('.docket-pending-item');
                const pid = sel.dataset.pendingId;
                const item = pendingList.find((x) => x.id === pid);
                const b = bridge();
                if (!card || !item || !b) return;
                const disp = b.getOutboundSummaries().find((d) => d.id === sel.value);
                if (!disp) return;
                const edited = readEditedFields(card, item);
                const ev = evaluateMatch(edited, disp);
                const wtExtra = ev.wtDiffPct !== null ? `(${(ev.wtDiffPct * 100).toFixed(1)}%)` : '';
                const row = card.querySelector('.docket-check-row');
                if (row) {
                    row.innerHTML =
                        buildChip('Name', ev.nameOk) +
                        buildChip('Boxes', ev.boxOk) +
                        buildChip('Weight ±5%', ev.weightOk, wtExtra) +
                        buildChip('PIN', ev.pinOk);
                }
            });

            pendingEl.addEventListener('click', (e) => {
                const zoom = e.target.closest('[data-action="zoom-thumb"]');
                if (zoom) {
                    const cardEl = zoom.closest('.docket-pending-item');
                    const zPid = cardEl?.dataset?.pendingId;
                    const zItem = zPid ? pendingList.find((x) => x.id === zPid) : null;
                    openPhotoPreview(zItem || zoom.getAttribute('src'));
                    return;
                }
                const btn = e.target.closest('button[data-action]');
                if (!btn) return;
                const action = btn.dataset.action;
                const pid = btn.dataset.pendingId;
                const idx = pendingList.findIndex((x) => x.id === pid);
                if (idx === -1) return;
                const card = btn.closest('.docket-pending-item');
                const edited = card ? readEditedFields(card, pendingList[idx]) : pendingList[idx];

                if (action === 'toggle-show-all') {
                    pendingList[idx] = edited;
                    if (expandedShowAllIds.has(pid)) expandedShowAllIds.delete(pid);
                    else expandedShowAllIds.add(pid);
                    renderPendingQueue(true);
                    return;
                }

                if (action === 'recheck') {
                    const m = findMatchResult(edited);
                    const next = [...pendingList];
                    next[idx] = { ...edited, reason: m.reason };
                    savePendingList(next, true);
                    if (m.status === 'auto_matched') {
                        setStatus('<span>All 4 fields now match! Tap <strong>Yes — Match</strong> to attach tracking.</span>', 'ok');
                    }
                    return;
                }

                if (action === 'reject') {
                    if (!confirm(`Remove pending docket ${edited.docketNo || ''} without matching?`)) return;
                    hdPreviewCache.delete(pid);
                    const next = pendingList.filter((x) => x.id !== pid);
                    savePendingList(next, true);
                    setStatus(
                        next.length
                            ? `<span>Pending docket skipped. <strong>${next.length}</strong> more waiting in Pending.</span>`
                            : '<span>Pending docket skipped — all unmatched dockets reviewed!</span>',
                        'info'
                    );
                    return;
                }

                if (action === 'confirm') {
                    const sel = card?.querySelector('.docket-candidate-select');
                    const logId = sel ? sel.value : '';
                    const b = bridge();
                    if (!logId || !b) {
                        alert('Please select a dispatch record to match.');
                        return;
                    }
                    const disp = b.getOutboundSummaries().find((d) => d.id === logId);
                    if (!disp) {
                        alert('Selected dispatch record not found.');
                        return;
                    }
                    if (!edited.docketNo) {
                        alert('Docket / Tracking Number is empty. Please fill it before confirming.');
                        return;
                    }
                    const ok = b.attachDocket(logId, {
                        courierName: edited.courierName || 'Courier',
                        docketNo: edited.docketNo,
                        docketMatchedAt: Date.now(),
                        docketMatchMode: 'manual',
                        docketWeightKg: edited.weightKg,
                        docketBoxes: edited.boxCount,
                        docketInvoiceNo: edited.invoiceNo || '',
                        docketDriveUrl: edited.driveUrl || '',
                        docketDriveFileId: edited.driveFileId || ''
                    });
                    if (ok) {
                        hdPreviewCache.delete(pid);
                        const next = pendingList.filter((x) => x.id !== pid);
                        savePendingList(next, true);
                        const tail = next.length
                            ? ` · <strong>${next.length}</strong> more waiting in Pending.`
                            : ' · All unmatched dockets done!';
                        setStatus(
                            `<span><strong>Matched (Yes):</strong> ${esc(edited.courierName || 'Courier')} <code class="font-mono">${esc(edited.docketNo)}</code> → <strong>${esc(disp.shopName)}</strong> (${esc(disp.invoiceNo)})${tail}</span>`,
                            'ok'
                        );
                    }
                }
            });
        }
    }

    /* ---------------- Public Init ---------------- */
    window.__wmsDocketOnAuthReady = function () {
        attachFirebaseListener();
        renderPendingQueue();
        updateAiStatusPill();
    };

    window.__wmsDocketRefresh = function () {
        renderPendingQueue();
        updateAiStatusPill();
    };

    // Expose pure matcher helper for testing
    window.__wmsDocketTest = {
        evaluateMatch,
        findMatchResult,
        nameSimilarity
    };

    document.addEventListener('DOMContentLoaded', () => {
        pendingList = loadLocalPending();
        bindUI();
        updateAiStatusPill();
        renderPendingQueue();
        const b = bridge();
        if (b && b.isFirebaseReady()) attachFirebaseListener();
    });
})();
