/* APRS-Karte von HBlink4-FreeRadioID (war ein Inline-Skript in aprs.html; 1.29: CSP ohne 'unsafe-inline'). */
'use strict';
const EMBED = new URLSearchParams(location.search).has('embed');
if (EMBED) document.body.classList.add('embed');

const S = { cfg: null, stations: new Map(), markers: new Map(), filter: 'all', query: '', tab: 'stations',
            packets: [], selected: null, track: null, ws: null, wsTries: 0, renderQueued: false, map: null };

// ----------------------------------------------------------------- helpers
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const now = () => Date.now() / 1000;
function ago(ts) {
    const d = Math.max(0, now() - ts);
    if (d < 60) return `${Math.round(d)} s`;
    if (d < 3600) return `${Math.round(d / 60)} min`;
    if (d < 86400) return `${Math.floor(d / 3600)} h ${Math.round((d % 3600) / 60)} min`;
    return `${Math.round(d / 86400)} d`;
}
const clock = ts => new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function locator(lat, lon) {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWX';
    let x = lon + 180, y = lat + 90;
    const f1 = A[Math.floor(x / 20)] + A[Math.floor(y / 10)];
    x %= 20; y %= 10;
    const f2 = Math.floor(x / 2) + '' + Math.floor(y);
    x = (x % 2) * 12; y = (y % 1) * 24;
    return f1 + f2 + A[Math.floor(x)].toLowerCase() + A[Math.floor(y)].toLowerCase();
}
function fmtPos(lat, lon) {
    const h = (v, p, n) => `${Math.abs(v).toFixed(5)}° ${v >= 0 ? p : n}`;
    return `${h(lat, 'N', 'S')}, ${h(lon, 'E', 'W')}`;
}
async function getJSON(url) {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) { const e = new Error((await r.json().catch(() => ({}))).error || r.statusText); e.status = r.status; throw e; }
    return r.json();
}
function toast(msg) {
    const t = document.getElementById('toast'); t.textContent = msg; t.style.display = 'block';
    clearTimeout(toast._t); toast._t = setTimeout(() => t.style.display = 'none', 2600);
}

// APRS symbol → sprite position (hessu/aprs-symbols, 16 × 6 per sheet)
function symHtml(sym) {
    sym = sym && sym.length === 2 ? sym : '//';
    const table = sym[0], code = sym[1];
    const pos = ch => { const i = ch.charCodeAt(0) - 33; return i < 0 || i > 95 ? '0 0' : `-${(i % 16) * 24}px -${Math.floor(i / 16) * 24}px`; };
    const sheet = table === '/' ? 0 : 1;
    let ov = '';
    if (table !== '/' && table !== '\\' && /[0-9A-Z]/.test(table))
        ov = `<span class="ov" style="background-image:url(/static/aprs-symbols/aprs-symbols-24-2@2x.png);background-position:${pos(table)}"></span>`;
    return `<span class="sym" style="background-image:url(/static/aprs-symbols/aprs-symbols-24-${sheet}@2x.png);background-position:${pos(code)}">${ov}</span>`;
}
const SRC_LABEL = { dmr: 'DMR', rpt: 'Repeater', local: 'Client', aprsis: 'APRS-IS' };
function srcTag(s) {
    if (s.source === 'rpt') return `<span class="tag rpt">${s.rpt_type === 'hotspot' ? 'Hotspot' : 'Repeater'}</span>`;
    return `<span class="tag ${esc(s.source)}">${esc(SRC_LABEL[s.source] || s.source || '')}</span>`;
}
function matchesFilter(s) {
    const f = S.filter;
    if (f === 'wx' && !(s.kind === 'weather' || s.wx)) return false;
    if (!['all', 'wx'].includes(f) && s.source !== f) return false;
    if (!S.query) return true;
    const q = S.query;
    return s.call.toLowerCase().includes(q) || String(s.dmr_id || '').includes(q) || (s.comment || '').toLowerCase().includes(q)
        || (s.dmr_name || '').toLowerCase().includes(q) || (s.via || '').toLowerCase().includes(q);
}

