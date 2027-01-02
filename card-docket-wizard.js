/**
 * Geonix WMS — 4-Step Card Docket Barcode Wizard (card-docket-wizard.js)
 * Zero AI, zero rate limits, instant & reliable on Vivo V70 / Android / Desktop.
 *
 * Flow triggered by the camera button on any Outbound History dispatch card:
 *   Step 1: Live Camera Barcode Scan (or manual fallback) -> captures Docket #
 *   Step 2: Select Courier Logo (XPRESSBEES / DELHIVERY / BLUE DART)
 *   Step 3: Enter Box Count (shows Order Boxes hint + 1-tap "Use" chip)
 *   Step 4: Enter Weight (kg) (shows Order Weight ±5% check + 1-tap "Use" chip) -> Save & Close
 */
(function () {
    'use strict';

    const COURIERS = [
        {
            id: 'XPRESSBEES',
            label: 'XPRESSBEES',
            sub: 'Surface / Air POD',
            accent: '#ea580c',
            logoSvg: `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true"><rect width="36" height="36" rx="9" fill="#1c1917"/><path d="M9 11l6 7-6 7h4.5l6-7-6-7H9z" fill="#f97316"/><path d="M17.5 11l6 7-6 7H22l6-7-6-7h-4.5z" fill="#fb923c"/></svg>`
        },
        {
            id: 'DELHIVERY',
            label: 'DELHIVERY',
            sub: 'Spoton / Surface',
            accent: '#dc2626',
            logoSvg: `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true"><rect width="36" height="36" rx="9" fill="#111111"/><path d="M10 10h8.5c5 0 8 3 8 8s-3 8-8 8H10V10zm4.2 3.8v8.4h4.1c2.5 0 4-1.6 4-4.2s-1.5-4.2-4-4.2h-4.1z" fill="#ef4444"/></svg>`
        },
        {
            id: 'BLUE DART',
            label: 'BLUE DART',
            sub: 'Air / Dart Apex',
            accent: '#1d4ed8',
            logoSvg: `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true"><rect width="36" height="36" rx="9" fill="#1e3a8a"/><path d="M7 22l12-10 4 4-9 6h15l-4 4H7v-4z" fill="#60a5fa"/><path d="M19 12l10-3-6 7-4-4z" fill="#34d399"/></svg>`
        }
    ];

    let activeDispatch = null;
    let wizardState = {
        step: 1,
        docketNo: '',
        courierName: '',
        boxCount: '',
        weightKg: '',
        boxesConfirmedVal: null,
        weightConfirmedVal: null
    };

    let scanner = null;
    let cameras = [];
    let currentCamIdx = 0;
    let torchOn = false;
    let scanLocked = false;
    let audioCtx = null;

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

    function playBeep() {
        try {
            if (navigator.vibrate) navigator.vibrate(70);
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            if (!audioCtx) audioCtx = new AC();
            if (audioCtx.state === 'suspended') audioCtx.resume();
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(1040, audioCtx.currentTime);
            gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.14);
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.start();
            osc.stop(audioCtx.currentTime + 0.15);
        } catch { /* ignore audio errors */ }
    }

    let nativeStream = null;
    let nativeDetector = null;
    let nativeScanTimer = null;
    let torchTimers = [];
    let userDisabledTorch = false;
    let preferredRearId = '';

    function clearTorchTimers() {
        torchTimers.forEach((id) => clearTimeout(id));
        torchTimers = [];
    }

    function getActiveVideoTrack() {
        if (nativeStream) {
            const t = nativeStream.getVideoTracks()[0];
            if (t && t.readyState === 'live') return t;
        }
        const vid = document.querySelector('#cdwBarcodeReader video');
        const src = vid && vid.srcObject;
        if (src && typeof src.getVideoTracks === 'function') {
            const t = src.getVideoTracks()[0];
            if (t && t.readyState === 'live') return t;
        }
        return null;
    }

    function updateTorchBtnUI(on) {
        torchOn = Boolean(on);
        const torchBtn = document.getElementById('cdwTorchBtn');
        if (torchBtn) {
            torchBtn.classList.toggle('active', torchOn);
            torchBtn.textContent = torchOn ? 'Flash On' : 'Flash';
        }
    }

    async function stopCamera() {
        clearTorchTimers();
        userDisabledTorch = false;
        if (nativeScanTimer) {
            clearInterval(nativeScanTimer);
            nativeScanTimer = null;
        }
        // Explicitly turn torch off before stopping tracks (prevents stuck LED on some Android phones)
        const activeTrack = getActiveVideoTrack();
        if (activeTrack && torchOn) {
            try { await activeTrack.applyConstraints({ advanced: [{ torch: false }] }); } catch { /* ignore */ }
        }
        updateTorchBtnUI(false);

        if (nativeStream) {
            nativeStream.getTracks().forEach((t) => {
                try { t.stop(); } catch { /* ignore */ }
            });
            nativeStream = null;
        }
        if (scanner) {
            try {
                if (scanner.isScanning) await scanner.stop();
            } catch { /* ignore */ }
            try {
                scanner.clear();
            } catch { /* ignore */ }
            scanner = null;
        }
        const reader = document.getElementById('cdwBarcodeReader');
        if (reader) reader.innerHTML = '';
    }

    function setCamStatus(msg, tone) {
        const el = document.getElementById('cdwCamStatus');
        if (!el) return;
        el.textContent = msg;
        el.className = `cdw-cam-status ${tone || ''}`;
    }

    async function setTorch(enabled, silent) {
        const target = Boolean(enabled);
        const track = getActiveVideoTrack();

        if (track && typeof track.applyConstraints === 'function') {
            try {
                await track.applyConstraints({ advanced: [{ torch: target }] });
                const settings = track.getSettings ? track.getSettings() : {};
                // Treat explicit settings.torch===false as not yet engaged so retries continue
                if (target && settings && settings.torch === false) {
                    return false;
                }
                updateTorchBtnUI(target);
                return true;
            } catch { /* fallback below */ }
        }

        if (scanner && scanner.isScanning && typeof scanner.applyVideoConstraints === 'function') {
            try {
                await scanner.applyVideoConstraints({ advanced: [{ torch: target }] });
                updateTorchBtnUI(target);
                return true;
            } catch { /* handled below */ }
        }

        if (!silent) {
            setCamStatus('Flash is not supported on this camera.', 'bad');
        }
        return false;
    }

    function scheduleAutoTorch() {
        clearTorchTimers();
        userDisabledTorch = false;

        const attempt = async () => {
            if (wizardState.step !== 1 || userDisabledTorch || torchOn) return;
            await setTorch(true, true);
        };

        // Immediate try + staggered retries for Vivo / MediaTek / Snapdragon camera HAL warm-up
        attempt();
        [180, 480, 900, 1400].forEach((ms) => {
            torchTimers.push(setTimeout(attempt, ms));
        });
    }

    async function handleDecodedBarcode(rawText) {
        if (scanLocked) return;
        const code = String(rawText || '').replace(/\s+/g, '').trim();
        if (!code) return;
        scanLocked = true;
        playBeep();
        wizardState.docketNo = code;
        const manualInp = document.getElementById('cdwManualDocket');
        if (manualInp) manualInp.value = code;
        setCamStatus(`Scanned: ${code}`, 'ok');
        await stopCamera();
        setTimeout(() => goToStep(2), 140);
    }

    async function populateSwitchCamInBackground(usedTrack) {
        try {
            if (usedTrack && !preferredRearId) {
                const s = usedTrack.getSettings ? usedTrack.getSettings() : {};
                if (s && s.deviceId) preferredRearId = s.deviceId;
            }
            if (!cameras.length && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
                const devs = await navigator.mediaDevices.enumerateDevices();
                cameras = devs.filter((d) => d.kind === 'videoinput').map((d) => ({ id: d.deviceId, label: d.label || '' }));
                const backIdx = cameras.findIndex((c) => /back|rear|environment/i.test(c.label || ''));
                currentCamIdx = backIdx >= 0 ? backIdx : Math.max(0, cameras.length - 1);
            }
            const switchBtn = document.getElementById('cdwSwitchCamBtn');
            if (switchBtn) switchBtn.style.display = cameras.length > 1 ? 'inline-flex' : 'none';
        } catch { /* ignore */ }
    }

    async function getNativeDetector() {
        if (!('BarcodeDetector' in window)) return null;
        if (nativeDetector) return nativeDetector;
        const wanted = [
            'code_128', 'code_39', 'code_93', 'ean_13', 'ean_8',
            'upc_a', 'upc_e', 'itf', 'codabar', 'qr_code', 'data_matrix'
        ];
        try {
            let formats = wanted;
            if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
                const sup = await window.BarcodeDetector.getSupportedFormats();
                formats = wanted.filter((f) => sup.includes(f));
            }
            if (!formats.length) return null;
            nativeDetector = new window.BarcodeDetector({ formats });
            return nativeDetector;
        } catch {
            return null;
        }
    }

    async function startNativeFastScanner(cameraConfig) {
        const reader = document.getElementById('cdwBarcodeReader');
        if (!reader || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;

        const detector = await getNativeDetector();
        if (!detector) return false;

        const videoBase = typeof cameraConfig === 'string'
            ? { deviceId: { exact: cameraConfig } }
            : (preferredRearId ? { deviceId: { ideal: preferredRearId } } : { facingMode: { ideal: 'environment' } });

        const videoConstraints = {
            ...videoBase,
            width: { ideal: 1280 },
            height: { ideal: 720 }
        };

        let stream = null;
        try {
            // Try fast-path with continuous autofocus hint + torch hint directly at open time
            stream = await navigator.mediaDevices.getUserMedia({
                video: {
                    ...videoConstraints,
                    advanced: [{ torch: true }, { focusMode: 'continuous' }]
                },
                audio: false
            });
        } catch {
            // Retry cleanly without advanced hints if driver rejects them during getUserMedia
            stream = await navigator.mediaDevices.getUserMedia({
                video: videoConstraints,
                audio: false
            });
        }

        if (wizardState.step !== 1) {
            stream.getTracks().forEach((t) => t.stop());
            return true;
        }

        nativeStream = stream;
        reader.innerHTML =
            `<video id="cdwLiveVideo" autoplay playsinline muted></video>` +
            `<div class="cdw-scan-guide" aria-hidden="true"><span></span></div>`;
        const video = document.getElementById('cdwLiveVideo');
        if (video) {
            video.srcObject = stream;
            video.addEventListener('playing', () => {
                if (!userDisabledTorch && !torchOn && wizardState.step === 1) {
                    setTorch(true, true);
                }
            }, { once: true });
            await video.play().catch(() => { /* autoplay guard */ });
        }

        const track = stream.getVideoTracks()[0];
        if (track) {
            // Check if fast-path already engaged torch, else run staggered retries
            const st = track.getSettings ? track.getSettings() : {};
            if (st && st.torch === true) {
                updateTorchBtnUI(true);
            } else {
                scheduleAutoTorch();
            }
            // Hint continuous autofocus for sharp instant barcode lock
            try {
                const caps = track.getCapabilities ? track.getCapabilities() : {};
                if (caps && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
                    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
                }
            } catch { /* ignore */ }
            populateSwitchCamInBackground(track);
        }

        setCamStatus('Point camera at the printed docket barcode...');

        let detecting = false;
        nativeScanTimer = setInterval(async () => {
            if (scanLocked || detecting || !video || video.readyState < 2) return;
            detecting = true;
            try {
                const hits = await detector.detect(video);
                if (hits && hits.length && hits[0].rawValue) {
                    await handleDecodedBarcode(hits[0].rawValue);
                }
            } catch { /* frame error */ }
            finally { detecting = false; }
        }, 90);

        return true;
    }

    async function startHtml5QrcodeFallback(cameraConfig) {
        if (!window.Html5Qrcode) {
            setCamStatus('Barcode scanner unavailable — type Docket # below.', 'bad');
            return;
        }
        const formats = window.Html5QrcodeSupportedFormats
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

        scanner = new window.Html5Qrcode('cdwBarcodeReader', {
            formatsToSupport: formats,
            experimentalFeatures: { useBarCodeDetectorIfSupported: true },
            verbose: false
        });

        await scanner.start(
            cameraConfig,
            {
                fps: 15,
                qrbox: (w, h) => ({
                    width: Math.max(190, Math.floor(w * 0.84)),
                    height: Math.max(100, Math.floor(Math.min(h * 0.48, 200)))
                })
            },
            (decodedText) => handleDecodedBarcode(decodedText),
            () => { /* frame miss */ }
        );

        setCamStatus('Point camera at the printed docket barcode...');
        scheduleAutoTorch();
        populateSwitchCamInBackground(getActiveVideoTrack());
    }

    async function startCamera(cameraConfig) {
        if (nativeStream || scanner) await stopCamera();
        scanLocked = false;
        userDisabledTorch = false;
        setCamStatus('Opening rear camera...');

        try {
            // Fast path: native getUserMedia + hardware BarcodeDetector (much faster on Android Chrome / Vivo V70)
            const startedNative = await startNativeFastScanner(cameraConfig);
            if (startedNative) return;
            await startHtml5QrcodeFallback(cameraConfig);
        } catch (err) {
            const msg = String(err?.message || err);
            // If native failed with something other than permission denial, try fallback once
            if (!/Permission|NotAllowed/i.test(msg) && window.Html5Qrcode) {
                try {
                    await startHtml5QrcodeFallback(cameraConfig);
                    return;
                } catch { /* show error below */ }
            }
            setCamStatus(
                /Permission|NotAllowed/i.test(msg)
                    ? 'Camera permission denied — allow camera or type Docket # below.'
                    : 'Camera unavailable — type or scan Docket # manually below.',
                'bad'
            );
        }
    }

    async function launchCameraAuto() {
        // Open rear camera directly — zero pre-start getCameras() delay
        if (cameras.length && cameras[currentCamIdx]?.id) {
            await startCamera(cameras[currentCamIdx].id);
        } else {
            await startCamera({ facingMode: 'environment' });
        }
    }

    async function toggleTorch() {
        const next = !torchOn;
        if (!next) {
            userDisabledTorch = true;
            clearTorchTimers();
        } else {
            userDisabledTorch = false;
        }
        await setTorch(next, false);
    }

    function updateStepHeader() {
        const s = wizardState.step;
        const titleEl = document.getElementById('cdwStepTitle');
        const titles = {
            1: 'Step 1/5 · Scan Docket Barcode',
            2: 'Step 2/5 · Select Courier',
            3: 'Step 3/5 · Enter Box Count',
            4: 'Step 4/5 · Enter Weight (kg)',
            5: 'Step 5/5 · Upload Docket Photo'
        };
        if (titleEl) titleEl.textContent = titles[s] || '';

        document.querySelectorAll('.cdw-step-dot').forEach((dot) => {
            const n = parseInt(dot.dataset.stepDot, 10);
            dot.classList.toggle('active', n === s);
            dot.classList.toggle('done', n < s);
        });

        document.querySelectorAll('.cdw-step-pane').forEach((pane) => {
            const n = parseInt(pane.dataset.stepPane, 10);
            pane.classList.toggle('active', n === s);
        });

        // Summary pills
        document.querySelectorAll('.cdw-summary-pills').forEach((wrap) => {
            const parts = [];
            if (wizardState.docketNo) parts.push(`<span class="cdw-pill font-mono"># ${esc(wizardState.docketNo)}</span>`);
            if (wizardState.courierName) parts.push(`<span class="cdw-pill courier">${esc(wizardState.courierName)}</span>`);
            if (wizardState.boxCount && s >= 4) parts.push(`<span class="cdw-pill font-mono">${esc(wizardState.boxCount)} Box</span>`);
            if (wizardState.weightKg && s >= 5) parts.push(`<span class="cdw-pill font-mono">${esc(wizardState.weightKg)} kg</span>`);
            wrap.innerHTML = parts.join('');
        });
    }

    function renderCourierCards() {
        const grid = document.getElementById('cdwCourierGrid');
        if (!grid) return;
        const rec = String(activeDispatch?.courierRecommendation || '').toUpperCase();
        grid.innerHTML = COURIERS.map((c) => {
            const isRec = rec && (rec.includes(c.id.split(' ')[0]) || c.id.includes(rec));
            const isSel = wizardState.courierName === c.id;
            return (
                `<button type="button" class="cdw-courier-card ${isSel ? 'selected' : ''}" data-courier="${esc(c.id)}">` +
                `<div class="cdw-courier-logo">${c.logoSvg}</div>` +
                `<div class="cdw-courier-text">` +
                `<span class="cdw-courier-name">${esc(c.label)}</span>` +
                `<span class="cdw-courier-sub">${esc(c.sub)}</span>` +
                `</div>` +
                (isRec ? `<span class="cdw-rec-tag">Suggested</span>` : `<span class="cdw-arrow">→</span>`) +
                `</button>`
            );
        }).join('');
    }

    function updateBoxesHint() {
        const hint = document.getElementById('cdwBoxesMatchHint');
        const inp = document.getElementById('cdwBoxesInput');
        const okBtn = document.getElementById('cdwBoxesConfirmOkBtn');
        const nextBtn = document.getElementById('cdwStep3NextBtn');
        if (!hint || !activeDispatch) return;
        const val = parseInt(inp?.value || '', 10);
        const ord = activeDispatch.totalBoxes || 0;

        // Reset lock if value changed to a different number than what was confirmed
        if (wizardState.boxesConfirmedVal !== val) {
            wizardState.boxesConfirmedVal = null;
        }

        const setNextBlocked = (blocked) => {
            if (!nextBtn) return;
            nextBtn.disabled = blocked;
            nextBtn.classList.toggle('is-blocked', blocked);
        };

        if (!Number.isFinite(val) || val <= 0) {
            hint.textContent = ord > 0 ? `Order has ${ord} box${ord === 1 ? '' : 'es'}` : '';
            hint.className = 'cdw-match-hint';
            if (okBtn) okBtn.style.display = 'none';
            setNextBlocked(false);
            return;
        }

        if (ord > 0 && val === ord) {
            hint.textContent = `✓ Matches order (${ord} box${ord === 1 ? '' : 'es'})`;
            hint.className = 'cdw-match-hint ok';
            if (okBtn) okBtn.style.display = 'none';
            setNextBlocked(false);
        } else if (ord > 0) {
            if (wizardState.boxesConfirmedVal === val) {
                hint.textContent = `✓ Mismatch confirmed (${val} vs ${ord} boxes)`;
                hint.className = 'cdw-match-hint warn';
                if (okBtn) okBtn.style.display = 'none';
                setNextBlocked(false);
            } else {
                hint.textContent = `Order shows ${ord} boxes (entered ${val}) — tap OK to allow`;
                hint.className = 'cdw-match-hint err';
                if (okBtn) okBtn.style.display = 'inline-flex';
                setNextBlocked(true);
            }
        } else {
            hint.textContent = '';
            hint.className = 'cdw-match-hint';
            if (okBtn) okBtn.style.display = 'none';
            setNextBlocked(false);
        }
    }

    function updateWeightHint() {
        const hint = document.getElementById('cdwWeightMatchHint');
        const inp = document.getElementById('cdwWeightInput');
        const okBtn = document.getElementById('cdwWeightConfirmOkBtn');
        const nextBtn = document.getElementById('cdwStep4NextBtn');
        if (!hint || !activeDispatch) return;
        const val = parseFloat(inp?.value || '');
        const ord = activeDispatch.totalWeight || 0;

        // Reset lock if value changed to a different number than what was confirmed
        if (wizardState.weightConfirmedVal === null || !Number.isFinite(val) || Math.abs(wizardState.weightConfirmedVal - val) > 1e-6) {
            wizardState.weightConfirmedVal = null;
        }

        const setNextBlocked = (blocked) => {
            if (!nextBtn) return;
            nextBtn.disabled = blocked;
            nextBtn.classList.toggle('is-blocked', blocked);
        };

        if (!Number.isFinite(val) || val <= 0) {
            hint.textContent = ord > 0 ? `Order weight: ${ord.toFixed(1)} kg (±5% OK)` : '';
            hint.className = 'cdw-match-hint';
            if (okBtn) okBtn.style.display = 'none';
            setNextBlocked(false);
            return;
        }
        if (ord > 0) {
            const diffPct = (Math.abs(val - ord) / ord) * 100;
            if (diffPct <= 5) {
                hint.textContent = `✓ Matches order (${diffPct.toFixed(1)}% diff ≤ 5%)`;
                hint.className = 'cdw-match-hint ok';
                if (okBtn) okBtn.style.display = 'none';
                setNextBlocked(false);
            } else if (wizardState.weightConfirmedVal !== null && Math.abs(wizardState.weightConfirmedVal - val) <= 1e-6) {
                hint.textContent = `✓ Mismatch confirmed (${val} vs ${ord.toFixed(1)} kg · ${diffPct.toFixed(1)}%)`;
                hint.className = 'cdw-match-hint warn';
                if (okBtn) okBtn.style.display = 'none';
                setNextBlocked(false);
            } else {
                hint.textContent = `Order shows ${ord.toFixed(1)} kg (${diffPct.toFixed(1)}% diff) — tap OK to allow`;
                hint.className = 'cdw-match-hint err';
                if (okBtn) okBtn.style.display = 'inline-flex';
                setNextBlocked(true);
            }
        } else {
            hint.textContent = '';
            hint.className = 'cdw-match-hint';
            if (okBtn) okBtn.style.display = 'none';
            setNextBlocked(false);
        }
    }

    async function goToStep(stepNum) {
        if (stepNum !== 1) await stopCamera();
        wizardState.step = stepNum;
        updateStepHeader();

        const boxesChip = document.getElementById('cdwUseOrderBoxesBtn');
        const weightChip = document.getElementById('cdwUseOrderWeightBtn');
        if (boxesChip) boxesChip.style.display = 'none';
        if (weightChip) weightChip.style.display = 'none';

        if (stepNum === 1) {
            const inp = document.getElementById('cdwManualDocket');
            if (inp) inp.value = wizardState.docketNo || '';
            await launchCameraAuto();
        } else if (stepNum === 2) {
            renderCourierCards();
        } else if (stepNum === 3) {
            const inp = document.getElementById('cdwBoxesInput');
            const ord = activeDispatch?.totalBoxes || 0;
            if (inp) {
                inp.value = wizardState.boxCount || '';
                setTimeout(() => inp.focus(), 100);
            }
            if (boxesChip && ord > 0) {
                boxesChip.style.display = 'inline-flex';
                boxesChip.textContent = `↺ Same as order (${ord})`;
                boxesChip.title = `Fill order box count (${ord} box${ord === 1 ? '' : 'es'})`;
                boxesChip.dataset.val = String(ord);
            }
            updateBoxesHint();
        } else if (stepNum === 4) {
            const inp = document.getElementById('cdwWeightInput');
            const ord = activeDispatch?.totalWeight || 0;
            if (inp) {
                inp.value = wizardState.weightKg || '';
                setTimeout(() => inp.focus(), 100);
            }
            if (weightChip && ord > 0) {
                weightChip.style.display = 'inline-flex';
                weightChip.textContent = `↺ Same as order (${ord.toFixed(1)} kg)`;
                weightChip.title = `Fill order weight (${ord.toFixed(1)} kg)`;
                weightChip.dataset.val = ord.toFixed(1);
            }
            updateWeightHint();
        } else if (stepNum === 5) {
            updatePhotoBoxUI();
        }
    }

    function updatePhotoBoxUI() {
        const previewWrap = document.getElementById('cdwPhotoPreviewWrap');
        const previewImg = document.getElementById('cdwPhotoPreviewImg');
        const hintEl = document.getElementById('cdwPhotoDriveHint');
        const driveReady = !!(window.__wmsDriveUpload && window.__wmsDriveUpload.isConfigured());
        if (wizardState.photoDataUrl) {
            if (previewWrap) previewWrap.style.display = 'flex';
            if (previewImg) previewImg.src = wizardState.photoDataUrl;
        } else {
            if (previewWrap) previewWrap.style.display = 'none';
            if (previewImg) previewImg.src = '';
        }
        if (hintEl) {
            hintEl.textContent = driveReady
                ? 'Photo saves to your Google Drive (only link stored in Firebase)'
                : 'Optional — connect Google Drive first to auto-save photos';
        }
    }

    async function closeWizard() {
        await stopCamera();
        const modal = document.getElementById('cardDocketWizardModal');
        if (modal) modal.classList.remove('active');
        activeDispatch = null;
    }

    async function openWizardForDispatch(logId, initialStep) {
        const b = bridge();
        if (!b) return;
        const disp = b.getOutboundSummaries().find((d) => String(d.id) === String(logId));
        if (!disp) {
            alert('Dispatch record not found.');
            return;
        }
        activeDispatch = disp;
        const startStep = Number.isInteger(initialStep) && initialStep >= 1 && initialStep <= 5 ? initialStep : 1;
        wizardState = {
            step: startStep,
            docketNo: disp.docketNo || '',
            courierName: disp.docketCourier || '',
            boxCount: disp.docketBoxes ? String(disp.docketBoxes) : '',
            weightKg: disp.docketWeightKg ? String(disp.docketWeightKg) : '',
            boxesConfirmedVal: null,
            weightConfirmedVal: null,
            photoDataUrl: '',
            photoBase64: '',
            photoMime: 'image/jpeg'
        };

        const shopEl = document.getElementById('cdwShopName');
        const invEl = document.getElementById('cdwInvoiceMeta');
        if (shopEl) shopEl.textContent = disp.shopName || 'Outbound Dispatch';
        if (invEl) invEl.textContent = `${disp.invoiceNo || ''}${disp.pincode ? ` · PIN ${disp.pincode}` : ''}`;

        const modal = document.getElementById('cardDocketWizardModal');
        if (modal) modal.classList.add('active');
        await goToStep(startStep);
    }

    const RING_RADIUS = 10;
    const RING_CIRC = 2 * Math.PI * RING_RADIUS;
    const cardUploads = new Map(); // logId -> { pct, state: 'uploading'|'done'|'error', msg, payload, meta }
    window.__wmsCardUploadProgress = cardUploads;

    function buildProgressRingSvg(pct) {
        const clamped = Math.max(0, Math.min(100, Math.round(pct || 0)));
        const offset = RING_CIRC * (1 - clamped / 100);
        return (
            `<svg class="card-up-ring" viewBox="0 0 24 24" aria-hidden="true">` +
            `<circle class="card-up-ring-bg" cx="12" cy="12" r="${RING_RADIUS}"/>` +
            `<circle class="card-up-ring-fg" cx="12" cy="12" r="${RING_RADIUS}" stroke-dasharray="${RING_CIRC.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"/>` +
            `</svg>`
        );
    }

    function renderUploadSlotHtml(logId) {
        const entry = cardUploads.get(String(logId));
        if (!entry) return '';
        if (entry.state === 'done') {
            return `<span class="card-up-pill done">${buildProgressRingSvg(100)}<span>100% Saved</span></span>`;
        }
        if (entry.state === 'error') {
            return (
                `<span class="card-up-pill error" title="${esc(entry.msg || 'Upload failed')}">Upload failed</span>` +
                `<button type="button" class="btn-retry-docket-upload" data-retry-docket-upload="${esc(String(logId))}">Retry</button>`
            );
        }
        return `<span class="card-up-pill">${buildProgressRingSvg(entry.pct)}<span>${Math.round(entry.pct)}%</span></span>`;
    }
    window.__wmsRenderUploadSlot = renderUploadSlotHtml;

    function paintUploadSlot(logId) {
        const slots = document.querySelectorAll(`[data-docket-upload-slot="${CSS.escape ? CSS.escape(String(logId)) : String(logId)}"]`);
        if (!slots.length) return;
        const html = renderUploadSlotHtml(logId);
        slots.forEach((slot) => {
            if (html) {
                slot.innerHTML = html;
            } else {
                const disp = bridge()?.getOutboundSummaries().find((d) => String(d.id) === String(logId));
                if (disp && /^https:\/\/drive\.google\.com\//i.test(disp.docketDriveUrl || '')) {
                    slot.innerHTML = `<a class="btn-view-docket-photo" href="${esc(disp.docketDriveUrl)}" target="_blank" rel="noopener">View Photo ↗</a>`;
                } else {
                    slot.innerHTML = '';
                }
            }
        });
    }

    async function runBackgroundCardUpload(logId, payload, meta) {
        const key = String(logId);
        cardUploads.set(key, { pct: 8, state: 'uploading', msg: '', payload, meta });
        paintUploadSlot(key);

        try {
            const up = await window.__wmsDriveUpload.uploadDocketPhoto({
                base64: payload.base64,
                mimeType: payload.mimeType || 'image/jpeg',
                shopName: meta.shopName,
                invoiceNo: meta.invoiceNo,
                docketNo: meta.docketNo,
                onProgress: (pct) => {
                    const cur = cardUploads.get(key);
                    if (!cur || cur.state !== 'uploading') return;
                    cur.pct = pct;
                    paintUploadSlot(key);
                }
            });

            if (up && up.ok && up.fileUrl) {
                const b = bridge();
                const latest = b ? b.getOutboundSummaries().find((d) => String(d.id) === key) : null;
                if (b && latest) {
                    b.attachDocket(key, {
                        courierName: latest.docketCourier || meta.courierName || 'XPRESSBEES',
                        docketNo: latest.docketNo || meta.docketNo,
                        docketBoxes: latest.docketBoxes ?? meta.docketBoxes,
                        docketWeightKg: latest.docketWeightKg ?? meta.docketWeightKg,
                        docketMatchedAt: Date.now(),
                        docketMatchMode: 'scan',
                        docketDriveUrl: up.fileUrl,
                        docketDriveFileId: up.fileId || ''
                    });
                }
                cardUploads.set(key, { pct: 100, state: 'done', msg: '', payload: null, meta });
                paintUploadSlot(key);
                refreshPendingCountAndModal();
                setTimeout(() => {
                    const cur = cardUploads.get(key);
                    if (cur && cur.state === 'done') {
                        cardUploads.delete(key);
                        paintUploadSlot(key);
                        refreshPendingCountAndModal();
                    }
                }, 1800);
            } else {
                const errMsg = (up && up.error) || 'Drive upload failed.';
                cardUploads.set(key, { pct: 0, state: 'error', msg: errMsg, payload, meta });
                paintUploadSlot(key);
                refreshPendingCountAndModal();
            }
        } catch (err) {
            cardUploads.set(key, { pct: 0, state: 'error', msg: String(err?.message || err), payload, meta });
            paintUploadSlot(key);
            refreshPendingCountAndModal();
        }
    }

    async function saveAndFinish() {
        if (!activeDispatch) return;
        const wtVal = parseFloat(wizardState.weightKg || document.getElementById('cdwWeightInput')?.value || '');
        if (!Number.isFinite(wtVal) || wtVal <= 0) {
            alert('Please enter the docket weight (kg).');
            await goToStep(4);
            document.getElementById('cdwWeightInput')?.focus();
            return;
        }
        wizardState.weightKg = String(wtVal);

        const dispSnap = { ...activeDispatch };
        const boxesVal = parseInt(wizardState.boxCount, 10) || null;
        const courierName = wizardState.courierName || 'XPRESSBEES';
        const docketNo = wizardState.docketNo;
        const hasNewPhoto = Boolean(wizardState.photoBase64 && window.__wmsDriveUpload && window.__wmsDriveUpload.isConfigured());
        const photoPayload = hasNewPhoto
            ? { base64: wizardState.photoBase64, mimeType: wizardState.photoMime || 'image/jpeg' }
            : null;

        // Pre-seed progress state BEFORE attachDocket re-renders the card so ring shows immediately!
        if (hasNewPhoto) {
            cardUploads.set(String(dispSnap.id), {
                pct: 8,
                state: 'uploading',
                msg: '',
                payload: photoPayload,
                meta: {
                    shopName: dispSnap.shopName,
                    invoiceNo: dispSnap.invoiceNo,
                    docketNo,
                    courierName,
                    docketBoxes: boxesVal,
                    docketWeightKg: wtVal
                }
            });
        }

        const b = bridge();
        const ok = b && b.attachDocket(dispSnap.id, {
            courierName,
            docketNo,
            docketBoxes: boxesVal,
            docketWeightKg: wtVal,
            docketMatchedAt: Date.now(),
            docketMatchMode: 'scan',
            docketDriveUrl: dispSnap.docketDriveUrl || '',
            docketDriveFileId: dispSnap.docketDriveFileId || ''
        });

        if (ok) {
            playBeep();
            await closeWizard();
            if (hasNewPhoto && photoPayload) {
                runBackgroundCardUpload(dispSnap.id, photoPayload, {
                    shopName: dispSnap.shopName,
                    invoiceNo: dispSnap.invoiceNo,
                    docketNo,
                    courierName,
                    docketBoxes: boxesVal,
                    docketWeightKg: wtVal
                });
            }
        } else {
            if (hasNewPhoto) cardUploads.delete(String(dispSnap.id));
            alert('Could not save tracking details to this dispatch card.');
        }
    }

    async function handleWizardPhotoPick(file) {
        if (!file || !window.__wmsDriveUpload) return;
        try {
            const compressed = await window.__wmsDriveUpload.compressPhotoFile(file, 1600, 0.84);
            wizardState.photoDataUrl = compressed.dataUrl;
            wizardState.photoBase64 = compressed.base64;
            wizardState.photoMime = compressed.mimeType;
            updatePhotoBoxUI();
        } catch (err) {
            alert('Could not load photo: ' + String(err?.message || err));
        }
    }

    function bindEvents() {
        const modal = document.getElementById('cardDocketWizardModal');
        if (!modal) return;

        document.getElementById('cdwPhotoBtn')?.addEventListener('click', () => {
            const inp = document.getElementById('cdwPhotoCameraInput');
            if (inp) { inp.value = ''; inp.click(); }
        });
        document.getElementById('cdwPhotoGalleryBtn')?.addEventListener('click', () => {
            const inp = document.getElementById('cdwPhotoGalleryInput');
            if (inp) { inp.value = ''; inp.click(); }
        });
        document.getElementById('cdwPhotoCameraInput')?.addEventListener('change', (e) => handleWizardPhotoPick(e.target.files?.[0]));
        document.getElementById('cdwPhotoGalleryInput')?.addEventListener('change', (e) => handleWizardPhotoPick(e.target.files?.[0]));
        document.getElementById('cdwPhotoRemoveBtn')?.addEventListener('click', () => {
            wizardState.photoDataUrl = '';
            wizardState.photoBase64 = '';
            updatePhotoBoxUI();
        });

        document.getElementById('cdwCloseBtn')?.addEventListener('click', closeWizard);
        document.getElementById('cdwTorchBtn')?.addEventListener('click', toggleTorch);
        document.getElementById('cdwSwitchCamBtn')?.addEventListener('click', async () => {
            if (cameras.length < 2) return;
            currentCamIdx = (currentCamIdx + 1) % cameras.length;
            await startCamera(cameras[currentCamIdx].id);
        });

        // Manual / USB barcode fallback in Step 1
        document.getElementById('cdwStep1NextBtn')?.addEventListener('click', () => {
            const val = (document.getElementById('cdwManualDocket')?.value || '').replace(/\s+/g, '').trim();
            if (!val) {
                alert('Scan barcode or enter Docket / Tracking number.');
                return;
            }
            wizardState.docketNo = val;
            goToStep(2);
        });
        document.getElementById('cdwManualDocket')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                document.getElementById('cdwStep1NextBtn')?.click();
            }
        });

        // Step 2: Courier selection (instant auto-advance to Step 3!)
        document.getElementById('cdwCourierGrid')?.addEventListener('click', (e) => {
            const btn = e.target.closest('.cdw-courier-card');
            if (!btn) return;
            wizardState.courierName = btn.dataset.courier || '';
            goToStep(3);
        });

        // Step 3: Boxes + Mismatch OK confirmation lock
        document.getElementById('cdwBoxesInput')?.addEventListener('input', updateBoxesHint);
        document.getElementById('cdwBoxesConfirmOkBtn')?.addEventListener('click', () => {
            const val = parseInt(document.getElementById('cdwBoxesInput')?.value || '', 10);
            if (!Number.isFinite(val) || val <= 0) return;
            wizardState.boxesConfirmedVal = val;
            updateBoxesHint();
        });
        document.getElementById('cdwUseOrderBoxesBtn')?.addEventListener('click', (e) => {
            const inp = document.getElementById('cdwBoxesInput');
            if (inp) {
                inp.value = e.currentTarget.dataset.val || '';
                updateBoxesHint();
                inp.focus();
            }
        });
        document.getElementById('cdwStep3NextBtn')?.addEventListener('click', () => {
            const val = parseInt(document.getElementById('cdwBoxesInput')?.value || '', 10);
            if (!Number.isFinite(val) || val <= 0) {
                alert('Please enter the box count.');
                document.getElementById('cdwBoxesInput')?.focus();
                return;
            }
            const ord = activeDispatch?.totalBoxes || 0;
            if (ord > 0 && val !== ord && wizardState.boxesConfirmedVal !== val) {
                updateBoxesHint();
                return;
            }
            wizardState.boxCount = String(val);
            goToStep(4);
        });
        document.getElementById('cdwBoxesInput')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const btn = document.getElementById('cdwStep3NextBtn');
                if (btn && !btn.disabled) btn.click();
            }
        });

        // Step 4: Weight ONLY + Mismatch OK confirmation lock -> Next to Step 5 (Photo Upload)
        document.getElementById('cdwWeightInput')?.addEventListener('input', updateWeightHint);
        document.getElementById('cdwWeightConfirmOkBtn')?.addEventListener('click', () => {
            const wtVal = parseFloat(document.getElementById('cdwWeightInput')?.value || '');
            if (!Number.isFinite(wtVal) || wtVal <= 0) return;
            wizardState.weightConfirmedVal = wtVal;
            updateWeightHint();
        });
        document.getElementById('cdwUseOrderWeightBtn')?.addEventListener('click', (e) => {
            const inp = document.getElementById('cdwWeightInput');
            if (inp) {
                inp.value = e.currentTarget.dataset.val || '';
                updateWeightHint();
                inp.focus();
            }
        });
        document.getElementById('cdwStep4NextBtn')?.addEventListener('click', () => {
            const wtVal = parseFloat(document.getElementById('cdwWeightInput')?.value || '');
            if (!Number.isFinite(wtVal) || wtVal <= 0) {
                alert('Please enter the docket weight (kg).');
                document.getElementById('cdwWeightInput')?.focus();
                return;
            }
            const ord = activeDispatch?.totalWeight || 0;
            if (ord > 0) {
                const diffPct = (Math.abs(wtVal - ord) / ord) * 100;
                const confirmed = wizardState.weightConfirmedVal !== null && Math.abs(wizardState.weightConfirmedVal - wtVal) <= 1e-6;
                if (diffPct > 5 && !confirmed) {
                    updateWeightHint();
                    return;
                }
            }
            wizardState.weightKg = String(wtVal);
            goToStep(5);
        });
        document.getElementById('cdwWeightInput')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const btn = document.getElementById('cdwStep4NextBtn');
                if (btn && !btn.disabled) btn.click();
            }
        });

        // Step 5: Save & Close
        document.getElementById('cdwSaveBtn')?.addEventListener('click', saveAndFinish);

        // Back buttons
        modal.querySelectorAll('[data-cdw-back]').forEach((btn) => {
            btn.addEventListener('click', () => goToStep(parseInt(btn.dataset.cdwBack, 10)));
        });

        // Backdrop click closes & releases camera
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeWizard();
        });

        // Delegated Retry button for failed background card Drive uploads
        document.addEventListener('click', (e) => {
            const retryBtn = e.target.closest('[data-retry-docket-upload]');
            if (!retryBtn) return;
            e.stopPropagation();
            const key = String(retryBtn.dataset.retryDocketUpload || '');
            const entry = cardUploads.get(key);
            if (entry && entry.payload && entry.meta) {
                runBackgroundCardUpload(key, entry.payload, entry.meta);
            }
        });

        // Pending Outbound Cards modal trigger & close
        const pendBtn = document.getElementById('docketPendingCount');
        const pendModal = document.getElementById('docketPendingModal');
        if (pendBtn && pendModal) {
            pendBtn.addEventListener('click', openPendingModal);
            pendModal.addEventListener('click', (e) => {
                if (e.target === pendModal) pendModal.classList.remove('active');
            });
        }
        document.querySelectorAll('[data-close-docket-modal="docketPendingModal"]').forEach((btn) => {
            btn.addEventListener('click', () => pendModal?.classList.remove('active'));
        });
        document.getElementById('docketPendingList')?.addEventListener('click', (e) => {
            const actionBtn = e.target.closest('[data-open-pending-card]');
            if (!actionBtn) return;
            const logId = actionBtn.dataset.openPendingCard;
            const step = parseInt(actionBtn.dataset.startStep || '1', 10) || 1;
            if (!logId) return;
            pendModal?.classList.remove('active');
            openWizardForDispatch(logId, step);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && pendModal?.classList.contains('active')) {
                pendModal.classList.remove('active');
            }
        });
    }

    /* ---------------- Pending Outbound Cards (Missing Docket or Photo, from 1 Jan 2027 IST) ---------------- */
    const PENDING_START_AT = Date.parse('2027-01-01T00:00:00+05:30');

    function getDispatchTimeMs(disp) {
        const ev = Number(disp?.eventAt || 0);
        if (Number.isFinite(ev) && ev > 1e12) return ev;
        const idStr = String(disp?.id || '').trim();
        if (/^\d{13}$/.test(idStr)) return Number(idStr);
        const tsRaw = String(disp?.timestamp || '').replace(/•/g, ' ').replace(/\s+/g, ' ').trim();
        if (tsRaw) {
            // Try direct parse (handles "01 Jan 2027 06:57:18 PM")
            const parsed = Date.parse(tsRaw);
            if (Number.isFinite(parsed) && parsed > 0) return parsed;
            // Handle "DD/MM/YYYY" or "DD-MM-YYYY"
            const m = tsRaw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
            if (m) {
                const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}T00:00:00+05:30`;
                const p2 = Date.parse(iso);
                if (Number.isFinite(p2) && p2 > 0) return p2;
            }
        }
        return 0;
    }

    function isValidDriveUrl(url) {
        return /^https:\/\/drive\.google\.com\//i.test(String(url || '').trim());
    }

    function getPendingDispatches() {
        const b = bridge();
        if (!b || !b.getOutboundSummaries) return [];
        return b.getOutboundSummaries()
            .filter((disp) => getDispatchTimeMs(disp) >= PENDING_START_AT)
            .map((disp) => {
                const key = String(disp.id || '');
                const up = cardUploads.get(key) || null;
                const isUploading = Boolean(up && up.state === 'uploading');
                const missingDocket = !String(disp.docketNo || '').trim();
                const missingPhoto = !isValidDriveUrl(disp.docketDriveUrl);
                return { disp, missingDocket, missingPhoto, isUploading, up };
            })
            .filter((x) => x.missingDocket || x.missingPhoto);
    }

    function refreshPendingCountAndModal() {
        const pending = getPendingDispatches();
        const badge = document.getElementById('docketPendingCount');
        const modal = document.getElementById('docketPendingModal');
        const title = document.getElementById('docketPendingModalTitle');
        const listEl = document.getElementById('docketPendingList');

        if (badge) {
            badge.textContent = `Pending: ${pending.length}`;
            badge.classList.toggle('has-items', pending.length > 0);
            badge.title = 'Outbound cards from 1 Jan 2027 missing docket number or photo';
        }
        if (title) {
            title.textContent = pending.length
                ? `Pending Dockets (${pending.length})`
                : 'Pending Dockets';
        }
        if (!listEl) return;

        if (!pending.length) {
            listEl.innerHTML = '';
            listEl.style.display = 'none';
            if (modal) modal.classList.remove('active');
            return;
        }

        const nextReady = pending.find((x) => !x.isUploading) || null;
        const nextStep = nextReady ? (nextReady.missingDocket ? 1 : 5) : 1;

        const stripHtml =
            `<div class="pend-summary-strip">` +
            `<span>Since 1 Jan 2027 · ${pending.length} pending</span>` +
            (nextReady
                ? `<button type="button" class="pend-row-btn" data-open-pending-card="${esc(nextReady.disp.id)}" data-start-step="${nextStep}">Next Card →</button>`
                : `<span>Uploading…</span>`) +
            `</div>`;

        const rowsHtml = pending
            .map(({ disp, missingDocket, missingPhoto, isUploading, up }) => {
                const tags = [];
                if (missingDocket) tags.push(`<span class="pend-tag miss-docket">No Docket</span>`);
                if (isUploading) tags.push(`<span class="pend-tag uploading">Uploading ${Math.round(up.pct || 0)}%</span>`);
                else if (missingPhoto) tags.push(`<span class="pend-tag miss-photo">No Photo</span>`);

                const targetStep = missingDocket ? 1 : 5;
                const btnLabel = isUploading
                    ? 'Uploading…'
                    : (missingDocket ? 'Scan Docket →' : 'Add Photo →');
                const btnCls = missingDocket ? 'pend-row-btn' : 'pend-row-btn is-photo';

                return (
                    `<div class="pend-card-row">` +
                    `<div class="pend-card-info">` +
                    `<div class="pend-card-shop">${esc(disp.shopName || 'Outbound Dispatch')}</div>` +
                    `<div class="pend-card-meta">${esc(disp.invoiceNo || '')}${disp.pincode ? ` · PIN ${esc(disp.pincode)}` : ''}${disp.totalBoxes ? ` · ${disp.totalBoxes} box` : ''}</div>` +
                    `<div class="pend-card-tags">${tags.join('')}</div>` +
                    `</div>` +
                    `<button type="button" class="${btnCls}" data-open-pending-card="${esc(disp.id)}" data-start-step="${targetStep}" ${isUploading ? 'disabled' : ''}>${btnLabel}</button>` +
                    `</div>`
                );
            })
            .join('');

        listEl.style.display = 'flex';
        listEl.innerHTML = stripHtml + rowsHtml;
    }

    function openPendingModal() {
        const pending = getPendingDispatches();
        if (!pending.length) {
            alert('All outbound cards already have a docket number and photo!');
            return;
        }
        refreshPendingCountAndModal();
        document.getElementById('docketPendingModal')?.classList.add('active');
    }

    window.__wmsOpenCardDocketWizard = openWizardForDispatch;
    window.__wmsPendingRefresh = refreshPendingCountAndModal;
    window.__wmsDocketOnAuthReady = refreshPendingCountAndModal;

    document.addEventListener('DOMContentLoaded', () => {
        bindEvents();
        refreshPendingCountAndModal();
    });
})();
