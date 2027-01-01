/**
 * WMS Portal — Phone Camera Barcode & QR Scanner (camera-scanner.js)
 * Self-contained module: attaches a sleek camera scan button beside every
 * barcode/serial input without modifying core app.js logic.
 *
 * Uses html5-qrcode (loaded from jsDelivr) with native BarcodeDetector
 * acceleration when supported by the browser (Android Chrome / WebView).
 */
(function () {
    'use strict';

    const SCAN_TARGETS = [
        {
            inputId: 'unifiedSerialInput',
            label: 'Inbound Barcode Scan',
            onScan: (val, input) => {
                const seqToggle = document.getElementById('sequenceToggle');
                if (seqToggle && seqToggle.checked) {
                    const qty = document.getElementById('unifiedQtyInput');
                    if (qty) qty.focus();
                    return;
                }
                const form = document.getElementById('unifiedScanForm');
                if (form) {
                    if (typeof form.requestSubmit === 'function') form.requestSubmit();
                    else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                }
            }
        },
        {
            inputId: 'outboundUnifiedSerialInput',
            label: 'Outbound Barcode Scan',
            onScan: (val, input) => {
                const seqToggle = document.getElementById('outboundSequenceToggle');
                if (seqToggle && seqToggle.checked) {
                    const qty = document.getElementById('outboundUnifiedQtyInput');
                    if (qty) qty.focus();
                    return;
                }
                const form = document.getElementById('outboundUnifiedScanForm');
                if (form) {
                    if (typeof form.requestSubmit === 'function') form.requestSubmit();
                    else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                }
            }
        },
        {
            inputId: 'damageSerialInput',
            label: 'Damage Serial Scan',
            onScan: (val, input) => {
                // Keep manual confirmation before marking damaged (safer)
                input.focus();
            }
        },
        {
            inputId: 'inventorySearchInput',
            label: 'Search Inventory Serial',
            onScan: () => {
                const btn = document.getElementById('inventorySearchBtn');
                if (btn) btn.click();
            }
        },
        {
            inputId: 'warningModalConfirmInput',
            label: 'Confirm Serial Scan',
            onScan: (val, input) => {
                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
            }
        }
    ];

    const CAM_SVG = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:20px;height:20px;flex-shrink:0;">
            <path d="M3 7V5a2 2 0 0 1 2-2h2"/>
            <path d="M17 3h2a2 2 0 0 1 2 2v2"/>
            <path d="M21 17v2a2 2 0 0 1-2 2h-2"/>
            <path d="M7 21H5a2 2 0 0 1-2-2v-2"/>
            <line x1="7" y1="9" x2="7" y2="15"/>
            <line x1="10.5" y1="9" x2="10.5" y2="15"/>
            <line x1="13.5" y1="9" x2="13.5" y2="15"/>
            <line x1="17" y1="9" x2="17" y2="15"/>
        </svg>`;

    function injectStyles() {
        if (document.getElementById('wmsCamScannerStyles')) return;
        const style = document.createElement('style');
        style.id = 'wmsCamScannerStyles';
        style.textContent = `
            .wms-scan-input-wrap {
                display: flex;
                align-items: stretch;
                gap: 8px;
                width: 100%;
                min-width: 0;
            }
            .wms-scan-input-wrap > input {
                flex: 1 1 auto !important;
                min-width: 0 !important;
                margin: 0 !important;
            }
            .wms-cam-scan-btn {
                width: 44px;
                min-width: 44px;
                min-height: 44px;
                padding: 0;
                border-radius: var(--radius-md, 11px);
                border: 1.5px solid var(--brand, #4f46e5);
                background: var(--brand-soft, rgba(79, 70, 229, 0.1));
                color: var(--brand, #4f46e5);
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                flex-shrink: 0;
                transition: all 0.18s ease;
            }
            .wms-cam-scan-btn:hover {
                background: var(--brand, #4f46e5);
                color: #fff;
            }
            .wms-cam-scan-btn:active {
                transform: scale(0.95);
            }
            #wmsCamModal {
                display: none;
                position: fixed;
                inset: 0;
                z-index: 9999999;
                background: rgba(10, 15, 28, 0.82);
                backdrop-filter: blur(8px);
                -webkit-backdrop-filter: blur(8px);
                align-items: center;
                justify-content: center;
                padding: 14px;
                box-sizing: border-box;
            }
            #wmsCamModal.active {
                display: flex;
            }
            .wms-cam-card {
                width: 100%;
                max-width: 440px;
                background: var(--bg-card, #ffffff);
                color: var(--text-primary, #0f172a);
                border: 1px solid var(--border-color, #e2e8f0);
                border-radius: 22px;
                overflow: hidden;
                box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
                display: flex;
                flex-direction: column;
            }
            .wms-cam-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 14px 16px;
                border-bottom: 1px solid var(--border-color, #e2e8f0);
            }
            .wms-cam-title {
                font-size: 0.96rem;
                font-weight: 800;
                margin: 0;
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .wms-cam-close {
                width: 34px;
                height: 34px;
                border-radius: 10px;
                border: 1px solid var(--border-color, #e2e8f0);
                background: var(--bg-soft, #f1f5f9);
                color: var(--text-secondary, #475569);
                font-size: 1.3rem;
                line-height: 1;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
            }
            .wms-cam-viewport {
                position: relative;
                background: #000;
                width: 100%;
                min-height: 290px;
                overflow: hidden;
            }
            #wmsCamReader {
                width: 100% !important;
                border: none !important;
            }
            #wmsCamReader video {
                width: 100% !important;
                max-height: 55dvh !important;
                object-fit: cover !important;
                display: block;
            }
            #wmsCamReader__dashboard,
            #wmsCamReader__scan_region img {
                display: none !important;
            }
            .wms-cam-laser {
                position: absolute;
                left: 12%;
                right: 12%;
                top: 50%;
                height: 2px;
                background: linear-gradient(90deg, transparent, #22c55e, #4ade80, #22c55e, transparent);
                box-shadow: 0 0 10px rgba(34, 197, 94, 0.9);
                pointer-events: none;
                animation: wmsLaserSweep 1.8s ease-in-out infinite;
            }
            @keyframes wmsLaserSweep {
                0%, 100% { transform: translateY(-48px); opacity: 0.7; }
                50% { transform: translateY(48px); opacity: 1; }
            }
            .wms-cam-status {
                padding: 10px 16px;
                font-size: 0.8rem;
                font-weight: 600;
                color: var(--text-muted, #64748b);
                text-align: center;
                min-height: 36px;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            .wms-cam-status.error {
                color: var(--accent-rose, #e11d48);
            }
            .wms-cam-status.ok {
                color: var(--accent-emerald, #059669);
            }
            .wms-cam-actions {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 8px;
                padding: 0 16px 16px;
            }
            .wms-cam-action-btn {
                min-height: 40px;
                padding: 8px 12px;
                border-radius: 11px;
                border: 1px solid var(--border-color, #e2e8f0);
                background: var(--bg-soft, #f1f5f9);
                color: var(--text-primary, #0f172a);
                font-size: 0.8rem;
                font-weight: 700;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
            }
            .wms-cam-action-btn.active {
                background: var(--accent-amber-glow, rgba(217, 119, 6, 0.16));
                border-color: var(--accent-amber, #d97706);
                color: var(--accent-amber, #d97706);
            }
            .wms-cam-action-btn:disabled {
                opacity: 0.45;
                cursor: not-allowed;
            }
            @media (max-width: 640px) {
                #wmsCamModal { align-items: flex-end; padding: 8px; }
                .wms-cam-card { border-radius: 22px; }
            }
        `;
        document.head.appendChild(style);
    }

    function playScanFeedback() {
        try { if (navigator.vibrate) navigator.vibrate(55); } catch (e) {}
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            const ctx = new Ctx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = 1120;
            gain.gain.value = 0.08;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.08);
            setTimeout(() => ctx.close().catch(() => {}), 150);
        } catch (e) {}
    }

    let modal = null;
    let statusEl = null;
    let titleEl = null;
    let torchBtn = null;
    let switchBtn = null;
    let scanner = null;
    let activeTarget = null;
    let cameras = [];
    let currentCamIdx = 0;
    let torchOn = false;
    let handledScan = false;

    function buildModal() {
        if (modal) return;
        modal = document.createElement('div');
        modal.id = 'wmsCamModal';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.innerHTML = `
            <div class="wms-cam-card">
                <div class="wms-cam-header">
                    <h3 class="wms-cam-title">${CAM_SVG}<span id="wmsCamTitle">Camera Barcode Scanner</span></h3>
                    <button type="button" class="wms-cam-close" id="wmsCamCloseBtn" aria-label="Close scanner">&times;</button>
                </div>
                <div class="wms-cam-viewport">
                    <div id="wmsCamReader"></div>
                    <div class="wms-cam-laser" id="wmsCamLaser"></div>
                </div>
                <div class="wms-cam-status" id="wmsCamStatus">Starting camera...</div>
                <div class="wms-cam-actions">
                    <button type="button" class="wms-cam-action-btn" id="wmsCamTorchBtn" disabled>🔦 Flash</button>
                    <button type="button" class="wms-cam-action-btn" id="wmsCamSwitchBtn" disabled>🔄 Switch Camera</button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        statusEl = modal.querySelector('#wmsCamStatus');
        titleEl = modal.querySelector('#wmsCamTitle');
        torchBtn = modal.querySelector('#wmsCamTorchBtn');
        switchBtn = modal.querySelector('#wmsCamSwitchBtn');

        modal.querySelector('#wmsCamCloseBtn').addEventListener('click', closeScanner);
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeScanner();
        });
        torchBtn.addEventListener('click', toggleTorch);
        switchBtn.addEventListener('click', switchCamera);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && modal.classList.contains('active')) closeScanner();
        });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && modal.classList.contains('active')) closeScanner();
        });
    }

    function setStatus(msg, cls) {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.className = 'wms-cam-status' + (cls ? ' ' + cls : '');
    }

    async function stopStream() {
        torchOn = false;
        if (torchBtn) {
            torchBtn.classList.remove('active');
            torchBtn.disabled = true;
        }
        if (scanner) {
            try {
                if (scanner.isScanning) await scanner.stop();
            } catch (e) {}
            try { scanner.clear(); } catch (e) {}
            scanner = null;
        }
    }

    async function closeScanner() {
        await stopStream();
        if (modal) modal.classList.remove('active');
        activeTarget = null;
        handledScan = false;
    }

    async function toggleTorch() {
        if (!scanner || !scanner.isScanning) return;
        try {
            const next = !torchOn;
            await scanner.applyVideoConstraints({ advanced: [{ torch: next }] });
            torchOn = next;
            torchBtn.classList.toggle('active', torchOn);
            torchBtn.textContent = torchOn ? '🔦 Flash On' : '🔦 Flash';
        } catch (e) {
            torchBtn.disabled = true;
            setStatus('Flash is not supported on this camera.', 'error');
        }
    }

    async function switchCamera() {
        if (cameras.length < 2 || !activeTarget) return;
        currentCamIdx = (currentCamIdx + 1) % cameras.length;
        await startWithCamera(cameras[currentCamIdx].id);
    }

    async function startWithCamera(cameraConfig) {
        await stopStream();
        setStatus('Point camera at barcode or QR code...');
        const laser = document.getElementById('wmsCamLaser');
        if (laser) laser.style.display = 'block';

        try {
            const formats = (window.Html5QrcodeSupportedFormats)
                ? [
                    Html5QrcodeSupportedFormats.CODE_128,
                    Html5QrcodeSupportedFormats.CODE_39,
                    Html5QrcodeSupportedFormats.CODE_93,
                    Html5QrcodeSupportedFormats.EAN_13,
                    Html5QrcodeSupportedFormats.EAN_8,
                    Html5QrcodeSupportedFormats.UPC_A,
                    Html5QrcodeSupportedFormats.UPC_E,
                    Html5QrcodeSupportedFormats.ITF,
                    Html5QrcodeSupportedFormats.CODABAR,
                    Html5QrcodeSupportedFormats.QR_CODE,
                    Html5QrcodeSupportedFormats.DATA_MATRIX
                ]
                : undefined;

            scanner = new window.Html5Qrcode('wmsCamReader', {
                formatsToSupport: formats,
                experimentalFeatures: { useBarCodeDetectorIfSupported: true },
                verbose: false
            });

            await scanner.start(
                cameraConfig,
                {
                    fps: 12,
                    qrbox: (w, h) => ({
                        width: Math.max(180, Math.floor(w * 0.82)),
                        height: Math.max(110, Math.floor(Math.min(h * 0.45, 220)))
                    }),
                    aspectRatio: 1.333
                },
                (decodedText) => {
                    if (handledScan) return;
                    const value = String(decodedText || '').trim();
                    if (!value) return;
                    handledScan = true;
                    playScanFeedback();
                    setStatus(`Scanned: ${value}`, 'ok');

                    const target = activeTarget;
                    setTimeout(async () => {
                        await closeScanner();
                        if (!target) return;
                        const input = document.getElementById(target.inputId);
                        if (!input) return;
                        input.value = value;
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        input.dispatchEvent(new Event('change', { bubbles: true }));
                        if (typeof target.onScan === 'function') {
                            target.onScan(value, input);
                        }
                    }, 180);
                },
                () => { /* ignore frame decode misses */ }
            );

            // Enable torch button if supported
            try {
                const caps = scanner.getRunningTrackCameraCapabilities && scanner.getRunningTrackCameraCapabilities();
                if (caps && caps.torchFeature && caps.torchFeature().isSupported()) {
                    torchBtn.disabled = false;
                } else {
                    torchBtn.disabled = false; // still attempt constraint on Android Chrome
                }
            } catch (e) {
                torchBtn.disabled = false;
            }
        } catch (err) {
            if (laser) laser.style.display = 'none';
            const msg = String((err && err.message) || err || '');
            if (/notallowed|permission|denied/i.test(msg)) {
                setStatus('Camera permission denied. Allow camera access in browser/app settings.', 'error');
            } else if (/notfound|no camera/i.test(msg)) {
                setStatus('No camera found on this device.', 'error');
            } else {
                setStatus('Could not start camera: ' + msg.slice(0, 90), 'error');
            }
        }
    }

    async function openScanner(target) {
        buildModal();
        activeTarget = target;
        handledScan = false;
        titleEl.textContent = target.label || 'Camera Barcode Scanner';
        modal.classList.add('active');
        setStatus('Starting camera...');

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setStatus('Camera requires HTTPS and a supported mobile browser.', 'error');
            return;
        }
        if (typeof window.Html5Qrcode === 'undefined') {
            setStatus('Scanner library is still loading. Check internet & retry.', 'error');
            return;
        }

        try {
            cameras = await window.Html5Qrcode.getCameras();
            if (cameras && cameras.length > 0) {
                const backIdx = cameras.findIndex(c => /back|rear|environment/i.test(c.label || ''));
                currentCamIdx = backIdx >= 0 ? backIdx : cameras.length - 1;
                switchBtn.disabled = cameras.length < 2;
                await startWithCamera(cameras[currentCamIdx].id);
                return;
            }
        } catch (e) {
            // Fallback to facingMode environment
        }
        switchBtn.disabled = true;
        await startWithCamera({ facingMode: 'environment' });
    }

    function attachCameraButtons() {
        injectStyles();
        SCAN_TARGETS.forEach(target => {
            const input = document.getElementById(target.inputId);
            if (!input) return;
            if (input.dataset.wmsCamAttached === '1') return;
            input.dataset.wmsCamAttached = '1';

            const parent = input.parentElement;
            if (!parent) return;

            const wrap = document.createElement('div');
            wrap.className = 'wms-scan-input-wrap';
            parent.insertBefore(wrap, input);
            wrap.appendChild(input);

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wms-cam-scan-btn';
            btn.title = 'Scan barcode with phone camera';
            btn.setAttribute('aria-label', 'Scan barcode with phone camera');
            btn.innerHTML = CAM_SVG;
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openScanner(target);
            });
            wrap.appendChild(btn);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', attachCameraButtons);
    } else {
        attachCameraButtons();
    }
})();
