/* HBlink4-FreeRadioID 1.28.0 – 🧩 Live view
 *
 * The Live tab as blocks in a grid of 12×24 that fills the window – one arrangement per device class
 * (desktop, tablet, phone upright, phone sideways), set by the admin in Admin → Darstellung → Live-Ansicht,
 * like the "Funk-Ansicht" of the N8 Client. The new blocks look like the N8-HotSpot dashboard:
 * the server as one digital radio (7 designs), a display (4 kinds), stations and events.
 *
 * Builds on dashboard.html (state, escapeHtml, avatarHtml, idLink, roleBadge, tgName, formatDuration,
 * agoText, showIdDetails, openModal, toast). The old blocks (key figures, last heard, systems, log)
 * keep their own code; this file only places them.
 * 1.29: no inline handlers (CSP without 'unsafe-inline') – data-click / data-enter with data-args, see act.js.
 */
'use strict';

const N8Live = (() => {
    const KEY = 'hb4.live';                 // what this browser chose (design, display) – wins over the admin default if allowed
    const L = {
        meta: null, cfg: null, cls: '', pref: {}, built: false,
        ev: [], evSeeded: false, evFilter: 'all', sysSeen: new Set(), dmrUp: null,
        stFilter: 'all', stTg: null,
        fall: [], curve: [], tgs: null, tgsAt: 0, tgsErr: '', raf: 0,
    };
    try { L.pref = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { L.pref = {}; }
    const $ = id => document.getElementById(id);
    const esc = v => escapeHtml(v == null ? '' : v);
    const T = s => (window.N8Kit && N8Kit.t ? N8Kit.t(s) : s);
    const nowS = () => Date.now() / 1000;
    // used until /api/config arrived (or by an old server): the arrangement of before 1.28
    const CLASSIC = { kpis: [0, 0, 12, 3], heard: [0, 3, 12, 9], systems: [0, 12, 12, 12] };
    const FALLBACK = { layout: { desktop: CLASSIC, tablet: CLASSIC, portrait: CLASSIC, landscape: CLASSIC }, skin: 'n8', viz: 'fall',
                       visitor_choice: true, radio: { leds: true, heard: true, info: true, today: true } };

    // ------------------------------------------------------------------ device class and grid
    function classNow() {
        const w = innerWidth, h = innerHeight;
        if (Math.min(w, h) <= 600) return w > h ? 'landscape' : 'portrait';
        return w < 1200 ? 'tablet' : 'desktop';
    }
    function cfg() { return L.cfg || FALLBACK; }
    function area(r) { return `${r[1] + 1} / ${r[0] + 1} / span ${r[3]} / span ${r[2]}`; }

    function layout() {
        const g = $('lvGrid'); if (!g) return;
        L.cls = classNow(); g.dataset.cls = L.cls;
        const lay = (cfg().layout || {})[L.cls] || CLASSIC;
        g.querySelectorAll(':scope > .lv-blk').forEach(b => {
            const r = lay[b.dataset.blk];
            b.hidden = !r;
            if (r) b.style.gridArea = area(r);
        });
        size();
        setTimeout(drawViz, 30);
    }
    function size() {
        const g = $('lvGrid'); if (!g || !g.offsetParent) return;
        const top = g.getBoundingClientRect().top + scrollY;
        // 1.31.0: the footer counts too – the whole page fits the window (1080p without scrolling)
        const row = { desktop: innerWidth < 1500 ? 20 : 17, tablet: 18, portrait: 30, landscape: 13 }[L.cls] || 16;
        const gs = getComputedStyle(g), gap = parseFloat(gs.rowGap) || 10, mb = parseFloat(gs.marginBottom) || 0;
        const ft = $('siteFooter'), fs = ft && ft.offsetParent ? getComputedStyle(ft) : null;
        const foot = fs ? ft.offsetHeight + parseFloat(fs.marginTop) + parseFloat(fs.marginBottom) : 0;
        const min = 24 * row + 23 * gap;
        let h = Math.floor(Math.max(min, innerHeight - top - mb - foot));
        g.style.setProperty('--lv-h', h + 'px');
        const over = document.documentElement.scrollHeight - innerHeight;          // body padding and the like
        if (over > 0 && h > min) g.style.setProperty('--lv-h', Math.max(min, h - over) + 'px');
    }
    let rsT = 0;
    addEventListener('resize', () => { clearTimeout(rsT); rsT = setTimeout(() => { const c = classNow(); if (c !== L.cls) layout(); else { size(); drawViz(); } }, 120); });

    // ------------------------------------------------------------------ settings from /api/config
    function configure(config) {
        if (config && config.live_meta) L.meta = config.live_meta;
        if (config && config.live) L.cfg = config.live;
        build();
        applySkin();
        layout();
        update();
    }
    function skins() { return (L.meta && L.meta.skins) || [['n8', 'N8 Night', '']]; }
    function vizList() { return (L.meta && L.meta.viz) || [['fall', 'Waterfall', '']]; }
    function choice(k, list) {
        const c = cfg(), mine = c.visitor_choice ? L.pref[k] : null;
        const v = mine && list.some(x => x[0] === mine) ? mine : c[k];
        return list.some(x => x[0] === v) ? v : list[0][0];
    }
    function skinNow() { return choice('skin', skins()); }
    function vizNow() { return choice('viz', vizList()); }
    function setPref(k, v) { L.pref[k] = v; try { localStorage.setItem(KEY, JSON.stringify(L.pref)); } catch (e) { /* private mode */ } applySkin(); drawViz(); }
    function applySkin() {
        const s = skinNow();
        document.querySelectorAll('.n8r').forEach(r => { r.dataset.skin = s; });
        const c = cfg(), rp = c.radio || {};
        const tools = $('lvTools'); if (tools) tools.hidden = !c.visitor_choice;
        const pick = $('lvVizPick'); if (pick) pick.disabled = !c.visitor_choice;
        [['lvLeds', 'leds'], ['lvLast', 'heard'], ['lvBot', 'info'], ['lvToday', 'today']].forEach(([id, k]) => { const el = $(id); if (el) el.hidden = rp[k] === false; });
        const v = vizList().find(x => x[0] === vizNow());
        if (pick && v) { pick.textContent = `${T(v[1]).toUpperCase()}${c.visitor_choice ? ' ▾' : ''}`; pick.title = T(v[2]); }
    }

    // ------------------------------------------------------------------ the blocks that this file draws
    const SCREWS = '<i class="rd-screw tl"></i><i class="rd-screw tr"></i><i class="rd-screw bl"></i><i class="rd-screw br"></i>';
    function build() {
        if (L.built || !$('lvGrid')) return;
        L.built = true;
        $('lvRadioBlk').innerHTML = `<div class="n8r" id="lvRadio" data-skin="n8">${SCREWS}
            <div class="radio-bar">
                <div class="radio-brand"><span class="radio-badge">N8</span><span class="radio-model" id="lvModel">DMR server</span></div>
                <div class="leds" id="lvLeds" role="status">
                    <span class="led" id="lvLedRx" title="Calls from local repeaters, hotspots and apps"><i></i>RX</span>
                    <span class="led" id="lvLedNet" title="Calls from OpenBridge trunks and links"><i></i>NET</span>
                    <span class="led" id="lvLedDmr" title="Dashboard connected to the DMR server"><i></i>DMR</span>
                    <span class="led" id="lvLedObp" title="OpenBridge trunks"><i></i>OBP</span>
                    <span class="led" id="lvLedWeb" title="Live data in this browser"><i></i>LIVE</span>
                    <span class="rd-tools" id="lvTools"><button type="button" class="rd-tool" id="lvSkinPick" title="Design of the radio">🎨</button></span>
                </div>
            </div>
            <div class="lcd">
                <div class="lcd-top"><span class="lcd-call" id="lvTitle" translate="no">–</span><span id="lvConn"></span><span id="lvLink"></span><span class="lcd-clock seg7" id="lvClock">--:--:--</span></div>
                <div class="lcd-slots" id="lvSlots"></div>
                <div class="lcd-last" id="lvLast"></div>
                <div class="lcd-bot" id="lvBot"></div>
            </div>
            <div class="rd-stat" id="lvToday"></div>
        </div>`;
        $('lvVizBlk').innerHTML = `<div class="n8r" id="lvVizR" data-skin="n8">${SCREWS}
            <div class="lcd lcd-chart">
                <div class="lcd-top"><button type="button" class="viz-pick" id="lvVizPick">WATERFALL ▾</button><span class="lv-legend" id="lvVizLegend"></span><span class="lcd-clock" id="lvVizNow">–</span></div>
                <div class="lv-chart" id="lvChart"></div>
            </div>
        </div>`;
        $('lvStationsBlk').innerHTML = `<div class="lv-head"><span class="lv-t">👥 <span>Stations</span> <b id="lvStCount"></b></span>
                <span class="lv-seg" id="lvStFilter"><button type="button" data-v="all" class="active">All</button><button type="button" data-v="rf" title="Local: repeaters, hotspots, apps">📻</button><button type="button" data-v="net" title="Network: OpenBridge and links">🌐</button></span></div>
            <div class="d-tgs" id="lvTgs"></div>
            <div class="lv-body"><div class="st-list" id="lvStList"></div></div>`;
        $('lvLinkedBlk').innerHTML = `<div class="lv-head"><span class="lv-t">📡 <span>Connected</span> <b id="lvLkCount"></b></span>
                <span class="lv-seg" id="lvLkFilter"><button type="button" data-v="all" class="active">All</button><button type="button" data-v="bridge" title="Bridges">↔️</button><button type="button" data-v="repeater" title="Repeaters">📶</button><button type="button" data-v="hotspot" title="Hotspots">📱</button><button type="button" data-v="app" title="Apps">📲</button></span></div>
            <div class="lv-body"><div class="lk-list" id="lvLkList"></div></div>`;
        $('lvEventsBlk').innerHTML = `<div class="lv-head"><span class="lv-t">💬 <span>Events</span></span>
                <button type="button" class="lv-btn" id="lvEvClear" title="Clear the list">🗑️</button></div>
            <div class="lv-head" style="padding-top:0"><span class="lv-seg" id="lvEvFilter"><button type="button" data-v="all" class="active">All</button><button type="button" data-v="rf">📻 Local</button><button type="button" data-v="net">🌐 Network</button><button type="button" data-v="sys">⚙️ System</button></span></div>
            <div class="lv-body"><div class="ev-list" id="lvEvList"></div></div>`;

        $('lvSkinPick').addEventListener('click', e => { e.stopPropagation(); pop(e.currentTarget,
            `<div class="dp-h">🎨 ${esc(T('Design of the radio'))}</div><div class="dp-grid">${menuItems(skins(), skinNow(), skinPreview)}</div>
             <div class="dp-f">${esc(T('Saved in this browser. The admin sets the default under Admin → Live view.'))}</div>`, v => setPref('skin', v)); });
        $('lvVizPick').addEventListener('click', e => { e.stopPropagation(); if (!cfg().visitor_choice) return; pop(e.currentTarget,
            `<div class="dp-h">📊 ${esc(T('Display'))}</div><div class="dp-list">${menuItems(vizList(), vizNow(), id => `<span class="vz-ic">${VIZ_IC[id] || '📊'}</span>`)}</div>`, v => setPref('viz', v)); });
        $('lvStFilter').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; L.stFilter = b.dataset.v; segActive('lvStFilter', b); renderStations(); });
        $('lvTgs').addEventListener('click', e => { const b = e.target.closest('[data-tg]'); if (!b) return; L.stTg = b.dataset.tg || null; renderStations(); });
        $('lvLkFilter').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; L.lkFilter = b.dataset.v; segActive('lvLkFilter', b); renderLinked(); });
        $('lvEvFilter').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; L.evFilter = b.dataset.v; segActive('lvEvFilter', b); renderEvents(); });
        $('lvEvClear').addEventListener('click', () => { L.ev = []; renderEvents(); });
        if (window.ResizeObserver) new ResizeObserver(() => drawViz()).observe($('lvChart'));
        demoHistory();
        setInterval(tick, 1000);
        setInterval(fallTick, 500);
    }
    function segActive(id, b) { document.querySelectorAll(`#${id} button`).forEach(x => x.classList.toggle('active', x === b)); }

    // ------------------------------------------------------------------ pop-up menus with previews (like the hotspot)
    const VIZ_IC = { fall: '🌊', curve: '〰️', tgs: '📊', recent: '⏱️' };
    function skinPreview(id) {
        return `<span class="sk-prev" data-skin="${esc(id)}"><span class="sk-bar"><span class="radio-badge">N8</span><i></i><i></i><i></i></span>
            <span class="sk-lcd"><b class="seg7">DL1ABC</b><em class="seg7">0:17</em><span class="sk-line"></span></span></span>`;
    }
    function menuItems(list, cur, prev) {
        return list.map(([id, name, note]) => `<button type="button" class="dp-item ${id === cur ? 'active' : ''}" data-v="${esc(id)}">
            ${prev(id)}<span class="dp-txt"><b>${esc(T(name))}</b><small>${esc(T(note))}</small></span></button>`).join('');
    }
    function pop(anchor, html, done) {
        popClose();
        const p = document.createElement('div');
        p.className = 'lv-pop'; p.id = 'lvPop'; p.innerHTML = html;
        document.body.appendChild(p);
        const a = anchor.getBoundingClientRect(), w = p.offsetWidth, h = p.offsetHeight;
        p.style.left = Math.max(8, Math.min(innerWidth - w - 8, a.left + a.width / 2 - w / 2)) + scrollX + 'px';
        p.style.top = (a.bottom + h + 8 < innerHeight ? a.bottom + 6 : Math.max(8, a.top - h - 6)) + scrollY + 'px';
        p.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) { done(b.dataset.v); popClose(); } });
        setTimeout(() => document.addEventListener('click', popOutside, true), 0);
        const first = p.querySelector('.active') || p.querySelector('[data-v]'); if (first) first.focus();
    }
    function popOutside(e) { const p = $('lvPop'); if (p && !p.contains(e.target)) popClose(); }
    function popClose() { const p = $('lvPop'); if (p) p.remove(); document.removeEventListener('click', popOutside, true); }
    addEventListener('keydown', e => { if (e.key === 'Escape') popClose(); });

    // ------------------------------------------------------------------ data helpers
    function list(v) { return Array.isArray(v) ? v : Object.values(v || {}); }
    function repList() { return list(state.repeaters); }
    function obps() { return list(state.openbridges); }
    function lhList() { return Array.isArray(state.last_heard) ? state.last_heard : []; }
    function isNet(o) { return o.connection_type === 'openbridge' || o.connection_type === 'outbound'; }
    function lhNet(u) { return u.connection_type ? isNet(u) : u.source_repeater_id == null; }
    function srcName(s) {
        if (isNet(s)) return s.connection_name || 'Network';
        const r = repList().find(x => x.repeater_id === s.repeater_id);
        return r && r.callsign ? r.callsign : String(s.repeater_id || '');
    }
    function lhSource(u) { return String(u.source_name || '').replace(/\s*\(\d+\)$/, '') || '–'; }
    function lhById(id) { return lhList().find(u => u.radio_id === id); }
    function calls() {
        const act = list(state.streams).filter(s => s && s.status === 'active');
        return act.filter(s => !s.is_assumed).map(s => ({
            ...s, net: isNet(s), src: srcName(s),
            fan: act.filter(x => x.is_assumed && x.src_id === s.src_id && x.dst_id === s.dst_id).length,
        })).sort((a, b) => (a.start_time || 0) - (b.start_time || 0));
    }
    function dmrUp() { const el = $('hblinkStatus'); return !!(el && el.classList.contains('connected')); }
    function webUp() { const el = $('wsStatus'); return !!(el && el.classList.contains('connected')); }
    function mmss(sec) { sec = Math.max(0, Math.round(sec)); const m = Math.floor(sec / 60); return `${m}:${String(sec % 60).padStart(2, '0')}`; }
    function hhmm(ts) { return new Date(ts * 1000).toLocaleTimeString(N8Kit.locale(), { hour: '2-digit', minute: '2-digit' }); }
    function tgTxt(dst, group) { return group ? `TG ${dst}` : `→ ${dst}`; }
    function fridTag(f) { return f ? '<span class="frid-tag" title="Registered at FreeRadioID.net">FRID</span>' : ''; }
    function version() { const m = (($('footerVersion') || {}).textContent || '').match(/v\d+\.\d+\.\d+/); return m ? m[0] : ''; }

    // ------------------------------------------------------------------ update (called by dashboard.html whenever state changes)
    function update() {
        if (L.raf) return;
        L.raf = requestAnimationFrame(() => {
            L.raf = 0;
            if (!L.built) return;
            syncEvents();
            renderRadio(); renderStations(); renderLinked(); renderEvents();
            if (vizNow() === 'curve' || vizNow() === 'recent') drawViz();
        });
    }

    // ------------------------------------------------------------------ 📻 the radio
    function renderRadio() {
        const c = cfg(), title = (state.config && (state.config.server_name || state.config.dashboard_title)) || location.hostname;
        $('lvModel').innerHTML = `<span>DMR server</span> · <span translate="no">${esc((state.config && state.config.dashboard_title) || 'HBlink4')}</span>`;
        $('lvTitle').textContent = title;
        const reps = repList().filter(r => r.status === 'connected' || !r.status), outs = list(state.outbounds).filter(o => o.status === 'connected');
        const ob = obps(), obUp = ob.filter(o => typeof obpLink === 'function' ? obpLink(o).up : o.status === 'connected').length;
        $('lvConn').innerHTML = `🔌 <b>${reps.length + outs.length + obUp}</b> <span>connected</span>`;
        const up = dmrUp();
        $('lvLink').innerHTML = `<span class="lcd-st ${up ? 'ok' : 'bad'}">${up ? 'online' : 'offline'}</span>`;
        // LEDs
        const C = calls(), rf = C.filter(x => !x.net).length, net = C.filter(x => x.net).length;
        led('lvLedRx', rf ? 'on m pulse' : '');
        led('lvLedNet', net ? 'on r pulse' : '');
        led('lvLedDmr', up ? 'on g' : 'on r');
        led('lvLedObp', !ob.length ? '' : obUp === ob.length ? 'on b' : obUp ? 'on a' : 'on r');
        led('lvLedWeb', webUp() || isDemo() ? 'on g' : '');
        // running calls – one row each, like the time slots of the hotspot
        const el = $('lvSlots');
        if (!C.length) {
            const last = lhList().filter(u => !u.active).sort((a, b) => (b.last_heard || 0) - (a.last_heard || 0))[0];
            el.innerHTML = `<div class="lcd-slot idle"><div class="ts">—<span class="dir">IDLE</span></div><div class="lcd-idle"><b>${up ? 'Quiet' : 'DMR server offline'}</b>${last
                ? `<span><span>Last</span>: <b translate="no">${esc(last.talker_alias || last.callsign || last.radio_id)}</b> ${esc(tgTxt(last.talkgroup, last.call_type !== 'private'))} · ${esc(agoText(last.last_heard))}</span>` : `<span>Nothing heard yet.</span>`}</div></div>`;
        } else {
            const max = L.cls === 'portrait' ? 3 : 6;
            el.innerHTML = C.slice(0, max).map(slotRow).join('') + (C.length > max ? `<div class="lcd-slot more">+ ${C.length - max} <span>more</span></div>` : '');
        }
        // last heard as one line
        const done = lhList().filter(u => !u.active).sort((a, b) => (b.last_heard || 0) - (a.last_heard || 0)).slice(0, 6);
        $('lvLast').innerHTML = done.length ? `<b>LAST</b>` + done.map(u => `<span>${hhmm(u.last_heard)} <em translate="no" data-click="showIdDetails" data-args="[${Number(u.radio_id) || 0}]">${esc(u.callsign || u.talker_alias || u.radio_id)}</em>${u.duration ? ' ' + mmss(u.duration) : ''}</span>`).join('') : '';
        // info line
        const ver = version();
        $('lvBot').innerHTML = [`<span>📶 ${repList().length} <span>stations logged in</span></span>`,
            ob.length ? `<span>↔️ OpenBridge ${obUp}/${ob.length}</span>` : '',
            list(state.outbounds).length ? `<span>🔗 ${outs.length}/${list(state.outbounds).length} <span>links</span></span>` : '',
            ver ? `<span translate="no">HBlink4-FreeRadioID ${esc(ver)}</span>` : ''].filter(Boolean).join('');
        // today
        const st = state.stats || {}, today = new Date().toDateString();
        const heardToday = lhList().filter(u => new Date((u.last_heard || 0) * 1000).toDateString() === today).length;
        const ot = state.obpToday ? Object.values(state.obpToday).reduce((a, o) => ({ rx: a.rx + (o.rx || 0), tx: a.tx + (o.tx || 0) }), { rx: 0, tx: 0 }) : null;
        $('lvToday').innerHTML = `<span class="rs-t">📈 <span>Today</span></span>
            <span class="rs"><small>Calls</small><b>${(st.total_calls_today || 0).toLocaleString(N8Kit.locale())}</b></span>
            <span class="rs"><small>Airtime</small><b>${esc(formatDuration(st.total_duration_today || 0))}</b></span>
            <span class="rs"><small>Forwarded</small><b>${(st.retransmitted_calls || 0).toLocaleString(N8Kit.locale())}</b></span>
            <span class="rs"><small>Stations</small><b>${heardToday}</b></span>
            ${ot && (ot.rx || ot.tx) ? `<span class="rs"><small>OpenBridge</small><b>⬇${ot.rx} ⬆${ot.tx}</b></span>` : ''}`;
        tick();
    }
    function led(id, cls) { const el = $(id); if (el) el.className = 'led ' + cls; }
    function isDemo() { return new URLSearchParams(location.search).has('demo'); }
    function slotRow(c) {
        const id = Number(c.src_id), u = lhById(id) || {};
        const cs = c.callsign || u.callsign || '', ta = c.talker_alias || u.talker_alias || '';
        const group = c.call_type !== 'private';
        return `<div class="lcd-slot on ${c.net ? 'net' : 'rf'}">
            <div class="ts">TS${esc(c.slot)}<span class="dir">${c.net ? '◆ NET' : '▼ RX'}</span></div>
            <div class="lcd-who" role="button" tabindex="0" data-click="showIdDetails" data-enter="showIdDetails" data-args="[${Number(id) || 0}]">${avatarHtml(id, cs || ta, 42)}
                <div class="lcd-id"><div class="lcd-callsign" translate="no">${roleBadge(id)}${esc(cs || ta || id)}${fridTag(u.frid)}</div>
                <div class="lcd-name" translate="no">${ta && ta !== cs ? '💬 ' + esc(ta) : esc(id)}</div></div></div>
            <div class="lcd-tg" translate="no"><b>${esc(tgTxt(c.dst_id, group))}</b><span>${esc(group ? tgName(c.dst_id) : '')}</span></div>
            <div class="lcd-sig"><span>${c.net ? '🌐' : '📻'} <b translate="no">${esc(c.src)}</b></span>${c.fan ? `<span>→ <b>${c.fan}</b> <span>${c.fan === 1 ? 'destination' : 'destinations'}</span></span>` : ''}</div>
            <div class="timer seg7" data-lv-start="${Number(c.start_time) || 0}">${mmss(nowS() - (c.start_time || nowS()))}</div></div>`;
    }
    function tick() {
        const cl = $('lvClock'); if (cl) cl.textContent = new Date().toLocaleTimeString(N8Kit.locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        document.querySelectorAll('#lvSlots [data-lv-start]').forEach(el => { const s = Number(el.dataset.lvStart); if (s) el.textContent = mmss(nowS() - s); });
        if (L.built) { const C = calls(); L.curve.push({ t: nowS(), rf: C.filter(x => !x.net).length, net: C.filter(x => x.net).length }); if (L.curve.length > 300) L.curve.shift();
            if (vizNow() === 'curve') drawViz(); }
    }

    // ------------------------------------------------------------------ 📊 the display
    function demoHistory() {
        if (!isDemo() || L.fall.length) return;
        for (let i = 0; i < 240; i++) {
            const t = i / 2, a = (t % 37) < 14, b = (t % 53) > 30 && (t % 53) < 44, c = (t % 29) < 9 && t > 60;
            L.fall.push({ s1: { rf: a && t > 8 ? 1 : 0, net: c ? 1 : 0 }, s2: { rf: 0, net: b || t < 9 ? 1 : 0 } });
        }
        for (let i = 0; i < 300; i++) {
            const t = 300 - i, rf = ((t % 41) < 15 ? 1 : 0) + ((t % 97) < 20 ? 1 : 0), net = ((t % 61) < 25 ? 1 : 0) + ((t % 23) < 4 ? 1 : 0);
            L.curve.push({ t: nowS() - t, rf, net });
        }
    }
    function fallTick() {
        const row = { s1: { rf: 0, net: 0 }, s2: { rf: 0, net: 0 } };
        for (const c of calls()) { const s = row['s' + c.slot]; if (s) s[c.net ? 'net' : 'rf']++; }
        L.fall.unshift(row);
        if (L.fall.length > 240) L.fall.length = 240;
        if (vizNow() === 'fall' && !document.hidden) drawViz();
    }
    function chartBox(el) { return [Math.max(120, el.clientWidth), Math.max(50, el.clientHeight)]; }
    function svg(W, H, inner) { return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${inner}</svg>`; }
    function drawViz() {
        const el = $('lvChart'), blk = $('lvVizBlk');
        if (!el || !blk || blk.hidden || !el.offsetParent) return;
        const v = vizNow(), leg = $('lvVizLegend'), now = $('lvVizNow');
        leg.innerHTML = v === 'tgs' ? '' : `<span><i class="rf"></i><span>Local</span></span><span><i class="net"></i><span>Network</span></span>`;
        if (v !== 'fall') { const cv = el.querySelector('canvas.fall'); if (cv) el.innerHTML = ''; }
        if (v === 'fall') return drawFall(el, now);
        if (v === 'curve') return drawCurve(el, now);
        if (v === 'tgs') return drawTgs(el, now);
        return drawRecent(el, now);
    }
    function drawFall(el, now) {
        let cv = el.querySelector('canvas.fall');
        if (!cv) { el.innerHTML = `<canvas class="fall"></canvas><div class="fall-lbl"><span>TS1</span><span>TS2</span></div><div class="fall-t">2 min</div>`; cv = el.querySelector('canvas.fall'); }
        const dpr = Math.min(2, devicePixelRatio || 1), [W, H] = chartBox(el);
        if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
        const g = cv.getContext('2d'), cs = getComputedStyle($('lvVizR'));
        const rx = cs.getPropertyValue('--rx').trim() || '#ff2dd1', tx = cs.getPropertyValue('--tx').trim() || '#ff453a', line = cs.getPropertyValue('--lcd-line').trim() || 'rgba(90,200,250,.2)';
        g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
        const lblH = 16, plotH = H - lblH, rowH = plotH / 240, colW = W / 2;
        L.fall.forEach((r, i) => {
            [r.s1, r.s2].forEach((s, k) => {
                const n = s.rf + s.net; if (!n) return;
                const x = k * colW + 6, w = colW - 12, both = s.rf && s.net;
                g.globalAlpha = Math.min(1, 0.55 + 0.2 * (n - 1)) * (1 - i / 300);
                if (both) { g.fillStyle = rx; g.fillRect(x, i * rowH, w / 2, Math.ceil(rowH)); g.fillStyle = tx; g.fillRect(x + w / 2, i * rowH, w / 2, Math.ceil(rowH)); }
                else { g.fillStyle = s.rf ? rx : tx; g.fillRect(x, i * rowH, w, Math.ceil(rowH)); }
            });
        });
        g.globalAlpha = 1; g.strokeStyle = line; g.setLineDash([3, 4]); g.beginPath(); g.moveTo(W / 2, 0); g.lineTo(W / 2, plotH); g.stroke(); g.setLineDash([]);
        const r0 = L.fall[0] || { s1: { rf: 0, net: 0 }, s2: { rf: 0, net: 0 } };
        const live = r0.s1.rf + r0.s1.net + r0.s2.rf + r0.s2.net;
        now.textContent = live ? `● ${live}` : '–';
    }
    function drawCurve(el, now) {
        const [W, H] = chartBox(el), pts = L.curve, n = 300;
        const max = Math.max(2, ...pts.map(p => p.rf + p.net));
        const x = i => (n - pts.length + i) / (n - 1) * W, y = v => H - 4 - v / max * (H - 18);
        let grid = '';
        for (let v = 1; v <= max; v++) if (max <= 6 || v % Math.ceil(max / 5) === 0) grid += `<line x1="0" x2="${W}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="lv-grid-l"/><text x="3" y="${(y(v) - 3).toFixed(1)}" class="lv-ax">${v}</text>`;
        for (let m = 1; m < 5; m++) grid += `<line x1="${(W * m / 5).toFixed(1)}" x2="${(W * m / 5).toFixed(1)}" y1="0" y2="${H}" class="lv-grid-l"/>`;
        if (pts.length < 2) { el.innerHTML = svg(W, H, grid) + `<div class="lv-cmsg">${esc(T('Collecting – one point per second …'))}</div>`; now.textContent = '–'; return; }
        const path = f => pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(f(p)).toFixed(1)}`).join(' ');
        const areaOf = (top, bot) => `${pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(top(p)).toFixed(1)}`).join(' ')} ${pts.map((p, i) => [i, p]).reverse().map(([i, p]) => `L${x(i).toFixed(1)},${y(bot(p)).toFixed(1)}`).join(' ')} Z`;
        el.innerHTML = svg(W, H, `${grid}<path d="${areaOf(p => p.rf + p.net, p => p.rf)}" class="lv-area net"/><path d="${areaOf(p => p.rf, () => 0)}" class="lv-area rf"/>
            <path d="${path(p => p.rf + p.net)}" class="lv-line net"/><path d="${path(p => p.rf)}" class="lv-line rf"/>`)
            + `<div class="fall-t">5 min</div>`;
        const last = pts[pts.length - 1];
        now.textContent = last.rf + last.net ? `● ${last.rf + last.net}` : '–';
    }
    async function loadTgs() {
        if (Date.now() - L.tgsAt < 60000) return;
        L.tgsAt = Date.now();
        try {
            if (isDemo() && typeof demoTgStats === 'function') { L.tgs = demoTgStats('today'); }
            else {
                const r = await fetch('/api/stats/talkgroups?range=today', { credentials: 'same-origin' });
                if (!r.ok) { L.tgs = null; L.tgsErr = r.status === 401 ? 'Talkgroup statistics only after login' : 'Talkgroup statistics are switched off'; }
                else { L.tgs = await r.json(); L.tgsErr = ''; }
            }
        } catch (e) { L.tgsErr = 'Talkgroup statistics not reachable'; }
        if (vizNow() === 'tgs') drawViz();
    }
    function drawTgs(el, now) {
        loadTgs();
        const [W, H] = chartBox(el);
        if (!L.tgs) { el.innerHTML = `<div class="lv-cmsg">${esc(T(L.tgsErr || 'Loading …'))}</div>`; now.textContent = '–'; return; }
        const rowH = 24, n = Math.max(1, Math.min(12, Math.floor(H / rowH)));
        const rows = [...(L.tgs.talkgroups || [])].filter(r => r.tg != null).sort((a, b) => b.duration - a.duration).slice(0, n);
        if (!rows.length) { el.innerHTML = `<div class="lv-cmsg">${esc(T('No group calls today yet.'))}</div>`; now.textContent = '–'; return; }
        const max = rows[0].duration || 1, labW = Math.min(190, Math.max(90, W * 0.36)), valW = 58, barW = W - labW - valW;
        let s = '';
        rows.forEach((r, i) => {
            const y = i * rowH, w = Math.max(3, r.duration / max * barW);
            const room = Math.floor((labW - 14 - String(r.tg).length * 8) / 7);
            const nm = r.name && room >= 3 ? (r.name.length > room ? r.name.slice(0, room - 1) + '…' : r.name) : '';
            s += `<text x="0" y="${y + rowH / 2 + 4}" class="lv-lbl">${esc(r.tg)}${nm ? `<tspan dx="6">${esc(nm)}</tspan>` : ''}</text>
                <rect x="${labW}" y="${y + 6}" width="${w.toFixed(1)}" height="${rowH - 12}" rx="3" class="lv-bar"><title>TG ${esc(r.tg)} ${esc(r.name || '')} · ${esc(formatDuration(r.duration))} · ${r.calls}</title></rect>
                <text x="${W}" y="${y + rowH / 2 + 4}" class="lv-val">${esc(fmtShort(r.duration))}</text>`;
        });
        el.innerHTML = `<svg viewBox="0 0 ${W} ${rows.length * rowH}" style="height:${rows.length * rowH}px;bottom:auto">${s}</svg>`;
        now.textContent = `${(L.tgs.talkgroups || []).length} TG`;
    }
    function fmtShort(sec) { sec = Math.round(sec || 0); if (sec < 3600) return mmss(sec); return `${Math.floor(sec / 3600)}:${String(Math.floor(sec % 3600 / 60)).padStart(2, '0')} h`; }
    function drawRecent(el, now) {
        const [W, H] = chartBox(el);
        const n = Math.max(4, Math.min(30, Math.floor(W / 22)));
        const rows = lhList().filter(u => !u.active && u.duration).sort((a, b) => (a.last_heard || 0) - (b.last_heard || 0)).slice(-n);
        if (!rows.length) { el.innerHTML = `<div class="lv-cmsg">${esc(T('The calls of the last minutes appear here.'))}</div>`; now.textContent = '–'; return; }
        const max = Math.max(10, ...rows.map(r => r.duration)), slot = W / n, bw = Math.max(4, slot * 0.62), top = 14;
        let s = `<line x1="0" x2="${W}" y1="${top}" y2="${top}" class="lv-grid-l"/><text x="3" y="${top - 3}" class="lv-ax">${Math.round(max)} s</text>`;
        rows.forEach((r, i) => {
            const h = Math.max(3, r.duration / max * (H - top - 4)), x = (n - rows.length + i) * slot + (slot - bw) / 2;
            s += `<rect x="${x.toFixed(1)}" y="${(H - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" class="lv-bar ${lhNet(r) ? 'net' : 'rf'}"><title>${esc(r.callsign || r.radio_id)} · ${esc(tgTxt(r.talkgroup, r.call_type !== 'private'))} · ${r.duration.toFixed(1)} s</title></rect>`;
        });
        el.innerHTML = svg(W, H, s);
        const avg = rows.reduce((a, r) => a + r.duration, 0) / rows.length;
        now.textContent = `Ø ${avg.toFixed(1)} s`;
    }

    // ------------------------------------------------------------------ 👥 stations (like the client's station list)
    function renderStations() {
        const el = $('lvStList'); if (!el) return;
        const all = lhList();
        const tgs = new Map();
        for (const u of all) if (u.call_type !== 'private') tgs.set(String(u.talkgroup), (tgs.get(String(u.talkgroup)) || 0) + 1);
        if (L.stTg != null && !tgs.has(L.stTg)) L.stTg = null;
        const top = [...tgs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
        const chips = top.length > 1 ? `<button type="button" class="tgc ${L.stTg == null ? 'active' : ''}" data-tg="">All</button>` + top.map(([tg, n]) =>
            `<button type="button" class="tgc ${L.stTg === tg ? 'active' : ''}" data-tg="${esc(tg)}" title="${esc(tgName(tg) || 'TG ' + tg)}" translate="no"><b>TG ${esc(tg)}</b>${tgName(tg) ? `<span>${esc(tgName(tg))}</span>` : ''}<em>${n}</em></button>`).join('') : '';
        const tgEl = $('lvTgs'); if (tgEl.dataset.html !== chips) { tgEl.dataset.html = chips; tgEl.innerHTML = chips; }
        const rows = all.filter(u => (L.stFilter === 'all' || (L.stFilter === 'net') === lhNet(u)) && (L.stTg == null || (u.call_type !== 'private' && String(u.talkgroup) === L.stTg)))
            .sort((a, b) => (!!b.active - !!a.active) || (b.last_heard || 0) - (a.last_heard || 0));
        $('lvStCount').textContent = rows.length || '';
        if (!rows.length) { el.innerHTML = `<div class="lv-empty">${all.length ? 'No station for this filter.' : 'Nothing heard yet.'}</div>`; return; }
        el.innerHTML = rows.map(u => {
            const id = Number(u.radio_id), net = lhNet(u), on = !!u.active, cs = u.callsign || '', ta = u.talker_alias || '';
            const tg = u.call_type === 'private' ? `→ ${u.talkgroup}` : `TG ${u.talkgroup}${tgName(u.talkgroup) ? ' ' + tgName(u.talkgroup) : ''}`;
            return `<div class="st-row ${on ? 'on ' + (net ? 'net' : 'rf') : ''}" role="button" tabindex="0" data-click="showIdDetails" data-enter="showIdDetails" data-args="[${Number(id) || 0}]">
                ${avatarHtml(id, cs || ta, 32)}<span class="st-dot ${on ? 'live' : net ? 'net' : 'rf'}"></span>
                <div class="st-main"><div class="st-l1">${roleBadge(id)}<b translate="no">${esc(cs || ta || id)}</b>${fridTag(u.frid)}<small translate="no">${esc(ta && ta !== cs ? ta : '')}</small></div>
                    <div class="st-l2" translate="no">${esc(tg)}</div>
                    <div class="st-l3" translate="no">via ${esc(lhSource(u))} · TS${esc(u.slot)}</div></div>
                <span class="st-r"><span title="${net ? 'Network' : 'Local'}">${on ? '<i class="eq"><i></i><i></i><i></i></i>' : net ? '🌐' : '📻'}</span>
                    <small>${on ? '<span class="st-live">on air</span>' : esc(hhmm(u.last_heard || 0))}</small></span></div>`;
        }).join('');
    }

    // ------------------------------------------------------------------ 📡 connected stations, sorted: bridges, repeaters, hotspots, apps (then the rest)
    const LK_GROUPS = [
        ['bridge', '↔️', 'Bridges'], ['repeater', '📶', 'Repeaters'], ['hotspot', '📱', 'Hotspots'], ['app', '📲', 'Apps'], ['other', '❔', 'Other'],
    ];
    function obpUpOf(o) { return typeof window.obpLink === 'function' ? window.obpLink(o).up : o.status === 'connected'; }
    function upSince(ts) {
        const s = Math.max(0, nowS() - (Number(ts) || 0)); if (!ts) return '';
        const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
        return d ? `${d} d ${h} h` : h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
    }
    function tgLine(r) {
        const a = Array.isArray(r.slot1_talkgroups) ? r.slot1_talkgroups : null, b = Array.isArray(r.slot2_talkgroups) ? r.slot2_talkgroups : null;
        const f = v => v.length > 4 ? v.slice(0, 4).join(', ') + ' …' : v.join(', ');
        return a || b ? [a && a.length ? `TS1 ${f(a)}` : '', b && b.length ? `TS2 ${f(b)}` : ''].filter(Boolean).join(' · ') : '';
    }
    function linkedItems() {
        const act = list(state.streams).filter(s => s && s.status === 'active');
        const items = [];
        for (const o of obps()) if (obpUpOf(o)) items.push({ g: 'bridge', name: o.connection_name, l2: o.description || o.protocol || 'OpenBridge',
            l3: o.all_talkgroups ? 'All talkgroups' : '', since: o.connected_at, on: act.some(s => s.connection_type === 'openbridge' && s.connection_name === o.connection_name), kind: 'OpenBridge' });
        for (const o of list(state.outbounds)) if (o.status === 'connected') items.push({ g: 'bridge', name: o.connection_name, l2: T('Outbound link'), l3: tgLine(o),
            since: o.connected_at, on: act.some(s => s.connection_type === 'outbound' && s.connection_name === o.connection_name), kind: 'Link' });
        for (const r of repList()) {
            if (r.status !== 'connected') continue;
            const t = r.connection_type, g = t === 'network' ? 'bridge' : ['repeater', 'hotspot', 'app'].includes(t) ? t : 'other';
            const place = [r.location, r.package_id].filter(Boolean).join(' · ');
            items.push({ g, id: Number(r.repeater_id) || 0, name: r.callsign || String(r.repeater_id), l2: place, l3: tgLine(r), since: r.connected_at,
                on: act.some(s => Number(s.repeater_id) === Number(r.repeater_id) && !s.is_assumed), rx: act.some(s => Number(s.repeater_id) === Number(r.repeater_id)),
                frid: r.auth_method === 'freeradioid', kind: t === 'network' ? 'Network' : '' });
        }
        const order = LK_GROUPS.map(x => x[0]);
        return items.sort((a, b) => (order.indexOf(a.g) - order.indexOf(b.g)) || String(a.name).localeCompare(String(b.name)));
    }
    function renderLinked() {
        const el = $('lvLkList'); if (!el) return;
        const all = linkedItems();
        const rows = all.filter(x => !L.lkFilter || L.lkFilter === 'all' || x.g === L.lkFilter);
        $('lvLkCount').textContent = all.length || '';
        if (!rows.length) { el.innerHTML = `<div class="lv-empty">${all.length ? 'No station for this filter.' : 'Nothing connected.'}</div>`; return; }
        let html = '';
        for (const [g, ic, name] of LK_GROUPS) {
            const part = rows.filter(x => x.g === g); if (!part.length) continue;
            html += `<div class="lk-h lk-${g}"><span>${ic}</span> <span>${esc(T(name))}</span> <b>${part.length}</b></div>`;
            html += part.map(x => {
                const click = x.id ? `role="button" tabindex="0" data-click="showRepeaterDetails" data-enter="showRepeaterDetails" data-args="[${x.id}]"`
                    : `role="button" tabindex="0" data-click="showTab" data-enter="showTab" data-args='["openbridge"]'`;
                return `<div class="lk-row lk-${g} ${x.on ? 'on' : x.rx ? 'rx' : ''}" ${click}>
                    <span class="lk-ic">${ic}</span>
                    <div class="st-main"><div class="st-l1">${x.id ? roleBadge(x.id) : ''}<b translate="no">${esc(x.name)}</b>${fridTag(x.frid)}${x.kind ? `<small>${esc(T(x.kind))}</small>` : ''}</div>
                        ${x.l2 ? `<div class="st-l2" translate="no">${esc(x.l2)}</div>` : ''}${x.l3 ? `<div class="st-l3" translate="no">${esc(T(x.l3))}</div>` : ''}</div>
                    <span class="st-r">${x.on || x.rx ? '<i class="eq"><i></i><i></i><i></i></i>' : ''}<small title="${esc(T('connected for'))}">${esc(upSince(x.since))}</small></span></div>`;
            }).join('');
        }
        el.innerHTML = html;
    }

    // ------------------------------------------------------------------ 💬 events (like the client's chat): one bubble per call, system notes in between
    function evAdd(e) { L.ev.unshift(e); if (L.ev.length > 150) L.ev.length = 150; }
    function sysNote(text, level, name, ts) { evAdd({ kind: 'sys', ts: ts || nowS(), text, level: level || 'info', name: name || '' }); }
    function syncEvents() {
        const lh = lhList();
        if (!L.evSeeded) {
            if (!lh.length && !(state.events || []).length) return;
            L.evSeeded = true;
            [...lh].sort((a, b) => (a.last_heard || 0) - (b.last_heard || 0)).forEach(u => evAdd(callEv(u)));
        } else {
            for (const u of lh) {
                const ev = L.ev.find(e => e.kind === 'call' && e.radio_id === u.radio_id);
                if (u.active) {
                    if (!ev || !ev.live) evAdd(callEv(u));
                    else Object.assign(ev, { callsign: u.callsign, talker_alias: u.talker_alias, talkgroup: u.talkgroup, frid: u.frid });
                } else if (ev && ev.live) {
                    Object.assign(ev, { live: false, end: u.last_heard, duration: u.duration != null ? u.duration : Math.max(0, (u.last_heard || 0) - ev.ts), talker_alias: u.talker_alias || ev.talker_alias });
                } else if (!ev || (u.last_heard || 0) > (ev.end || ev.ts) + 2) {
                    evAdd(callEv(u));
                }
            }
        }
        // systems that connect or drop (from the server's event log)
        for (const e of state.events || []) {
            const k = `${e.type}:${e.timestamp}:${JSON.stringify(e.data || {}).length}`;
            if (L.sysSeen.has(k)) continue;
            L.sysSeen.add(k);
            const m = /^(repeater|outbound|openbridge)_(connected|disconnected)$/.exec(e.type || '');
            if (!m) continue;
            const d = e.data || {}, name = d.callsign || d.connection_name || d.radio_id || d.repeater_id || '?';
            sysNote(m[2] === 'connected' ? 'connected' : 'disconnected', m[2] === 'connected' ? 'ok' : 'warn', String(name), e.timestamp);
        }
        L.ev.sort((a, b) => (b.live - a.live) || (b.ts - a.ts));
        const up = dmrUp();
        if (L.dmrUp !== null && up !== L.dmrUp) sysNote(up ? 'Connected to the DMR server' : 'Connection to the DMR server lost', up ? 'ok' : 'bad');
        L.dmrUp = up;
    }
    function callEv(u) {
        const dur = u.active ? 0 : (u.duration || 0);
        return { kind: 'call', radio_id: u.radio_id, callsign: u.callsign, talker_alias: u.talker_alias, talkgroup: u.talkgroup, call_type: u.call_type,
                 slot: u.slot, frid: u.frid, net: lhNet(u), src: lhSource(u), is_data: u.is_data, live: !!u.active,
                 ts: u.start || (u.active ? u.last_heard : (u.last_heard || 0) - dur) || nowS(), end: u.active ? 0 : u.last_heard, duration: dur };
    }
    function renderEvents() {
        const el = $('lvEvList'); if (!el) return;
        const f = L.evFilter;
        const rows = L.ev.filter(e => f === 'all' || (f === 'sys' ? e.kind === 'sys' : e.kind === 'call' && (f === 'net') === e.net)).slice(0, 80);
        if (!rows.length) { el.innerHTML = `<div class="lv-empty">No events yet.</div>`; return; }
        el.innerHTML = rows.map(e => {
            if (e.kind === 'sys') return `<div class="ev ev-sys ${esc(e.level)}"><span>${e.name ? `<b translate="no">${esc(e.name)}</b> ` : ''}<span>${esc(e.text)}</span></span><time>${esc(hhmm(e.ts))}</time></div>`;
            const id = Number(e.radio_id), cs = e.callsign || e.talker_alias || id;
            const tg = e.call_type === 'private' ? `→ ${esc(e.talkgroup)}` : `TG ${esc(e.talkgroup)}${tgName(e.talkgroup) ? ` <span>${esc(tgName(e.talkgroup))}</span>` : ''}`;
            const q = e.live ? `<span class="ev-live">● <span>on air</span></span>`
                : (e.duration ? `<span>${Number(e.duration).toFixed(1)} s</span>` : '') + (e.is_data ? '<span>📟 <span>Data</span></span>' : '') + (e.frid ? '<span>🛡️ FRID</span>' : '');
            return `<div class="ev ev-call ${e.net ? 'net' : 'rf'} ${e.live ? 'live' : ''}" data-click="showIdDetails" data-args="[${Number(id) || 0}]">
                <div class="ev-h"><b translate="no">${esc(cs)}</b>${e.talker_alias && e.talker_alias !== e.callsign ? `<small translate="no">${esc(e.talker_alias)}</small>` : ''}
                    <span class="ev-src">${e.net ? '🌐' : '📻'} <span translate="no">${esc(e.src)}</span> · TS${esc(e.slot)}</span><time>${esc(hhmm(e.ts))}</time></div>
                <div class="ev-b" translate="no">${tg}</div><div class="ev-q">${q}</div></div>`;
        }).join('');
    }

    // ==================================================================================== Admin → 🧩 Live view
    const E = { cls: 'desktop', lay: {}, meta: null, skin: 'n8', viz: 'fall', vc: true, radio: {}, opts: null, drag: null, root: null };
    const same = (a, b) => JSON.stringify(Object.keys(a || {}).sort().map(k => [k, a[k]])) === JSON.stringify(Object.keys(b || {}).sort().map(k => [k, b[k]]));
    const kind = id => E.meta.blocks.find(b => b.id === id) || { id, name: id, icon: '▫️', color: '#888', min_w: 1, min_h: 1, note: '' };
    const presets = cls => E.meta.presets[cls] || [];
    const clsName = cls => (E.meta.classes.find(c => c[0] === cls) || [cls, cls])[1];
    const copy = o => JSON.parse(JSON.stringify(o));
    const overlap = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
    const inGrid = r => r[0] >= 0 && r[1] >= 0 && r[2] >= 1 && r[3] >= 1 && r[0] + r[2] <= 12 && r[1] + r[3] <= 24;
    function free(lay, id, r) { return inGrid(r) && !Object.entries(lay).some(([k, o]) => k !== id && overlap(r, o)); }

    async function adminView(body, opts) {
        E.opts = opts; E.root = body;
        body.innerHTML = '<div class="muted">Loading…</div>';
        const c = await (await fetch('/api/config', { credentials: 'same-origin', cache: 'no-store' })).json();
        E.meta = c.live_meta; const live = c.live;
        E.lay = copy(live.layout); E.skin = live.skin; E.viz = live.viz; E.vc = live.visitor_choice; E.radio = { ...live.radio };
        E.cls = classNow();
        body.innerHTML = `<form class="lve" id="lveForm" data-submit="">
            <section class="tile set-tile">
                <div class="set-panel-head"><div><h3 class="set-panel-title">🧩 Live view</h3>
                    <p class="set-panel-help">Which blocks the Live tab shows and where – every kind of device has its own arrangement, like the N8 Client. Drag a block to move it, drop it on another block to swap the two, pull the corner to change its size, tap it for the menu.</p></div>
                    <span class="dirty-tag">unsaved</span></div>
                <div class="lve-classes" id="lveClasses" role="tablist"></div>
                <div class="lve-stage"><div class="lve-grid" id="lveGrid"></div></div>
                <div class="lve-note" id="lveNote"></div>
                <div class="lve-tools">
                    <button type="button" class="btn-s" id="lveTpl">🧱 Templates</button>
                    <button type="button" class="btn-s" id="lveAdd">➕ Add block</button>
                    <button type="button" class="btn-s" id="lveStd">↺ Default</button>
                </div>
            </section>
            <section class="tile set-tile">
                <div class="set-panel-head"><div><h3 class="set-panel-title">📻 Radio &amp; display</h3>
                    <p class="set-panel-help">The design of the radio and the display every visitor sees first – the same seven designs as the N8-HotSpot.</p></div></div>
                <div class="lve-skins" id="lveSkins"></div>
                <div class="set-row"><label for="lveViz">Display</label><select id="lveViz">${E.meta.viz.map(v => `<option value="${esc(v[0])}" title="${esc(v[2])}">${esc(v[1])}</option>`).join('')}</select></div>
                <div class="set-row is-bool"><label for="lveVc">Visitors may change design and display</label><label class="switch"><input type="checkbox" id="lveVc"><span></span></label>
                    <small class="muted">Saved in their browser only. The arrangement stays the one set here.</small></div>
                <h4 class="lve-sub">Contents of the radio</h4>
                ${E.meta.radio_parts.map(([k, label]) => `<div class="set-row is-bool"><label for="lveR-${k}">${esc(label)}</label><label class="switch"><input type="checkbox" id="lveR-${k}" data-part="${k}"><span></span></label></div>`).join('')}
            </section>
            <div class="set-actions"><button type="button" class="btn-s" id="lveReload">↺ Discard changes</button><button type="button" class="btn-s btn-primary" id="lveSave">💾 Save live view</button></div>
        </form>`;
        const f = $('lveForm');
        $('lveViz').value = E.viz; $('lveVc').checked = E.vc;
        f.querySelectorAll('[data-part]').forEach(i => { i.checked = E.radio[i.dataset.part] !== false; });
        f.addEventListener('change', e => {
            const t = e.target;
            if (t.id === 'lveViz') E.viz = t.value;
            else if (t.id === 'lveVc') E.vc = t.checked;
            else if (t.dataset.part) E.radio[t.dataset.part] = t.checked;
            dirty();
        });
        $('lveClasses').addEventListener('click', e => { const b = e.target.closest('[data-cls]'); if (b) { E.cls = b.dataset.cls; draw(); } });
        $('lveSkins').addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) { E.skin = b.dataset.v; drawSkins(); dirty(); } });
        $('lveTpl').addEventListener('click', templates);
        $('lveAdd').addEventListener('click', addMenu);
        $('lveStd').addEventListener('click', () => { E.lay[E.cls] = copy(presets(E.cls)[0].layout); draw(); dirty(); });
        $('lveReload').addEventListener('click', () => adminView(body, opts));
        $('lveSave').addEventListener('click', save);
        bindGrid($('lveGrid'));
        draw(); drawSkins();
    }
    function dirty() { const f = $('lveForm'); if (f) f.classList.add('is-dirty'); }
    function drawSkins() {
        $('lveSkins').innerHTML = E.meta.skins.map(([id, name, note]) => `<button type="button" class="dp-item ${id === E.skin ? 'active' : ''}" data-v="${esc(id)}" title="${esc(note)}">
            ${skinPreview(id)}<span class="dp-txt"><b>${esc(name)}</b></span></button>`).join('');
    }
    function draw() {
        const lay = E.lay[E.cls] || (E.lay[E.cls] = copy(presets(E.cls)[0].layout));
        $('lveClasses').innerHTML = E.meta.classes.map(([id, name, note]) => `<button type="button" role="tab" data-cls="${id}" class="${id === E.cls ? 'active' : ''}" title="${esc(note)}">${esc(name)}${
            same(E.lay[id], presets(id)[0].layout) ? '' : '<i title="Own arrangement">●</i>'}</button>`).join('');
        const g = $('lveGrid');
        g.dataset.cls = E.cls;
        g.innerHTML = Object.entries(lay).map(([id, r]) => { const k = kind(id); return `<div class="lve-b" data-id="${esc(id)}" tabindex="0" style="--c:${esc(k.color)};grid-area:${area(r)}">
            <span class="ic">${k.icon}</span><b>${esc(k.name)}</b><small>${r[2]}×${r[3]}</small><span class="lve-rs" title="Size"></span></div>`; }).join('');
        const p = presets(E.cls).find(x => same(x.layout, lay));
        $('lveNote').innerHTML = p ? (p === presets(E.cls)[0] ? `<span>Default arrangement for</span> <span>${esc(clsName(E.cls))}</span>` : `<span>Template</span> „<span>${esc(p.name)}</span>“ · <span>${esc(clsName(E.cls))}</span>`)
            : `<span>Own arrangement for</span> <span>${esc(clsName(E.cls))}</span>`;
        $('lveAdd').disabled = E.meta.blocks.every(b => lay[b.id]);
        if (window.N8Kit && N8Kit.i18n && N8Kit.i18n.apply) N8Kit.i18n.apply(E.root);
    }
    function bindGrid(g) {
        g.addEventListener('pointerdown', ev => {
            const b = ev.target.closest('.lve-b'); if (!b || ev.button > 0) return;
            const rect = g.getBoundingClientRect(), lay = E.lay[E.cls], id = b.dataset.id;
            E.drag = { id, el: b, mode: ev.target.closest('.lve-rs') ? 'size' : 'move', x0: ev.clientX, y0: ev.clientY, r0: lay[id].slice(),
                       cw: (rect.width - 8) / 12, ch: (rect.height - 8) / 24, moved: false, cand: null, swap: null };
            try { b.setPointerCapture(ev.pointerId); } catch (e) { /* old browser */ }
            ev.preventDefault();
        });
        g.addEventListener('pointermove', ev => {
            const d = E.drag; if (!d) return;
            const dx = ev.clientX - d.x0, dy = ev.clientY - d.y0;
            if (!d.moved && Math.hypot(dx, dy) < 6) return;
            d.moved = true; d.el.classList.add('drag');
            const lay = E.lay[E.cls], k = kind(d.id), [x, y, w, h] = d.r0;
            if (d.mode === 'move') {
                d.cand = [Math.min(12 - w, Math.max(0, x + Math.round(dx / d.cw))), Math.min(24 - h, Math.max(0, y + Math.round(dy / d.ch))), w, h];
                const under = document.elementsFromPoint(ev.clientX, ev.clientY).map(n => n.closest && n.closest('.lve-b')).find(n => n && n !== d.el);
                d.swap = under ? under.dataset.id : null;
            } else {
                d.cand = [x, y, Math.min(12 - x, Math.max(k.min_w, w + Math.round(dx / d.cw))), Math.min(24 - y, Math.max(k.min_h, h + Math.round(dy / d.ch)))];
                d.swap = null;
            }
            g.querySelectorAll('.lve-b.target').forEach(n => n.classList.remove('target'));
            if (d.swap) g.querySelector(`.lve-b[data-id="${CSS.escape(d.swap)}"]`).classList.add('target');
            let gh = g.querySelector('.lve-ghost');
            if (!gh) { gh = document.createElement('div'); gh.className = 'lve-ghost'; g.appendChild(gh); }
            gh.style.gridArea = area(d.swap ? lay[d.swap] : d.cand);
            gh.classList.toggle('bad', !d.swap && !free(lay, d.id, d.cand));
        });
        const end = () => {
            const d = E.drag; if (!d) return;
            E.drag = null;
            const lay = E.lay[E.cls];
            if (!d.moved) { blockMenu(d.id); return; }
            if (d.swap) { const a = lay[d.id]; lay[d.id] = lay[d.swap]; lay[d.swap] = a; dirty(); }
            else if (d.cand && free(lay, d.id, d.cand) && d.cand.join() !== d.r0.join()) { lay[d.id] = d.cand; dirty(); }
            else if (d.cand && d.cand.join() !== d.r0.join()) E.opts.toast(T('No room there – the blocks must not overlap.'), true);
            draw();
        };
        g.addEventListener('pointerup', end);
        g.addEventListener('pointercancel', () => { E.drag = null; draw(); });
        g.addEventListener('keydown', ev => { const b = ev.target.closest('.lve-b'); if (b && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); blockMenu(b.dataset.id); } });
    }
    function modal(html) {
        const m = openModal(`<div class="admin-head"><h2>${html.title}</h2><button class="modal-close" aria-label="Close" data-click="modalClose" data-args='["@this"]'>×</button></div>${html.body}`, 'lve-modal');
        if (window.N8Kit && N8Kit.i18n && N8Kit.i18n.apply) N8Kit.i18n.apply(m);
        return m;
    }
    function blockMenu(id) {
        const k = kind(id), lay = E.lay[E.cls];
        const others = E.meta.blocks.filter(b => b.id !== id);
        const m = modal({ title: `${k.icon} ${esc(k.name)}`, body: `<p class="lve-modal-note"><span>${esc(clsName(E.cls))}</span> · <span>${esc(k.note)}</span> · ${lay[id][2]}×${lay[id][3]}</p>
            <div class="dp-h">Swap with</div>
            <div class="lve-kinds">${others.map(b => `<button type="button" class="lve-kind" style="--c:${esc(b.color)}" data-k="${esc(b.id)}"><span class="sw">${b.icon}</span><b>${esc(b.name)}</b><small>${lay[b.id] ? 'Swap places' : 'Take its place'}</small></button>`).join('')}</div>
            <div class="set-actions"><button type="button" class="btn-s lve-danger" data-rm ${Object.keys(lay).length < 2 ? 'disabled' : ''}>🗑️ Remove block</button>
                <button type="button" class="btn-s" data-close>Close</button></div>` });
        m.addEventListener('click', e => {
            const b = e.target.closest('[data-k]');
            if (b) { exchange(id, b.dataset.k); m._close(); draw(); dirty(); return; }
            if (e.target.closest('[data-rm]')) { delete lay[id]; m._close(); draw(); dirty(); return; }
            if (e.target.closest('[data-close]')) m._close();
        });
    }
    // after the N8 Client: in the view already = swap places; otherwise take its place (grow to the minimum size where free)
    function exchange(id, other) {
        const lay = E.lay[E.cls], a = lay[id];
        if (!a || id === other) return;
        if (lay[other]) { lay[id] = lay[other]; lay[other] = a; return; }
        const k = kind(other);
        delete lay[id];
        const grown = [a[0], a[1], Math.max(a[2], k.min_w), Math.max(a[3], k.min_h)];
        lay[other] = free(lay, other, grown) ? grown : a;
    }
    // a free place for a new block: first the minimum size, then as big as free to the right and down
    function place(id) {
        const lay = E.lay[E.cls], k = kind(id);
        for (let y = 0; y + k.min_h <= 24; y++) for (let x = 0; x + k.min_w <= 12; x++) {
            const r = [x, y, k.min_w, k.min_h];
            if (!free(lay, id, r)) continue;
            while (free(lay, id, [r[0], r[1], r[2] + 1, r[3]])) r[2]++;
            while (free(lay, id, [r[0], r[1], r[2], r[3] + 1])) r[3]++;
            return r;
        }
        return null;
    }
    function addMenu() {
        const lay = E.lay[E.cls], missing = E.meta.blocks.filter(b => !lay[b.id]);
        const m = modal({ title: '➕ Add block', body: `<p class="lve-modal-note"><span>${esc(clsName(E.cls))}</span>: <span>the block goes into the first free place – make it bigger afterwards.</span></p>
            <div class="lve-kinds">${missing.map(b => `<button type="button" class="lve-kind" style="--c:${esc(b.color)}" data-k="${esc(b.id)}" title="${esc(b.note)}"><span class="sw">${b.icon}</span><b>${esc(b.name)}</b><small>${esc(b.note)}</small></button>`).join('')}</div>` });
        m.addEventListener('click', e => {
            const b = e.target.closest('[data-k]'); if (!b) return;
            const r = place(b.dataset.k);
            if (!r) { E.opts.toast(T('No free place – make a block smaller first.'), true); return; }
            lay[b.dataset.k] = r; m._close(); draw(); dirty();
        });
    }
    function mini(cls, layout) {
        return `<span class="lve-mini" data-cls="${cls}">${Object.entries(layout).map(([id, r]) => `<i style="--c:${esc(kind(id).color)};grid-area:${area(r)}">${kind(id).icon}</i>`).join('')}</span>`;
    }
    function templates() {
        const cur = E.lay[E.cls];
        const m = modal({ title: `🧱 <span>Templates</span> · <span>${esc(clsName(E.cls))}</span>`, body: `<p class="lve-modal-note">Tap a template to take it over. You can change it afterwards.</p>
            <div class="lve-thumbs">${presets(E.cls).map((p, i) => `<button type="button" class="lve-thumb ${same(p.layout, cur) ? 'active' : ''}" data-i="${i}">
                ${mini(E.cls, p.layout)}<b>${esc(p.name)}${i === 0 ? ' · <span>default</span>' : ''}</b><small>${esc(p.note)}</small></button>`).join('')}</div>` });
        m.addEventListener('click', e => {
            const b = e.target.closest('[data-i]'); if (!b) return;
            E.lay[E.cls] = copy(presets(E.cls)[Number(b.dataset.i)].layout); m._close(); draw(); dirty();
        });
    }
    async function save() {
        const layout = {};
        for (const [cls] of E.meta.classes) if (E.lay[cls] && !same(E.lay[cls], presets(cls)[0].layout)) layout[cls] = E.lay[cls];
        const changes = { 'live.layout': layout, 'live.skin': E.skin, 'live.viz': E.viz, 'live.visitor_choice': E.vc };
        for (const [k] of E.meta.radio_parts) changes[`live.radio.${k}`] = E.radio[k] !== false;
        try {
            const j = await E.opts.req('PUT', '/api/admin/settings', { changes });
            $('lveForm').classList.remove('is-dirty');
            if (E.opts.onSaved) E.opts.onSaved(j);
        } catch (e) { E.opts.toast(e.message, true); }
    }

    return { configure, update, layout, size, classNow, adminView, _L: L };
})();
