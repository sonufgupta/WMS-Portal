/**
 * Geonix WMS — Native Picker v4 Live Enhancer (v4-enhancer.js)
 * Reads REAL Firebase-synced DOM nodes rendered by app.js and powers:
 *  - Midnight Hero KPI Cockpit + Live SVG Stock Health Ring
 *  - Live Top-SKUs Horizontal Bar Chart
 *  - Card-First Product Feed with Search + Filter Chips + Table Toggle
 *  - Floating Pill Dock + Smart Center Camera Scan FAB
 */
(function () {
    'use strict';

    const BAR_COLORS = ['#00b86b', '#5b4fff', '#0ea5e9', '#f59e0b', '#ec4899', '#8b5cf6'];
    let currentFilter = 'all';
    let currentSearch = '';
    let showRawTable = false;

    function parseNum(txt) {
        const m = String(txt || '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
        return m ? parseFloat(m[0]) : 0;
    }

    function escapeText(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function readRowsFromRegister() {
        const body = document.getElementById('inventoryStockRegisterBody');
        if (!body) return [];
        const rows = [];
        body.querySelectorAll('tr').forEach(tr => {
            const tds = tr.querySelectorAll('td');
            if (tds.length < 5) return;
            const name = (tds[0].textContent || '').trim();
            if (!name || /no active stock/i.test(name)) return;
            const freshText = (tds[1].textContent || '').trim();
            const isOut = /out of stock/i.test(freshText) || parseNum(freshText) === 0;
            const fresh = isOut ? 0 : parseNum(freshText);
            const damaged = parseNum(tds[2].textContent);
            const total = parseNum(tds[3].textContent);
            const weight = parseNum(tds[4].textContent);
            rows.push({ name, fresh, damaged, total, weight, isOut });
        });
        return rows;
    }

    function syncCockpit() {
        const avail = parseNum(document.getElementById('inventoryTotalItems')?.textContent);
        const uniq = parseNum(document.getElementById('inventoryUniqueProducts')?.textContent);
        const boxes = parseNum(document.getElementById('inventoryTotalBoxes')?.textContent);
        const weightRaw = document.getElementById('inventoryTotalWeight')?.textContent || '0 kg';
        const weightNum = parseNum(weightRaw);
        const oos = parseNum(document.getElementById('inventoryOutOfStockCount')?.textContent);
        const dmg = parseNum(document.getElementById('inventoryTotalDamaged')?.textContent);

        const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
        setText('v4HeroAvail', avail.toLocaleString('en-IN'));
        setText('v4HeroBoxes', `${boxes.toLocaleString('en-IN')} Boxes`);
        setText('v4HeroWeight', weightNum >= 1000 ? `${(weightNum / 1000).toFixed(1)} T` : `${weightNum.toFixed(1)} kg`);
        setText('v4HeroOos', `${oos} Out`);
        setText('v4MiniUniq', uniq.toLocaleString('en-IN'));
        setText('v4MiniOos', oos.toLocaleString('en-IN'));
        setText('v4MiniDmg', dmg.toLocaleString('en-IN'));
        setText('v4MiniWt', weightNum >= 1000 ? `${(weightNum / 1000).toFixed(1)}T` : `${weightNum.toFixed(0)}kg`);

        // Health Ring SVG (% SKUs in stock)
        const totalSku = Math.max(1, uniq + oos);
        const pct = Math.round((uniq / totalSku) * 100);
        const ring = document.getElementById('v4HealthArc');
        if (ring) {
            const C = 2 * Math.PI * 40;
            ring.style.strokeDasharray = C.toFixed(2);
            ring.style.strokeDashoffset = (C * (1 - pct / 100)).toFixed(2);
            ring.style.stroke = pct >= 90 ? '#10d981' : (pct >= 70 ? '#fbbf24' : '#fb7185');
        }
        setText('v4RingPct', `${uniq > 0 || oos > 0 ? pct : 0}%`);

        // Live sync pill
        const statusTxt = (document.getElementById('systemStatusText')?.textContent || 'Connecting').trim();
        const isLive = /live|online|connected/i.test(statusTxt);
        setText('v4SyncLabel', isLive ? 'LIVE SYNC' : statusTxt.toUpperCase().slice(0, 14));
        const dot = document.getElementById('v4SyncDot');
        if (dot) dot.style.background = isLive ? '#34d399' : '#fbbf24';

        // Top 5 Bar Chart & Card Feed from real stock rows
        const rows = readRowsFromRegister();
        renderBarChart(rows);
        renderSkuFeed(rows);
    }

    function renderBarChart(rows) {
        const container = document.getElementById('v4TopBars');
        if (!container) return;
        const top = [...rows].filter(r => r.fresh > 0).sort((a, b) => b.fresh - a.fresh).slice(0, 5);
        if (!top.length) {
            container.innerHTML = `<div style="font-size:0.78rem;color:var(--muted);text-align:center;padding:18px 0;font-weight:600;">Login &amp; sync stock to see live SKU bars</div>`;
            return;
        }
        const max = Math.max(1, top[0].fresh);
        container.innerHTML = top.map((r, i) => `
            <div class="v4-bar-item">
                <div class="v4-bar-meta">
                    <span class="v4-bar-name" title="${escapeText(r.name)}">${escapeText(r.name)}</span>
                    <span class="v4-bar-val">${r.fresh.toLocaleString('en-IN')}</span>
                </div>
                <div class="v4-bar-track">
                    <div class="v4-bar-fill" style="width:${Math.max(4, (r.fresh / max) * 100).toFixed(1)}%;background:${BAR_COLORS[i % BAR_COLORS.length]};"></div>
                </div>
            </div>
        `).join('');
    }

    function renderSkuFeed(rows) {
        const feed = document.getElementById('v4SkuFeed');
        const countBadge = document.getElementById('v4FeedCount');
        if (!feed) return;
        const q = currentSearch.trim().toLowerCase();
        const filtered = rows.filter(r => {
            if (q && !r.name.toLowerCase().includes(q)) return false;
            if (currentFilter === 'in') return !r.isOut;
            if (currentFilter === 'out') return r.isOut;
            if (currentFilter === 'dmg') return r.damaged > 0;
            return true;
        });
        if (countBadge) countBadge.textContent = `${filtered.length} SKUs`;
        if (!rows.length) {
            feed.innerHTML = `<div style="grid-column:1/-1;text-align:center;color:var(--muted);font-size:0.8rem;padding:24px 10px;font-weight:600;">No stock loaded yet — sign in to sync your live warehouse.</div>`;
            return;
        }
        if (!filtered.length) {
            feed.innerHTML = `<div style="grid-column:1/-1;text-align:center;color:var(--muted);font-size:0.8rem;padding:20px 10px;font-weight:600;">No matching products found.</div>`;
            return;
        }
        feed.innerHTML = filtered.slice(0, 60).map(r => `
            <div class="v4-sku-card ${r.isOut ? 'out' : ''}">
                <div class="v4-sku-top">
                    <div class="v4-sku-name">${escapeText(r.name)}</div>
                    <span class="v4-sku-pill ${r.isOut ? 'out' : 'ok'}">${r.isOut ? 'OUT' : r.fresh.toLocaleString('en-IN')}</span>
                </div>
                <div class="v4-sku-meta">
                    <span>Total: ${r.total.toLocaleString('en-IN')}</span>
                    <span>Wt: ${r.weight.toFixed(2)} kg</span>
                    ${r.damaged > 0 ? `<span class="dmg">● ${r.damaged} Damaged</span>` : ''}
                </div>
            </div>
        `).join('');
    }

    function wireNavigationAndActions() {
        const sidebar = document.getElementById('appSidebar');
        const backdrop = document.getElementById('sidebarBackdrop');
        const syncBackdrop = () => { if (backdrop && sidebar) backdrop.classList.toggle('active', sidebar.classList.contains('active')); };
        if (sidebar) new MutationObserver(syncBackdrop).observe(sidebar, { attributes: true, attributeFilter: ['class'] });
        if (backdrop && sidebar) backdrop.addEventListener('click', () => sidebar.classList.remove('active'));

        const dockBtns = document.querySelectorAll('.v4-dock-btn[data-v4-nav]');
        const syncDock = (id) => dockBtns.forEach(b => b.classList.toggle('active', b.dataset.v4Nav === id));
        const go = (id) => {
            const target = document.getElementById(id);
            if (target) { target.click(); syncDock(id); }
            if (sidebar) sidebar.classList.remove('active');
        };

        dockBtns.forEach(b => b.addEventListener('click', () => go(b.dataset.v4Nav)));
        document.querySelectorAll('[data-v4-go]').forEach(el => el.addEventListener('click', () => go(el.dataset.v4Go)));
        document.querySelectorAll('.nav-link').forEach(link => {
            link.addEventListener('click', () => {
                syncDock(link.id);
                if (sidebar && window.innerWidth <= 900) sidebar.classList.remove('active');
            });
        });

        // Smart Camera Scan FAB
        const triggerSmartScan = () => {
            const activeSec = document.querySelector('.content-section.active');
            let targetInputId = 'outboundUnifiedSerialInput';
            if (activeSec && activeSec.id === 'sectionInbound') targetInputId = 'unifiedSerialInput';
            else if (activeSec && activeSec.id === 'sectionDamage') targetInputId = 'damageSerialInput';
            else if (activeSec && activeSec.id === 'sectionInventory') targetInputId = 'inventorySearchInput';
            else if (activeSec && activeSec.id === 'sectionOutbound') targetInputId = 'outboundUnifiedSerialInput';
            else {
                // On Overview, jump straight to Outbound or Inbound active session
                const inAct = document.getElementById('inboundActiveState');
                if (inAct && inAct.style.display === 'flex') { go('navInbound'); targetInputId = 'unifiedSerialInput'; }
                else { go('navOutbound'); targetInputId = 'outboundUnifiedSerialInput'; }
            }
            setTimeout(() => {
                const inp = document.getElementById(targetInputId);
                const btn = inp && inp.parentElement && inp.parentElement.querySelector('.wms-cam-scan-btn');
                if (btn) btn.click();
            }, 120);
        };

        const fab = document.getElementById('v4ScanFab');
        if (fab) fab.addEventListener('click', triggerSmartScan);
        const qaCam = document.getElementById('v4QaCam');
        if (qaCam) qaCam.addEventListener('click', triggerSmartScan);

        // Filter chips & live search
        document.querySelectorAll('.v4-chip[data-v4-filter]').forEach(chip => {
            chip.addEventListener('click', () => {
                currentFilter = chip.dataset.v4Filter;
                document.querySelectorAll('.v4-chip[data-v4-filter]').forEach(c => c.classList.toggle('active', c === chip));
                renderSkuFeed(readRowsFromRegister());
            });
        });
        const search = document.getElementById('v4SkuSearch');
        if (search) {
            search.addEventListener('input', () => {
                currentSearch = search.value || '';
                renderSkuFeed(readRowsFromRegister());
            });
        }

        // Toggle Card Feed vs Classic Table
        const toggleBtn = document.getElementById('v4ToggleTableBtn');
        const tableWrap = document.querySelector('#sectionOverview .stock-register-scroll');
        const feedWrap = document.getElementById('v4SkuFeedWrap');
        if (toggleBtn && tableWrap && feedWrap) {
            tableWrap.classList.add('v4-raw-table-wrap', 'mobile-collapsed');
            toggleBtn.addEventListener('click', () => {
                showRawTable = !showRawTable;
                tableWrap.classList.toggle('mobile-collapsed', !showRawTable);
                feedWrap.style.display = showRawTable ? 'none' : 'block';
                toggleBtn.textContent = showRawTable ? 'Cards View' : 'Table View';
            });
        }
    }

    function initObserver() {
        let timer = null;
        const debounced = () => { clearTimeout(timer); timer = setTimeout(syncCockpit, 80); };
        const obs = new MutationObserver(debounced);
        [
            'inventoryTotalItems', 'inventoryUniqueProducts', 'inventoryTotalBoxes',
            'inventoryTotalWeight', 'inventoryOutOfStockCount', 'inventoryTotalDamaged',
            'inventoryStockRegisterBody', 'systemStatusText'
        ].forEach(id => {
            const el = document.getElementById(id);
            if (el) obs.observe(el, { childList: true, characterData: true, subtree: true });
        });
        syncCockpit();
    }

    document.addEventListener('DOMContentLoaded', () => {
        wireNavigationAndActions();
        initObserver();
    });
})();
