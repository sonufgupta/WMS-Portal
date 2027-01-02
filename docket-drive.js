/**
 * Geonix WMS — Shared Google Drive Docket Photo Uploader (docket-drive.js)
 * Uploads compressed docket photos to the user's OWN Google Drive folder via
 * their free Google Apps Script Web App URL (zero Firebase Storage / Blaze!).
 * Only the tiny Drive URL string is saved in Firebase RTDB.
 */
(function () {
    'use strict';

    const LS_DRIVE_CFG = 'wms_docket_drive_config_cache';
    let driveConfig = { webAppUrl: '', secret: '' };
    let listenerAttached = false;

    function bridge() {
        return window.__wmsDocketBridge || null;
    }

    function loadCache() {
        try {
            const parsed = JSON.parse(localStorage.getItem(LS_DRIVE_CFG) || '{}');
            if (parsed && typeof parsed === 'object') {
                driveConfig = {
                    webAppUrl: String(parsed.webAppUrl || '').trim(),
                    secret: String(parsed.secret || '').trim()
                };
            }
        } catch { /* ignore */ }
    }

    function saveConfig(cfg) {
        driveConfig = {
            webAppUrl: String(cfg?.webAppUrl || '').trim(),
            secret: String(cfg?.secret || '').trim()
        };
        try {
            localStorage.setItem(LS_DRIVE_CFG, JSON.stringify(driveConfig));
        } catch { /* ignore */ }
        const b = bridge();
        if (b && b.isFirebaseReady() && b.getDb()) {
            return b.getDb().ref('wms_data/docket_drive_config').set({
                webAppUrl: driveConfig.webAppUrl,
                secret: driveConfig.secret,
                updatedAt: Date.now()
            });
        }
        return Promise.resolve();
    }

    function attachFirebaseListener() {
        if (listenerAttached) return;
        const b = bridge();
        if (!b || !b.isFirebaseReady() || !b.getDb()) return;
        listenerAttached = true;
        b.getDb().ref('wms_data/docket_drive_config').on('value', (snap) => {
            const val = snap.val();
            if (val && typeof val === 'object') {
                driveConfig = {
                    webAppUrl: String(val.webAppUrl || '').trim(),
                    secret: String(val.secret || '').trim()
                };
                try {
                    localStorage.setItem(LS_DRIVE_CFG, JSON.stringify(driveConfig));
                } catch { /* ignore */ }
                updateDriveStatusPill();
            }
        });
    }

    function isConfigured() {
        return /^https:\/\/script\.google\.com\/macros\/s\//i.test(driveConfig.webAppUrl);
    }

    function updateDriveStatusPill() {
        const pill = document.getElementById('docketDriveStatusPill');
        if (!pill) return;
        if (isConfigured()) {
            pill.textContent = 'Drive Connected';
            pill.classList.add('connected');
            pill.title = 'Google Drive photo backup connected (password protected)';
        } else {
            pill.textContent = 'Drive Setup';
            pill.classList.remove('connected');
            pill.title = 'Connect Google Drive for free docket photo backup (password protected)';
        }
    }

    function compressPhotoFile(file, maxDim, quality) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(new Error('Could not read photo file.'));
            reader.onload = () => {
                const img = new Image();
                img.onerror = () => reject(new Error('Unsupported or corrupted image.'));
                img.onload = () => {
                    const scale = Math.min(1, (maxDim || 1600) / Math.max(img.width, img.height));
                    const w = Math.max(1, Math.round(img.width * scale));
                    const h = Math.max(1, Math.round(img.height * scale));
                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, w, h);
                    const dataUrl = canvas.toDataURL('image/jpeg', quality || 0.84);
                    resolve({ dataUrl, base64: dataUrl.split(',')[1], mimeType: 'image/jpeg' });
                };
                img.src = reader.result;
            };
            reader.readAsDataURL(file);
        });
    }

    function uploadDocketPhoto({ base64, mimeType, shopName, invoiceNo, docketNo, onProgress }) {
        if (!isConfigured()) {
            return Promise.resolve({ ok: false, skipped: true, error: 'Google Drive Web App URL not configured.' });
        }
        const cleanB64 = String(base64 || '').replace(/^data:[^;]+;base64,/, '').trim();
        if (!cleanB64) {
            return Promise.resolve({ ok: false, error: 'Missing image data.' });
        }

        const report = (pct) => {
            if (typeof onProgress === 'function') {
                try { onProgress(Math.max(0, Math.min(100, Math.round(pct)))); } catch { /* ignore */ }
            }
        };

        const body = JSON.stringify({
            secret: driveConfig.secret || '',
            imageBase64: cleanB64,
            mimeType: mimeType || 'image/jpeg',
            shopName: shopName || '',
            invoiceNo: invoiceNo || '',
            docketNo: docketNo || ''
        });

        return new Promise((resolve) => {
            let currentPct = 8;
            let processingTimer = null;
            let settled = false;

            const finish = (result) => {
                if (settled) return;
                settled = true;
                if (processingTimer) { clearInterval(processingTimer); processingTimer = null; }
                resolve(result);
            };

            const bumpProcessing = () => {
                if (processingTimer) return;
                processingTimer = setInterval(() => {
                    if (currentPct < 70) currentPct += 6;
                    else if (currentPct < 88) currentPct += 4;
                    else if (currentPct < 94) currentPct += 1;
                    report(currentPct);
                }, 420);
            };

            report(currentPct);
            const xhr = new XMLHttpRequest();
            xhr.open('POST', driveConfig.webAppUrl, true);
            // Send as text/plain to avoid CORS preflight rejection by Google Apps Script
            xhr.setRequestHeader('Content-Type', 'text/plain;charset=utf-8');
            xhr.timeout = 45000;

            xhr.upload.onprogress = (evt) => {
                if (evt && evt.lengthComputable && evt.total > 0) {
                    const mapped = 10 + (evt.loaded / evt.total) * 58; // 10% -> 68%
                    if (mapped > currentPct) {
                        currentPct = mapped;
                        report(currentPct);
                    }
                    if (evt.loaded >= evt.total) bumpProcessing();
                } else {
                    bumpProcessing();
                }
            };
            xhr.upload.onload = () => {
                if (currentPct < 68) {
                    currentPct = 68;
                    report(currentPct);
                }
                bumpProcessing();
            };

            xhr.onload = () => {
                if (processingTimer) { clearInterval(processingTimer); processingTimer = null; }
                let data = null;
                try {
                    data = JSON.parse(xhr.responseText || '');
                } catch {
                    finish({ ok: false, error: 'Unexpected response from Apps Script. Check "Anyone" access.' });
                    return;
                }
                if (!data || !data.ok || !data.fileUrl) {
                    finish({ ok: false, error: (data && data.error) || 'Drive upload failed.' });
                    return;
                }
                report(100);
                finish({
                    ok: true,
                    fileId: data.fileId || '',
                    fileUrl: data.fileUrl,
                    fileName: data.fileName || '',
                    folderUrl: data.folderUrl || ''
                });
            };
            xhr.onerror = () => finish({ ok: false, error: 'Network error while uploading to Google Drive.' });
            xhr.ontimeout = () => finish({ ok: false, error: 'Google Drive upload timed out. Tap Retry.' });

            try {
                xhr.send(body);
                // Fallback timer in case browser suppresses upload.onprogress on small payloads
                setTimeout(() => { if (!settled && currentPct < 45) bumpProcessing(); }, 300);
            } catch (err) {
                finish({ ok: false, error: String(err?.message || err) });
            }
        });
    }

    async function openDriveSetupModal() {
        const b = bridge();
        if (!b || typeof b.verifyPasscode !== 'function') {
            alert('Security check unavailable. Please wait a second and try again.');
            return;
        }
        const authResult = await b.verifyPasscode('staff', 'Enter passcode to access Drive Setup:');
        if (authResult !== true) {
            if (authResult === false) alert('Incorrect passcode! Access denied.');
            return;
        }
        const modal = document.getElementById('docketDriveConfigModal');
        if (!modal) return;
        const urlInp = document.getElementById('dktDriveWebAppUrl');
        const secInp = document.getElementById('dktDriveSecret');
        if (urlInp) urlInp.value = driveConfig.webAppUrl || '';
        if (secInp) secInp.value = driveConfig.secret || '';
        const msg = document.getElementById('dktDriveTestMsg');
        if (msg) { msg.textContent = ''; msg.className = 'input-helper-text'; }
        modal.classList.add('active');
    }

    function bindModal() {
        document.getElementById('docketDriveStatusPill')?.addEventListener('click', openDriveSetupModal);
        document.getElementById('cdwOpenDriveSetupLink')?.addEventListener('click', openDriveSetupModal);

        const driveModal = document.getElementById('docketDriveConfigModal');
        document.querySelectorAll('[data-close-docket-modal="docketDriveConfigModal"]').forEach((btn) => {
            btn.addEventListener('click', () => driveModal?.classList.remove('active'));
        });
        driveModal?.addEventListener('click', (e) => {
            if (e.target === driveModal) driveModal.classList.remove('active');
        });

        document.getElementById('btnSaveDocketDriveCfg')?.addEventListener('click', async () => {
            const url = (document.getElementById('dktDriveWebAppUrl')?.value || '').trim();
            const secret = (document.getElementById('dktDriveSecret')?.value || '').trim();
            const msg = document.getElementById('dktDriveTestMsg');
            if (url && !/^https:\/\/script\.google\.com\/macros\/s\//i.test(url)) {
                if (msg) {
                    msg.textContent = 'URL should start with https://script.google.com/macros/s/';
                    msg.style.color = 'var(--accent-rose)';
                }
                return;
            }
            try {
                await saveConfig({ webAppUrl: url, secret });
                updateDriveStatusPill();
                document.getElementById('docketDriveConfigModal')?.classList.remove('active');
            } catch (err) {
                if (msg) {
                    msg.textContent = 'Could not save to Firebase: ' + String(err?.message || err);
                    msg.style.color = 'var(--accent-rose)';
                }
            }
        });
    }

    window.__wmsDriveUpload = {
        isConfigured,
        getConfig: () => ({ ...driveConfig }),
        compressPhotoFile,
        uploadDocketPhoto,
        openSetupModal: openDriveSetupModal,
        onAuthReady: () => {
            attachFirebaseListener();
            updateDriveStatusPill();
        }
    };

    document.addEventListener('DOMContentLoaded', () => {
        loadCache();
        bindModal();
        updateDriveStatusPill();
        const b = bridge();
        if (b && b.isFirebaseReady()) attachFirebaseListener();
    });
})();
