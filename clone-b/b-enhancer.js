/**
 * Geonix WMS — Style B: Soft Minimal Enhancer (b-enhancer.js)
 * Quiet Notion / Apple studio UI driven by REAL Firebase-synced DOM nodes
 * maintained by app.js (zero mock data, 100% live parity).
 */
(function () {
    'use strict';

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

    function formatTon(kg) {
        if (kg >= 1000) return `${(kg / 1000).toFixed(1)}T`;
        if (kg >= 100) return `${kg.toFixed(0)} kg`;
        return `${kg.toFixed(1)} kg`;
    }

    function readRowsFromRegister() {
        const body = document.getElementById('inventoryStockRegisterBody');
        if (!body) return [];
        const rows = [];
        body.querySelectorAll('tr').forEach((tr) => {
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

    function setText(id, val) {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    }

    function syncHeaderSubtitle() {
        const statusTxt = (document.getElementById('systemStatusText')?.textContent || 'Connecting').trim();
        const sub = document.getElementById('bHeaderSub');
        if (!sub) return;
        if (/live|online|connected/i.test(statusTxt)) sub.textContent = 'Live Stock';
        else sub.textContent = statusTxt;
    }

    function renderBarChart(rows) {
        const container = document.getElementById('bTopBars');
        if (!container) return;
        const top = [...rows]
            .filter((r) => r.fresh > 0)
            .sort((a, b) => b.fresh - a.fresh)
            .slice(0, 5);

        if (!top.length) {
            container.innerHTML = '<div class="b-muted-sm" style="padding:10px 0;text-align:center;">Sign in to sync live stock bars</div>';
            return;
        }
        const max = Math.max(1, top[0].fresh);
        container.innerHTML = top
            .map((r, i) => {
                const pct = Math.max(3, (r.fresh / max) * 100).toFixed(1);
                const color = i === 0 ? 'var(--bar-1)' : 'var(--bar-2)';
                return (
                    `<div class="b-bar-row">` +
                    `<div class="b-bar-top">` +
                    `<span class="b-bar-name" title="${escapeText(r.name)}">${escapeText(r.name)}</span>` +
                    `<span class="b-bar-val">${r.fresh.toLocaleString('en-IN')}</span>` +
                    `</div>` +
                    `<div class="b-bar-track"><div class="b-bar-fill" style="width:${pct}%;background:${color};"></div></div>` +
                    `</div>`
                );
            })
            .join('');
    }

    function renderSkuList(rows) {
        const list = document.getElementById('bSkuList');
        if (!list) return;
        const q = currentSearch.trim().toLowerCase();
        const filtered = rows.filter((r) => {
            if (q && !r.name.toLowerCase().includes(q)) return false;
            if (currentFilter === 'in') return !r.isOut;
            if (currentFilter === 'out') return r.isOut;
            if (currentFilter === 'dmg') return r.damaged > 0;
            return true;
        });

        if (!rows.length) {
            list.innerHTML = '<div class="b-muted-sm" style="padding:18px 16px;text-align:center;">No stock loaded yet — sign in to sync your live warehouse.</div>';
            return;
        }
        if (!filtered.length) {
            list.innerHTML = '<div class="b-muted-sm" style="padding:16px;text-align:center;">No matching items found.</div>';
            return;
        }

        list.innerHTML = filtered
            .slice(0, 80)
            .map((r) => {
                const subParts = [];
                if (r.isOut) {
                    if (r.damaged > 0) subParts.push(`${r.damaged} Damaged`);
                    subParts.push('0 Fresh');
                    if (r.weight > 0) subParts.push(`${r.weight.toFixed(1)} kg`);
                } else {
                    if (r.weight > 0) subParts.push(`${r.weight.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`);
                    else subParts.push(`Total ${r.total.toLocaleString('en-IN')}`);
                    if (r.damaged > 0) subParts.push(`${r.damaged} Dmg`);
                }
                const badgeCls = r.isOut ? 'out' : 'ok';
                const badgeTxt = r.isOut ? 'Out' : r.fresh.toLocaleString('en-IN');
                return (
                    `<div class="b-sku-row">` +
                    `<div style="min-width:0;flex:1;">` +
                    `<div class="b-sku-name">${escapeText(r.name)}</div>` +
                    `<div class="b-sku-sub">${escapeText(subParts.join(' · '))}</div>` +
                    `</div>` +
                    `<span class="b-sku-badge ${badgeCls}">${badgeTxt}</span>` +
                    `</div>`
                );
            })
            .join('');
    }

    function syncOverview() {
        const avail = parseNum(document.getElementById('inventoryTotalItems')?.textContent);
        const uniq = parseNum(document.getElementById('inventoryUniqueProducts')?.textContent);
        const boxes = parseNum(document.getElementById('inventoryTotalBoxes')?.textContent);
        const weightRaw = document.getElementById('inventoryTotalWeight')?.textContent || '0 kg';
        const weightNum = parseNum(weightRaw);
        const oos = parseNum(document.getElementById('inventoryOutOfStockCount')?.textContent);
        const dmg = parseNum(document.getElementById('inventoryTotalDamaged')?.textContent);

        setText('bHeroAvail', avail.toLocaleString('en-IN'));
        setText('bHeroItems', `${uniq.toLocaleString('en-IN')} Items`);
        setText('bHeroMeta', `${boxes.toLocaleString('en-IN')} Boxes · ${formatTon(weightNum)}`);
        setText('bListSummary', `${oos.toLocaleString('en-IN')} Out · ${dmg.toLocaleString('en-IN')} Dmg`);

        syncHeaderSubtitle();
        const rows = readRowsFromRegister();
        renderBarChart(rows);
        renderSkuList(rows);
    }

    function wireControls() {
        const sidebar = document.getElementById('appSidebar');
        const backdrop = document.getElementById('sidebarBackdrop');

        const syncBackdrop = () => {
            if (backdrop && sidebar) backdrop.classList.toggle('active', sidebar.classList.contains('active'));
        };
        if (sidebar) {
            new MutationObserver(syncBackdrop).observe(sidebar, { attributes: true, attributeFilter: ['class'] });
        }
        if (backdrop && sidebar) {
            backdrop.addEventListener('click', () => sidebar.classList.remove('active'));
        }

        const navBtns = document.querySelectorAll('.b-nav-btn[data-b-nav]');
        const moreBtn = document.getElementById('bNavMore');

        const syncBottomNav = (activeNavId) => {
            navBtns.forEach((btn) => {
                btn.classList.toggle('active', btn.dataset.bNav === activeNavId);
            });
            if (moreBtn) {
                const isPrimary = ['navOverview', 'navInbound', 'navOutbound'].includes(activeNavId);
                moreBtn.classList.toggle('active', !isPrimary && !!activeNavId);
            }
        };

        const go = (navId) => {
            const target = document.getElementById(navId);
            if (target) {
                target.click();
                syncBottomNav(navId);
            }
            if (sidebar) sidebar.classList.remove('active');
        };

        navBtns.forEach((btn) => {
            btn.addEventListener('click', () => go(btn.dataset.bNav));
        });
        if (moreBtn && sidebar) {
            moreBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                sidebar.classList.toggle('active');
            });
        }

        document.querySelectorAll('[data-b-go]').forEach((el) => {
            el.addEventListener('click', () => go(el.dataset.bGo));
        });

        document.querySelectorAll('.nav-link').forEach((link) => {
            link.addEventListener('click', () => {
                syncBottomNav(link.id);
                if (sidebar && window.innerWidth <= 900) sidebar.classList.remove('active');
            });
        });

        // Header Scan Button → triggers camera scanner on active tab (or jumps to Outbound/Inbound)
        const triggerScan = () => {
            const activeSec = document.querySelector('.content-section.active');
            let targetInputId = 'outboundUnifiedSerialInput';
            if (activeSec && activeSec.id === 'sectionInbound') {
                targetInputId = 'unifiedSerialInput';
            } else if (activeSec && activeSec.id === 'sectionDamage') {
                targetInputId = 'damageSerialInput';
            } else if (activeSec && activeSec.id === 'sectionInventory') {
                targetInputId = 'inventorySearchInput';
            } else if (activeSec && activeSec.id === 'sectionOutbound') {
                targetInputId = 'outboundUnifiedSerialInput';
            } else {
                const inAct = document.getElementById('inboundActiveState');
                if (inAct && inAct.style.display === 'flex') {
                    go('navInbound');
                    targetInputId = 'unifiedSerialInput';
                } else {
                    go('navOutbound');
                    targetInputId = 'outboundUnifiedSerialInput';
                }
            }
            setTimeout(() => {
                const inp = document.getElementById(targetInputId);
                const btn = inp && inp.parentElement && inp.parentElement.querySelector('.wms-cam-scan-btn');
                if (btn) btn.click();
                else if (inp) inp.focus();
            }, 120);
        };

        const headerScanBtn = document.getElementById('bHeaderScanBtn');
        if (headerScanBtn) headerScanBtn.addEventListener('click', triggerScan);

        // Live search & filter chips
        const searchInput = document.getElementById('bSkuSearch');
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                currentSearch = searchInput.value || '';
                renderSkuList(readRowsFromRegister());
            });
        }

        document.querySelectorAll('.b-chip[data-b-filter]').forEach((chip) => {
            chip.addEventListener('click', () => {
                currentFilter = chip.dataset.bFilter;
                document.querySelectorAll('.b-chip[data-b-filter]').forEach((c) => {
                    c.classList.toggle('active', c === chip);
                });
                renderSkuList(readRowsFromRegister());
            });
        });

        // Toggle hairline list vs raw table
        const toggleBtn = document.getElementById('bToggleTableBtn');
        const rawWrap = document.getElementById('bRawTableWrap');
        const listWrap = document.getElementById('bSkuList');
        const toolsWrap = document.getElementById('bListTools');
        if (toggleBtn && rawWrap && listWrap) {
            rawWrap.classList.add('b-raw-table', 'collapsed');
            toggleBtn.addEventListener('click', () => {
                showRawTable = !showRawTable;
                rawWrap.classList.toggle('collapsed', !showRawTable);
                listWrap.style.display = showRawTable ? 'none' : 'flex';
                if (toolsWrap) toolsWrap.style.display = showRawTable ? 'none' : 'flex';
                toggleBtn.textContent = showRawTable ? 'List View' : 'Table View';
            });
        }

        // Collapse sidebar toggle for desktop
        const collapseBtn = document.getElementById('btnCollapseSidebar');
        const appContainer = document.querySelector('.app-container');
        if (collapseBtn && appContainer) {
            // Keep app.js listener untouched; ensure class stays clean on resize
            window.addEventListener('resize', () => {
                if (window.innerWidth > 900 && sidebar) sidebar.classList.remove('active');
            });
        }
    }

    function initObserver() {
        let timer = null;
        const schedule = () => {
            clearTimeout(timer);
            timer = setTimeout(syncOverview, 80);
        };
        const obs = new MutationObserver(schedule);
        [
            'inventoryTotalItems',
            'inventoryUniqueProducts',
            'inventoryTotalBoxes',
            'inventoryTotalWeight',
            'inventoryOutOfStockCount',
            'inventoryTotalDamaged',
            'inventoryStockRegisterBody',
            'systemStatusText'
        ].forEach((id) => {
            const el = document.getElementById(id);
            if (el) obs.observe(el, { childList: true, characterData: true, subtree: true });
        });
        syncOverview();
    }

    document.addEventListener('DOMContentLoaded', () => {
        wireControls();
        initObserver();
    });
})();