// ----------------------------------------------------------------- map
function initMap() {
    const c = S.cfg.map;
    // the tile servers stop at different zoom levels (OpenTopoMap 17, OpenStreetMap 19): beyond that the last tiles are
    // enlarged (maxNativeZoom) instead of leaving the map empty and dark
    const nativeZoom = c.native_zoom || 18, maxZoom = c.max_zoom || 20;
    const map = L.map('map', { zoomControl: false, worldCopyJump: true, preferCanvas: false, maxZoom })
        .setView(c.center, c.zoom);
    L.control.zoom({ position: 'topright' }).addTo(map);
    const dark = c.dark === 'dark' || (c.dark === 'auto' && document.documentElement.dataset.themeMode !== 'light');
    document.getElementById('map').classList.toggle('tiles-dark', dark);
    L.tileLayer(c.tiles, { maxZoom, maxNativeZoom: nativeZoom, subdomains: 'abc', crossOrigin: true,
        referrerPolicy: 'strict-origin-when-cross-origin',
        attribution: c.attribution }).addTo(map);
    // ⚖️ Impressum · Datenschutz (N8 Legal) – auf der Vollbild-Karte in der Zuordnungszeile, immer sichtbar
    map.attributionControl.setPrefix('<a href="/impressum">Impressum</a> · <a href="/datenschutz">Datenschutz</a> | <a href="https://leafletjs.com">Leaflet</a>');
    const Locate = L.Control.extend({ options: { position: 'topright' }, onAdd() {
        const d = L.DomUtil.create('div', 'leaflet-bar');
        d.innerHTML = '<a href="#" class="ctl-btn" title="Show all stations">🧭</a>';
        L.DomEvent.on(d, 'click', e => { L.DomEvent.stop(e); fitAll(); });
        return d; } });
    new Locate().addTo(map);
    map.on('zoomend', () => document.getElementById('map').classList.toggle('map-nolabels', map.getZoom() < 8));
    document.getElementById('map').classList.toggle('map-nolabels', map.getZoom() < 8);
    map.on('click', () => clearTrack());
    S.map = map;
}

function markerHtml(s) {
    const cls = ['mk', s.source === 'dmr' ? 'dmr' : '', s.source === 'rpt' ? 'rpt' : '', s.alive === false ? 'dead' : '', s._fresh ? 'fresh' : ''].join(' ');
    return `<div class="${cls}">${symHtml(s.symbol)}<span class="lbl">${esc(s.call)}</span></div>`;
}
function upsertMarker(s) {
    if (s.lat == null) return;
    const vis = matchesFilter(s);
    let m = S.markers.get(s.call);
    if (!vis) { if (m) { m.remove(); S.markers.delete(s.call); } return; }
    const icon = L.divIcon({ className: 'aprs-ic', html: markerHtml(s), iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -12] });
    if (!m) {
        m = L.marker([s.lat, s.lon], { icon, riseOnHover: true, zIndexOffset: s.source === 'dmr' ? 500 : 0 })
            .addTo(S.map).on('click', () => select(s.call, false));
        S.markers.set(s.call, m);
    } else {
        m.setLatLng([s.lat, s.lon]); m.setIcon(icon);
        if (m.isPopupOpen()) m.setPopupContent(popupHtml(S.stations.get(s.call)));
    }
}
function refreshMarkers() {
    for (const s of S.stations.values()) upsertMarker(s);
}
function fitAll() {
    const pts = [...S.stations.values()].filter(s => s.lat != null && matchesFilter(s)).map(s => [s.lat, s.lon]);
    if (pts.length) S.map.fitBounds(pts, { padding: [60, 60], maxZoom: 12 });
}

function popupHtml(s, extra) {
    if (!s) return '';
    const rows = [];
    rows.push(['Last heard', `${ago(s.ts)} ago · ${clock(s.ts)}`]);
    rows.push(['Position', `${fmtPos(s.lat, s.lon)}<br><small style="color:var(--text-dim)">Locator ${locator(s.lat, s.lon)}</small>`]);
    if (s.speed != null || s.course != null) rows.push(['Moving', `${s.speed != null ? Math.round(s.speed) + ' km/h' : ''} ${s.course != null ? '· ' + s.course + '°' : ''}`]);
    if (s.alt != null) rows.push(['Altitude', `${Math.round(s.alt)} m`]);
    if (s.source === 'dmr') {
        if (s.dmr_id) rows.push(['DMR ID', s.dmr_id]);
        if (s.tg) rows.push(['Talkgroup', s.tg]);
        if (s.via) rows.push(['Via', esc(s.via)]);
        if (s.gps) rows.push(['GPS', { embedded: 'in the voice call', nmea: 'data call (NMEA)', lrrp: 'data call (LRRP)' }[s.gps] || esc(s.gps)]);
    }
    if (s.source === 'rpt' && s.freq) rows.push(['Frequency', esc(s.freq)]);
    if (s.kind === 'object' || s.kind === 'item') rows.push([s.kind === 'object' ? 'Object of' : 'Item of', esc(s.owner || '')]);
    if (s.status) rows.push(['Status', esc(s.status)]);
    rows.push(['Source', srcTag(s)]);
    if (s.path && S.cfg.map.show_packets) rows.push(['Path', `<small>${esc(s.path)}</small>`]);
    const wx = s.wx ? Object.entries({ temp_c: ['°C', 'Temp'], humidity: ['%', 'Humidity'], pressure_hpa: ['hPa', 'Pressure'],
        wind_kmh: ['km/h', 'Wind'], gust_kmh: ['km/h', 'Gust'], rain_1h_mm: ['mm', 'Rain 1h'] })
        .filter(([k]) => s.wx[k] != null).map(([k, [u, l]]) => `<div><b>${s.wx[k]}${u === '°C' || u === '%' ? u : ''}</b><small>${l}${u !== '°C' && u !== '%' ? ' ' + u : ''}</small></div>`).join('') : '';
    const av = s.dmr_id ? `<img class="av" src="/api/avatar/${s.dmr_id}" alt="" data-err="remove">` : '';
    const pk = extra && extra.packets && extra.packets.length ? `<div class="pp-pk">${extra.packets.slice(0, 8).map(p =>
        `<div><span style="color:var(--text-dim)">${clock(p.ts)}</span> ${esc(p.raw)}</div>`).join('')}</div>` : '';
    return `<div class="pp-head">${av || symHtml(s.symbol)}<div><div class="pp-call">
            <a href="https://aprs.fi/#!call=a%2F${encodeURIComponent(s.call)}" target="_blank" rel="noopener">${esc(s.call)}</a> ${s.source === 'dmr' ? '<span class="tag dmr">DMR</span>' : ''}</div>
            ${s.dmr_name ? `<div class="pp-name">${esc(s.dmr_name)}</div>` : ''}</div></div>
        <div class="kv">${rows.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('')}</div>
        ${s.comment ? `<div class="pp-com">${esc(s.comment)}</div>` : ''}
        ${wx ? `<div class="wx">${wx}</div>` : ''}
        ${pk}
        <div class="pp-actions">
            ${S.cfg.map.tracks ? `<button class="btn" data-click="showTrack" ${ACT(s.call)}>〰️ Track</button>` : ''}
            <a class="btn" href="https://aprs.fi/#!call=a%2F${encodeURIComponent(s.call)}" target="_blank" rel="noopener">aprs.fi ↗</a>
        </div>`;
}

async function select(call, pan = true) {
    const s = S.stations.get(call); if (!s) return;
    S.selected = call;
    let m = S.markers.get(call);
    if (!m) { S.filter = 'all'; S.query = ''; document.getElementById('q').value = ''; setFilterButtons(); refreshMarkers(); m = S.markers.get(call); }
    if (!m) return;
    if (pan) S.map.setView([s.lat, s.lon], Math.max(S.map.getZoom(), 11));
    m.bindPopup(popupHtml(s), { maxWidth: 340, autoPanPaddingTopLeft: [EMBED ? 20 : 380, 90] }).openPopup();
    renderList();
    try {
        const d = await getJSON(`/api/aprs/station/${encodeURIComponent(call)}`);
        Object.assign(s, d.station);
        if (m.isPopupOpen()) m.setPopupContent(popupHtml(s, d));
        if (S.cfg.map.tracks && d.track && d.track.length > 1) drawTrack(d.track);
    } catch (e) { /* station gone */ }
}
function clearTrack() { if (S.track) { S.track.remove(); S.track = null; } }
function drawTrack(pts) {
    clearTrack();
    S.track = L.polyline(pts.map(p => [p[1], p[2]]), { color: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#5ac8fa',
                                                      weight: 3, opacity: 0.85, dashArray: '6 6' }).addTo(S.map);
}
async function showTrack(call) {
    try {
        const d = await getJSON(`/api/aprs/station/${encodeURIComponent(call)}`);
        if (!d.track || d.track.length < 2) { toast('No track: the station has not moved'); return; }
        drawTrack(d.track); S.map.fitBounds(S.track.getBounds(), { padding: [80, 80] });
    } catch (e) { toast(e.message); }
}

// ----------------------------------------------------------------- panel
function counts() {
    const c = { all: 0, dmr: 0, rpt: 0, local: 0, aprsis: 0, wx: 0 };
    for (const s of S.stations.values()) {
        if (s.lat == null) continue;
        c.all++; c[s.source] = (c[s.source] || 0) + 1;
        if (s.kind === 'weather' || s.wx) c.wx++;
    }
    return c;
}
function setFilterButtons() {
    document.querySelectorAll('#filters button').forEach(b => b.classList.toggle('active', b.dataset.f === S.filter));
}
function renderList() {
    S.renderQueued = false;
    const c = counts();
    const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v ? ` ${v}` : ''; };
    set('nAll', c.all); set('nDmr', c.dmr); set('nRpt', c.rpt); set('nLocal', c.local); set('nIs', c.aprsis); set('nWx', c.wx);
    document.getElementById('cntStations').textContent = c.all;
    document.getElementById('cntDmr').textContent = c.dmr;
    document.getElementById('grabStations').textContent = c.all;
    document.getElementById('grabDmr').textContent = c.dmr;
    const body = document.getElementById('pBody');
    if (S.tab === 'packets') { renderPackets(body); return; }
    const list = [...S.stations.values()].filter(s => s.lat != null && matchesFilter(s)).sort((a, b) => b.ts - a.ts).slice(0, 400);
    if (!list.length) {
        body.innerHTML = `<div class="empty">${S.stations.size ? 'No station matches.' :
            '📡 No stations yet.<br>DMR radios with GPS, repeaters and APRS clients appear here as soon as they report a position.'}</div>`;
        return;
    }
    body.innerHTML = list.map(s => `<div class="st-row ${s.call === S.selected ? 'sel' : ''}" data-call="${esc(s.call)}">
            ${symHtml(s.symbol)}
            <div class="st-main"><div class="st-call">${esc(s.call)} ${srcTag(s)}</div>
                <div class="st-com">${esc(s.source === 'dmr' ? [s.dmr_name, s.tg ? 'TG ' + s.tg : '', s.via ? 'via ' + s.via : ''].filter(Boolean).join(' · ') || s.comment : (s.comment || s.status || ''))}</div></div>
            <div class="st-age">${ago(s.ts)}${s.speed ? `<br>${Math.round(s.speed)} km/h` : ''}</div></div>`).join('');
}
function renderPackets(body) {
    if (!S.packets.length) { body.innerHTML = '<div class="empty">Waiting for packets …</div>'; return; }
    const q = S.query;
    const list = S.packets.filter(p => !q || p.raw.toLowerCase().includes(q)).slice(0, 200);
    body.innerHTML = list.map(p => `<div class="pk-row o-${esc(p.origin)}" data-call="${esc(p.call)}"><span class="t">${clock(p.ts)}</span>${esc(p.raw).replace(/^([^&]*?)&gt;/, '<span class="s">$1</span>&gt;')}</div>`).join('');
}
function queueRender() { if (!S.renderQueued) { S.renderQueued = true; setTimeout(renderList, 700); } }
function togglePanel() {
    const p = document.getElementById('panel'); p.classList.toggle('min');
    document.body.classList.toggle('panel-min', p.classList.contains('min'));
}

// ----------------------------------------------------------------- live
function setLive(state) {
    const el = document.getElementById('liveChip');
    el.className = 'ss ' + (state === 'live' ? 'ok' : state === 'off' ? 'off' : 'warn');
    el.querySelector('span:last-child').textContent = state === 'live' ? 'Live' : state === 'off' ? 'Offline' : 'Connecting';
}
function connectWs() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/aprs/ws`);
    S.ws = ws;
    ws.onopen = () => { S.wsTries = 0; setLive('live'); };
    ws.onclose = () => { setLive(S.wsTries > 2 ? 'off' : 'connecting'); S.wsTries++;
                         setTimeout(() => { loadStations(); connectWs(); }, Math.min(30000, 1500 * S.wsTries)); };
    ws.onmessage = ev => {
        if (ev.data === 'pong') return;
        const msg = JSON.parse(ev.data);
        if (msg.type !== 'batch') return;
        for (const it of msg.items) {
            if (it.type === 'station') {
                const s = it.station, old = S.stations.get(s.call);
                const moved = !old || old.lat !== s.lat || old.lon !== s.lon;
                s._fresh = moved;
                S.stations.set(s.call, Object.assign(old || {}, s));
                upsertMarker(S.stations.get(s.call));
                if (moved) setTimeout(() => { const st = S.stations.get(s.call); if (st) { st._fresh = false; upsertMarker(st); } }, 3500);
            } else if (it.type === 'packet') {
                S.packets.unshift(it.packet); if (S.packets.length > 300) S.packets.length = 300;
            }
        }
        queueRender();
    };
}
setInterval(() => { if (S.ws && S.ws.readyState === 1) S.ws.send('ping'); }, 25000);
setInterval(queueRender, 30000);          // "x min ago"

async function loadStations() {
    try {
        const d = await getJSON('/api/aprs/stations');
        const seen = new Set();
        for (const s of d.stations) { seen.add(s.call); S.stations.set(s.call, Object.assign(S.stations.get(s.call) || {}, s)); }
        for (const call of [...S.stations.keys()]) if (!seen.has(call)) { S.stations.delete(call); const m = S.markers.get(call); if (m) { m.remove(); S.markers.delete(call); } }
        refreshMarkers(); renderList();
    } catch (e) { if (e.status === 401) showGate(); }
}
async function loadPackets() {
    if (!S.cfg.map.show_packets) return;
    try { S.packets = (await getJSON('/api/aprs/packets?limit=200')).packets; } catch (e) { }
}
async function loadStatus() {
    try {
        const st = await getJSON('/api/aprs/status');
        const chip = document.getElementById('isChip');
        const on = st.uplink && st.uplink.state === 'connected' && st.uplink.verified;
        chip.className = 'ss ' + (on ? 'ok' : st.uplink && st.uplink.state === 'off' ? '' : 'warn');
        chip.title = on ? `Connected to ${SRC_LABEL.aprsis}` : `Not connected to ${SRC_LABEL.aprsis} (local map only)`;
        chip.style.display = st.uplink && st.uplink.state === 'off' ? 'none' : '';
    } catch (e) { }
}
function showGate() {
    document.getElementById('gate').style.display = 'flex';
    document.getElementById('panel').style.display = 'none';
}

// ----------------------------------------------------------------- start
async function start() {
    try { S.cfg = await getJSON('/api/aprs/config'); }
    catch (e) { document.body.innerHTML = `<div class="empty" style="padding:60px">${esc(e.message)}</div>`; return; }
    const c = S.cfg;
    try { N8Theme.apply(c.theme || {}); } catch (e) { }
    document.documentElement.style.setProperty('--logo-size', `${Math.max(24, Math.min(96, Number(c.logo_size || 44)))}px`);
    document.documentElement.style.setProperty('--logo-radius', `${Math.max(0, Math.min(50, Number(c.logo_radius || 0)))}%`);
    const logo = c.site.logo || '/static/n8logos/aprs.svg';
    document.getElementById('logo').src = logo; document.getElementById('gateLogo').src = logo;
    document.getElementById('favicon').href = c.site.logo || '/static/n8logos/aprs-mini.svg';
    document.getElementById('title').textContent = c.site.title;
    document.getElementById('subtitle').textContent = c.site.subtitle;
    document.title = `${c.site.title} · APRS`;
    document.getElementById('dashLink').href = c.dashboard_url;
    document.getElementById('gateLink').href = c.dashboard_url;
    if (!c.map.show_packets) document.getElementById('tabPackets').style.display = 'none';
    SRC_LABEL.aprsis = c.network || 'APRS-IS';
    document.querySelectorAll('.netname').forEach(e => e.textContent = SRC_LABEL.aprsis);
    if (c.map.sources !== 'all') document.querySelector('#filters [data-f=aprsis]').style.display = 'none';
    if (c.server.ports.length) document.getElementById('connectInfo').innerHTML =
        `APRS-IS: <code>${esc(c.server.host)}:${c.server.ports[0]}</code>`;
    if (!c.allowed) { showGate(); return; }
    initMap();
    document.getElementById('filters').addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        S.filter = b.dataset.f; setFilterButtons(); refreshMarkers(); renderList();
    });
    document.getElementById('pTabs').addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        S.tab = b.dataset.t; document.querySelectorAll('#pTabs button').forEach(x => x.classList.toggle('active', x === b)); renderList();
    });
    document.getElementById('q').addEventListener('input', e => { S.query = e.target.value.trim().toLowerCase(); refreshMarkers(); renderList(); });
    document.getElementById('pBody').addEventListener('click', e => {
        const r = e.target.closest('[data-call]'); if (r) select(r.dataset.call);
    });
    await Promise.all([loadStations(), loadPackets(), loadStatus()]);
    renderList();
    connectWs();
    setInterval(loadStatus, 60000);
    setInterval(loadStations, 5 * 60000);   // drops stations that got too old
    const sel = decodeURIComponent((location.hash || '').replace(/^#/, ''));
    if (sel && S.stations.has(sel)) select(sel);
    else if (window.matchMedia('(max-width: 760px)').matches) togglePanel();
}
// the status strip hangs directly under the header, whatever height the header has
function placeStrip() {
    const h = document.querySelector('header'), st = document.getElementById('statusStrip');
    if (!h || !st || EMBED) return;
    const b = h.getBoundingClientRect().bottom;
    st.style.top = (b - 1) + 'px';
    document.documentElement.style.setProperty('--below-head', (b + 22 + 8) + 'px');
}
window.addEventListener('resize', placeStrip);
placeStrip(); setTimeout(placeStrip, 300);
start();
