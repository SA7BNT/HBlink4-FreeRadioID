/* HBlink4-FreeRadioID – Dashboard (war ein Inline-Skript in dashboard.html; 1.29: Content-Security-Policy ohne 'unsafe-inline'). */
        let ws = null;
        let reconnectTimeout = null;

        // Data-call persistence-of-vision (gold DATA pill).
        // A data call is typically one DMR burst (~60ms) that ends via
        // fast_terminator ~200ms later — far too brief for the eye to catch.
        // We hold the DATA pill on the slot for DATA_PERSIST_MS after the
        // last burst so users can actually see it. Keyed per slot so
        // back-to-back bursts just refresh the timer.
        const DATA_PERSIST_MS = 3000;
        const dataPersistTimers = new Map();  // key: slot identity, value: timeout id

        function dataPersistKey(connectionType, connectionId, slot) {
            return `${connectionType}:${connectionId}:${slot}`;
        }

        function clearDataPersist(key) {
            const tid = dataPersistTimers.get(key);
            if (tid !== undefined) {
                clearTimeout(tid);
                dataPersistTimers.delete(key);
            }
        }

        function scheduleDataPersistDrop(key, connectionType, findPredicate) {
            clearDataPersist(key);
            const tid = setTimeout(() => {
                dataPersistTimers.delete(key);
                // Drop the data stream from local state and re-render.
                state.streams = state.streams.filter(s => !findPredicate(s));
                if (connectionType === 'outbound') {
                    const outboundList = Array.isArray(state.outbounds)
                        ? state.outbounds : Object.values(state.outbounds || {});
                    updateOutbounds(outboundList);
                } else if (connectionType === 'openbridge') {
                    updateOpenbridges(state.openbridges);
                } else if (state.repeaters) {
                    updateRepeaters(state.repeaters);
                }
            }, DATA_PERSIST_MS);
            dataPersistTimers.set(key, tid);
        }

        let state = {
            repeaters: [],
            repeater_details: {},  // Detailed info for each repeater
            outbounds: [],  // Outbound connections
            openbridges: [],  // OpenBridge trunks
            streams: [],
            events: [],
            last_heard: [],
            last_heard_stats: {},
            stats: {
                total_calls_today: 0,
                total_duration_today: 0,
                retransmitted_calls: 0
            },
            config: {},
            me: null,              // logged-in user (null = anonymous)
            publicDashboard: true,
            user_db_status: null
        };
        
        // Audio notification system
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        let audioEnabled = localStorage.getItem('audioNotifications') === 'true';
        
        function updateAudioToggle() {
            const toggle = document.getElementById('audioToggle');
            if (audioEnabled) {
                toggle.className = 'audio-toggle enabled';
                toggle.innerHTML = '🔊<span class="hdr-lbl">&nbsp;Notifications</span>';
                toggle.title = 'Click to disable audio notifications';
            } else {
                toggle.className = 'audio-toggle disabled';
                toggle.innerHTML = '🔇<span class="hdr-lbl">&nbsp;Notifications</span>';
                toggle.title = 'Click to enable audio notifications';
            }
        }
        
        function toggleAudio() {
            audioEnabled = !audioEnabled;
            localStorage.setItem('audioNotifications', audioEnabled.toString());
            updateAudioToggle();
            // Resume audio context if enabling (required by browsers)
            if (audioEnabled && audioContext.state === 'suspended') {
                audioContext.resume();
            }
        }
        
        function playTone(frequency, duration) {
            if (!audioEnabled) return;
            
            // Resume audio context if suspended (required by browsers)
            if (audioContext.state === 'suspended') {
                audioContext.resume();
            }
            
            const oscillator = audioContext.createOscillator();
            const gainNode = audioContext.createGain();
            
            oscillator.connect(gainNode);
            gainNode.connect(audioContext.destination);
            
            oscillator.frequency.value = frequency;
            oscillator.type = 'sine';
            
            // Fade in and out to avoid clicks
            const now = audioContext.currentTime;
            gainNode.gain.setValueAtTime(0, now);
            gainNode.gain.linearRampToValueAtTime(0.3, now + 0.01);
            gainNode.gain.linearRampToValueAtTime(0.3, now + duration - 0.01);
            gainNode.gain.linearRampToValueAtTime(0, now + duration);
            
            oscillator.start(now);
            oscillator.stop(now + duration);
        }
        
        function playConnectTone() {
            playTone(880, 0.15);
        }
        
        function playDisconnectTone() {
            playTone(440, 0.15);
        }
        
        function playAlertTone() {
            playTone(2475, 0.05);
        }
        
        // Load configuration
        async function loadConfig() {
            try {
                const response = await fetch('/api/config');
                const config = await response.json();
                state.config = config;
                
                // Update page title and server name
                // Upstream defaults left in an old dashboard/config.json count as "not set"
                const title = (config.dashboard_title && config.dashboard_title !== 'HBlink4 Dashboard')
                    ? config.dashboard_title : 'DMR Die N8schicht';
                const serverName = (config.server_name && config.server_name !== 'HBlink4 Server')
                    ? config.server_name : 'dmr.die-n8schicht.de';
                document.title = (config.page_title || '').trim() || title;
                document.getElementById('dashboardTitle').textContent = title;
                applyTheme(config);
                renderLinks(config);
                if (typeof N8Live !== 'undefined') N8Live.configure(config);   // 🧩 arrangement, radio design, display
                document.getElementById('serverName').textContent = serverName;

                // Optional branding: own logo and favicon (paths under /static or full URLs)
                const logo = config.logo || '/static/n8logos/hblink4.svg';
                if (document.querySelector('.logo').getAttribute('src') !== logo) document.querySelector('.logo').src = logo;
                document.querySelector('.logo').alt = title;
                document.getElementById('favicon').href = config.favicon || config.logo || '/static/n8logos/hblink4-mini.svg';   // small: the mini badge of the logo set
                
                // Show announcement banner if enabled and text exists
                if (config.announcement && config.announcement.enabled && config.announcement.text && config.announcement.text.trim()) {
                    document.getElementById('announcementText').textContent = config.announcement.text;
                    document.getElementById('announcementBanner').style.display = 'block';
                } else {
                    document.getElementById('announcementBanner').style.display = 'none';
                }
                
                // Configure network info button
                const networkInfoBtn = document.getElementById('networkInfoBtn');
                if (config.network_info && config.network_info.enabled && config.network_info.url) {
                    // icon and text apart: on phones only the icon is shown (N8 Kit header)
                    const nt = String(config.network_info.button_text || '🌐 Network Info').match(/^(\P{L}*)([\s\S]*)$/u);
                    networkInfoBtn.innerHTML = `<span aria-hidden="true">${escapeHtml(nt[1].trim() || '🌐')}</span><span class="links-label"> ${escapeHtml(nt[2])}</span>`;
                    networkInfoBtn.href = config.network_info.url;
                    networkInfoBtn.style.display = 'inline-block';
                } else {
                    networkInfoBtn.style.display = 'none';
                }
            } catch (error) {
                console.error('Failed to load config:', error);
            }
            if (typeof tgsUpdateVisibility === 'function') tgsUpdateVisibility();
            if (typeof loadTgNames === 'function') loadTgNames();
        }
        
        function connectWebSocket() {
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
            
            ws.onopen = () => {
                updateWebSocketStatus(true);
            };
            
            ws.onclose = () => {
                updateWebSocketStatus(false);
                // When we lose WebSocket, we also can't know HBlink status
                updateHBlinkStatus(false);
                // Reconnect after 3 seconds
                reconnectTimeout = setTimeout(connectWebSocket, 3000);
            };
            
            ws.onerror = (error) => {
                console.error('WebSocket error:', error);
                // Update UI immediately on error
                updateWebSocketStatus(false);
                updateHBlinkStatus(false);
            };
            
            ws.onmessage = (event) => {
                // Ignore plain-text keepalive responses from server
                if (event.data === 'pong') return;

                let data;
                try {
                    data = JSON.parse(event.data);
                } catch (e) {
                    console.warn('Received non-JSON WebSocket message:', event.data);
                    return;
                }
                
                if (data.type === 'initial_state') {
                    state.repeaters = data.data.repeaters;
                    state.outbounds = data.data.outbounds || [];
                    state.openbridges = data.data.openbridges || [];
                    state.streams = data.data.streams;
                    state.events = data.data.events;
                    state.stats = data.data.stats;
                    state.last_heard = data.data.last_heard || [];
                    state.user_db_status = data.data.user_db_status || null;

                    // Update HBlink connection status
                    updateHBlinkStatus(data.data.hblink_connected || false);

                    updateRepeaters(state.repeaters);
                    updateOutbounds(state.outbounds);
                    updateOpenbridges(state.openbridges);
                    loadObpToday();
                    updateStreams(state.streams);
                    updateEvents(state.events);
                    updateStats(state.stats, state.repeaters, state.streams);
                    updateLastHeard(state.last_heard);
                    updateUserDbStatus(state.user_db_status);
                } else if (data.type === 'hblink_status') {
                    // HBlink4 connection status changed
                    updateHBlinkStatus(data.data.connected);
                } else if (data.type === 'stats_reset') {
                    // Midnight reset - update stats immediately
                    state.stats = data.data;
                    updateStats(state.stats, state.repeaters, state.streams);
                } else if (data.type === 'avatars_updated') {
                    // new avatars in the server cache: re-render with the new image URLs
                    state.avatarVersion = data.data.version;
                    updateRepeaters(state.repeaters);
                    updateLastHeard(state.last_heard);
                } else if (data.type === 'config_changed') {
                    // An admin changed settings: reload title, logo, banner, …
                    loadConfig();
                } else if (data.type === 'talkgroups') {
                    state.tgNames = data.data.names || {};
                    if (tgd.data) tgd.data.names = state.tgNames;
                    refreshTgViews();
                } else if (data.type === 'user_db_status') {
                    // User database refresh completed (success or failure)
                    state.user_db_status = data.data;
                    updateUserDbStatus(state.user_db_status);
                } else {
                    // Process event immediately for real-time updates
                    processEventUpdate(data);
                    handleEvent(data);
                }
            };
        }
        
        function formatDuration(seconds) {
            if (seconds >= 31536000) {  // 365 days
                const years = Math.floor(seconds / 31536000);
                const days = Math.floor((seconds % 31536000) / 86400);
                return `${years}y ${days}d`;
            } else if (seconds >= 86400) {  // 24 hours
                const days = Math.floor(seconds / 86400);
                const hours = Math.floor((seconds % 86400) / 3600);
                const minutes = Math.floor((seconds % 3600) / 60);
                return `${days}d ${hours}:${minutes.toString().padStart(2, '0')}`;
            } else {
                const hours = Math.floor(seconds / 3600);
                const minutes = Math.floor((seconds % 3600) / 60);
                const secs = Math.floor(seconds % 60);
                return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
            }
        }
        
        // ================= Login, user menu, admin area =================
        const ROLE_LABEL = { superadmin: 'Superadmin', admin: 'Admin', user: 'User' };

        async function api(method, url, body, raw, extraHeaders = {}) {
            const opts = { method, headers: { 'X-Dashboard': '1', ...extraHeaders }, credentials: 'same-origin' };
            if (raw) { opts.body = raw; opts.headers['Content-Type'] = raw.type || 'application/octet-stream'; }
            else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
            const r = await fetch(url, opts);
            let j = {};
            try { j = await r.json(); } catch (e) { /* empty body */ }
            if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
            return j;
        }

        function isAdmin() { return !!(state.me && (state.me.role === 'admin' || state.me.role === 'superadmin')); }
        function fmtAddr(addr, port) {
            if (!addr) return '<span class="hidden-ip" title="Visible to admins only">🔒 hidden</span>';
            return escapeHtml(port ? `${addr}:${port}` : addr);
        }
        function fmtTime(ts) {
            if (!ts) return '—';
            const d = new Date(ts * 1000);
            return d.toLocaleString([], { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
        }

        function toast(msg, kind) {
            let el = document.getElementById('toast');
            if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
            el.className = `toast show ${kind || ''}`;
            el.textContent = msg;
            clearTimeout(el._t);
            el._t = setTimeout(() => { el.className = 'toast'; }, 3200);
        }

        function openModal(html, cls, closable = true) {
            const modal = document.createElement('div');
            modal.className = 'modal-overlay';
            modal.innerHTML = `<div class="modal-content ${cls || ''}">${html}</div>`;
            const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
            const onKey = (e) => { if (e.key === 'Escape' && closable) modal._close(); };
            if (closable) modal.onclick = (e) => { if (e.target === modal) modal._close(); };
            document.addEventListener('keydown', onKey);
            modal._close = close;
            document.body.appendChild(modal);
            return modal;
        }

        async function loadMe() {
            try {
                const j = await fetch('/api/auth/me', { credentials: 'same-origin' }).then(r => r.json());
                state.me = j.user || null;
                state.publicDashboard = j.public_dashboard !== false;
            } catch (e) { state.me = null; }
            renderUserArea();
        }

        function reconnectWS() {
            clearTimeout(reconnectTimeout);
            if (ws) { ws.onclose = null; try { ws.close(); } catch (e) {} }
            connectWebSocket();
        }

        // ⚖️ Impressum & Datenschutz: Hinweisbalken für Admins, solange nicht bestätigt oder unvollständig; „!“ im Admin-Menü
        async function checkLegal() {
            if (!isAdmin() || !window.N8Legal) return;
            let d; try { d = await api('GET', '/api/admin/legal'); } catch (e) { return; }
            state.legalWarn = !!(d.warnings || []).length;
            N8Legal.banner(document.getElementById('legalBanner'), { req: api, onOpen: () => openAdmin('legal') });
        }

        // Abstürze (N8 Kit): Hinweisfenster nach der Anmeldung, bis die Befunde als gelesen markiert sind; Zähler im Admin-Menü
        async function checkCrashes() {
            const d = await N8Kit.sys.crashPopup({ req: api, open: () => openAdmin('sys-crashes'), onAck: () => { state.crashNew = 0; } });
            state.crashNew = d ? d.unacked || 0 : 0;
        }

        function renderUserArea() {
            if (isAdmin() && !state.crashChecked) { state.crashChecked = true; setTimeout(() => checkCrashes(), 900); setTimeout(() => checkLegal(), 1300); }
            if (!isAdmin()) { const lb = document.getElementById('legalBanner'); if (lb) lb.hidden = true; }
            if (!isAdmin()) state.crashChecked = false;
            if (isAdmin() && !state.updateChecked) { state.updateChecked = true; setTimeout(() => checkUpdate(), 400); }
            if (!isAdmin()) { state.updateChecked = false; const b = document.getElementById('updateBanner'); if (b) b.hidden = true; }
            if (typeof tgsUpdateVisibility === 'function' && state.config) tgsUpdateVisibility();
            const el = document.getElementById('userArea');
            if (!el) return;
            const adminTab = document.getElementById('mainTabAdmin');
            if (adminTab) adminTab.hidden = !isAdmin();
            // N8 Kit 1.6: 🔐 Login – or avatar + name ▾ (change password, admin area, log out), the same in every N8 system
            const u = state.me;
            N8Kit.userMenu(el, u && { name: u.display_name || u.username, role: u.role, sub: u.dmr_id ? 'DMR-ID ' + u.dmr_id : (u.display_name ? u.username : '') }, {
                btnClass: u ? 'hdr-btn user' : 'hdr-btn login', loginLabel: 'Log in', logoutLabel: 'Log out', roleLabel: u && (ROLE_LABEL[u.role] || u.role),
                avatar: u ? avatarHtml(u.dmr_id || 0, u.display_name || u.username, 23, u.dmr_id ? undefined : '') : '',
                onLogin: () => openLogin(), onLogout: logout,
                items: u ? [
                    { icon: '🔑', label: 'Change password', onClick: () => openPasswordDialog(), disabled: !!u.from_config },
                    { icon: '⚙️', label: 'Admin area', onClick: () => openAdmin(), hidden: !isAdmin(), sep: true },
                ] : [],
            });
        }
        document.addEventListener('click', (e) => {
            document.querySelectorAll('.user-menu.open').forEach(m => { if (!m.contains(e.target)) m.classList.remove('open'); });
        });

        function openLogin(gate = false) {
            N8Kit.login.open({
                logo: document.querySelector('.logo').src, title: document.getElementById('dashboardTitle').textContent,
                subtitle: gate ? 'Please log in to view the dashboard.' : 'Log in to see IP addresses and the admin area.',
                remember: 'Stay logged in', closable: !gate,
                submit: async v => {
                    const j = await api('POST', '/api/auth/login', { username: v.username, password: v.password, remember: v.remember });
                    state.me = j.user;
                    setTimeout(() => { renderUserArea(); reconnectWS(); toast(`Welcome, ${j.user.display_name || j.user.username}`, 'ok'); }, 0);
                },
            });
        }

        async function logout() {
            try { await api('POST', '/api/auth/logout'); } catch (e) {}
            state.me = null;
            renderUserArea();
            if (!state.publicDashboard) { location.reload(); return; }
            reconnectWS();
            toast('Logged out');
        }

        function openPasswordDialog() {
            openModal(`
                <form class="login-card" data-submit="changePassword" data-args='["@this"]'>
                    <h2>🔑 Change password</h2>
                    <input name="old" type="password" placeholder="Current password" autocomplete="current-password" required>
                    <input name="new" type="password" placeholder="New password (min. 8)" autocomplete="new-password" minlength="8" required>
                    <input name="new2" type="password" placeholder="Repeat new password" autocomplete="new-password" required>
                    <div class="form-error" hidden></div>
                    <button class="btn-primary" type="submit">Save</button>
                </form>`, 'small');
        }

        async function changePassword(form) {
            const err = form.querySelector('.form-error');
            err.hidden = true;
            if (form.new.value !== form.new2.value) { err.textContent = 'Passwords do not match.'; err.hidden = false; return; }
            try {
                await api('POST', '/api/auth/password', { old: form.old.value, new: form.new.value });
                form.closest('.modal-overlay').remove();
                toast('Password changed', 'ok');
            } catch (e) { err.textContent = e.message; err.hidden = false; }
        }

        // ---------- Admin area ----------
        // Admin menu: the same tree in every N8 system (N8 Kit) – Betrieb · Benutzer & Zugang · Darstellung · System
        function adminGroups() {
            const G = N8Kit.nav.GROUPS;
            return [
                { id: 'betrieb', label: G.betrieb, items: [{ id: 'settings', label: '⚙️ Settings', children: setChildren(false) },
                    { id: 'dmrset', label: '🛰️ DMR server', children: setChildren(true) }, { id: 'obp', label: '↔️ OpenBridge' },
                    { id: 'aprs', label: '📡 APRS', children: APRS_VIEWS.map(([k, l]) => ({ id: 'aprs:' + k, label: l })) },
                    { id: 'import', label: '📥 Import' }] },
                { id: 'zugang', label: G.zugang, items: [{ id: 'users', label: '👥 Benutzer' }, { id: 'sessions', label: '🔑 Sitzungen' }, { id: 'emergency', label: '🆘 Notzugang' }, { id: 'audit', label: '📜 Protokoll' }] },
                { id: 'darstellung', label: G.darstellung, items: [{ id: 'appearance', label: '🎨 Appearance' }, { id: 'liveview', label: '🧩 Live view' }, { id: 'links', label: '🔗 Links' },
                    { id: 'legal', label: '⚖️ Impressum & Datenschutz', ...(state.legalWarn ? { badge: '!', badgeClass: 'warn' } : {}) }] },
                { id: 'netz', label: G.netz, items: [{ id: 'ports', label: '🔌 Ports' }, { id: 'domains', label: '🔒 Domains & HTTPS' }, { id: 'crypto', label: '🔐 Verschlüsselung' }] },
                { id: 'system', label: G.system, items: [{ id: 'system', label: '🖥️ Server' }, ...N8Kit.nav.SYS_ITEMS.map(([id, label]) => ({ id, label, ...(id === 'sys-crashes' && state.crashNew ? { badge: String(state.crashNew), badgeClass: 'bad' } : {}) })),
                    { id: 'backup', label: '💾 Backup' }] },
            ];
        }
        const ADMIN_OLD = { updates: 'sys-update' };
        // the former side menu of the settings (Dashboard · DMR server) now hangs in the tree under ⚙️ Settings
        function setChildren(dmr) {
            return (setUi.sections || []).filter(x => !SET_CUSTOM.has(x.id) && !!x.dmr === dmr).map(x => ({ id: 'settings:' + x.id, label: x.title }));
        }

        // One line on top of the tabs that have no own heading
        const ADMIN_INTRO = {
            audit: ['📜 Log', 'Logins, failed attempts and every change in the admin area, with time, person and IP address.'],
            system: ['🖥️ Server', 'State of access and the DMR server, plus restart buttons. HTTPS, domains and ports are under 🌐 Network, ports & domains; update, services, permissions and keep-alive are the next entries of the menu.'],
        };

        function openAdmin(tab = 'users') {
            const open = document.getElementById('adminModal');
            if (open) { adminTab(tab); return; }
            const m = openModal(`
                <div class="admin-head">
                    <h2>⚙️ Admin area</h2>
                    <button class="modal-close" aria-label="Close" data-click="modalClose" data-args='["@this"]'>×</button>
                </div>
                <div class="hb-admin"><nav id="adminNav" aria-label="Admin"></nav><div class="admin-body" id="adminBody"></div></div>`, 'admin');
            m.id = 'adminModal';
            // Wie in N8 Crosslink (und allen N8-Systemen): der Adminbereich ist eine Seite unter der Kopfzeile über die ganze
            // Browser-Breite – kein schwebendes Fenster mehr. „Admin“ in der Menüleiste ist dabei hervorgehoben.
            m.classList.add('admin-dock');
            document.querySelector('body > .container').appendChild(m);
            document.body.classList.add('admin-open');
            showTab(currentTab(), false);     // markiert „Admin“ und blendet die Seiten aus
            window.scrollTo(0, 0);
            // unsaved appearance changes are only a preview: closing restores the saved look
            const close = m._close;
            m._close = () => { close(); document.body.classList.remove('admin-open'); showTab(currentTab(), false); loadConfig(); };
            adminTab(tab);
        }

        async function adminTab(tab) {
            tab = ADMIN_OLD[tab] || tab;
            let [base, sub] = tab.split(':');
            if (base === 'dmrset') {                    // 🛰️ DMR server = the DMR sections of the settings
                if (!setUi.sections) { try { await loadSettingsData(); } catch (e) { /* shown by adminSettings */ } }
                const first = setChildren(true)[0];
                tab = first ? first.id : 'settings'; [base, sub] = tab.split(':');
            }
            if (!adminGroups().some(g => g.items.some(i => i.id === base))) { tab = base = 'users'; sub = ''; }
            const nav = document.getElementById('adminNav');
            const drawNav = () => { if (nav) N8Kit.nav.tree(nav, adminGroups(), { active: tab, key: 'hb4-admin', onSelect: adminTab }); };
            drawNav();
            if (base !== 'appearance' && document.getElementById('apForm')) loadConfig();
            const body = document.getElementById('adminBody');
            if (!body) return;
            // a child of the open page: only switch the section, nothing to load again
            if (sub && body.dataset.tab === base && base === 'settings' && document.getElementById('setPanel')) { setShow(sub); body.scrollTop = 0; return; }
            if (sub && body.dataset.tab === base && base === 'aprs' && document.getElementById('aprsPanel')) { aprsShow(sub); body.scrollTop = 0; return; }
            if (base === 'settings' && sub) setUi.current = sub;
            if (base === 'aprs') aprsUi.view = sub || 'overview';
            body.dataset.tab = base;
            body.classList.remove('n8-sys');
            body.scrollTop = 0;
            if (base.startsWith('sys-')) { loadSysView(body, base.slice(4)); return; }
            // 👥 Benutzer & 🔑 Sitzungen (Vorbild für alle N8-Systeme) und 🔌 Ports & 🔒 Domains (Vorbild N8 Crosslink): N8 Kit 1.4
            if (base === 'users' || base === 'sessions') { N8Kit.access.view(body, base, accessOpts()); return; }
            if (base === 'ports' || base === 'domains' || base === 'crypto') { N8Kit.net.view(body, base, { req: api, toast: (m, bad) => toast(m, bad ? 'err' : 'ok') }); return; }
            // ⚖️ Impressum & Datenschutz (N8 Legal) – gleich in allen N8-Systemen
            if (base === 'emergency') { N8Emergency.view(body, { req: api, toast: (m, bad) => toast(m, bad ? 'err' : 'ok') }); return; }
            // 🧩 Live-Ansicht (1.28): Blöcke und Anordnung je Gerät wie im N8 Client, Design des Funkgeräts wie im N8-HotSpot
            if (base === 'liveview') { N8Live.adminView(body, { req: api, toast: (m, bad) => toast(m, bad ? 'err' : 'ok'), onSaved: j => afterSettingsSaved(j) })
                .catch(e => { body.innerHTML = `<div class="form-error">${escapeHtml(e.message)}</div>`; }); return; }
            if (base === 'legal') { N8Legal.view(body, { req: api, toast: (m, bad) => toast(m, bad ? 'err' : 'ok'), onChange: checkLegal }); return; }
            body.innerHTML = '<div class="muted">Loading…</div>';
            try {
                const intro = ADMIN_INTRO[base] ? `<div class="tab-intro"><h3 class="set-panel-title">${ADMIN_INTRO[base][0]}</h3>
                    <p class="set-panel-help">${ADMIN_INTRO[base][1]}</p></div>` : '';
                body.innerHTML = intro + await ({ users: adminUsers, settings: adminSettings, appearance: adminAppearance,
                                          links: adminLinks, obp: adminObp, aprs: adminAprs, backup: adminBackup, import: adminImport, sessions: adminSessions,
                                          audit: adminAudit, system: adminSystem })[base]();
                if (base === 'settings' && !sub) { tab = 'settings:' + setUi.current; }
                if (base === 'settings' || base === 'aprs') drawNav();      // the sections are known now
            } catch (e) { body.innerHTML = `<div class="form-error">${escapeHtml(e.message)}</div>`; }
        }

        let backupPreview = null;
        function backupSize(bytes) {
            return bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(2) + ' GiB'
                : (bytes / 1024 ** 2).toFixed(2) + ' MiB';
        }
        async function adminBackup() {
            backupPreview = null;
            if (state.me.role !== 'superadmin') return '<p>Vollständige Backups enthalten alle Zugangsdaten. Dieser Bereich ist dem Superadmin vorbehalten.</p>';
            const [st, auto] = await Promise.all([api('GET', '/api/admin/backup'), api('GET', '/api/admin/autobackup')]);
            const busy = st.busy || ['queued', 'running'].includes(st.restore.state);
            return `<div class="backup-panel"><div class="tab-intro"><h3 class="set-panel-title">💾 Backup</h3>
                <p class="set-panel-help">Sichere deine HBlink4-Installation und übertrage sie auf einen anderen HBlink4-Server.
                Enthalten sind Programmcode, Konfigurationen, Benutzer, Zugangsdaten, Datenbanken, APRS-Daten und eigene Dateien.</p></div>
                <div class="ap-card"><h3>Backup erstellen</h3>
                    <p>Das Archiv enthält vertrauliche Daten und ist nicht verschlüsselt. Bewahre es sicher auf.
                    Python-Umgebungen werden auf dem Ziel neu erstellt. Betriebssystem, Firewall und DNS gehören nicht zum Backup.</p>
                    <button class="btn-s btn-primary" data-click="createFullBackup" data-args='["@this"]' ${busy ? 'disabled' : ''}>💾 Backup erstellen und herunterladen</button>
                    <p id="backupCreateProgress" role="status" aria-live="polite"></p></div>
                <div class="ap-card"><h3>Gespeicherte Backups</h3>
                    ${st.archives.length ? '<ul>' + st.archives.map(a => `<li>${escapeHtml(new Date(a.created_at * 1000).toLocaleString())} · ${backupSize(a.size)} ·
                        <a href="/api/admin/backup/download/${encodeURIComponent(a.name)}" download>${escapeHtml(a.name.startsWith('before-restore-') ? 'Automatische Sicherung vor Wiederherstellung' : a.name.endsWith('.age') ? 'Verschlüsseltes AutoBackup herunterladen' : 'Backup herunterladen')}</a>
                        <button type="button" class="btn-s" data-backup-name="${escapeHtml(a.name)}" aria-label="${escapeHtml('Lokales Backup löschen: ' + a.name)}"
                            data-click="deleteFullBackup" data-args='["@this"]' ${busy ? 'disabled' : ''}>Löschen</button></li>`).join('') + '</ul>' : '<p>Noch keine Backups vorhanden.</p>'}
                    <p>Löschen entfernt nur die lokale Backup-Datei. Kopien auf SFTP oder Google Drive bleiben erhalten.</p>
                </div>
                ${autoBackupHtml(auto)}
                <div class="ap-card"><h3>Backup wiederherstellen</h3>
                    <p>Die Wiederherstellung ersetzt diese HBlink4-Installation. Vorher wird automatisch ein Backup des aktuellen Zustands erstellt.
                    Bei einem Fehler wird der vorherige Zustand zurückgespielt. Anschließend meldest du dich mit dem Benutzerkonto des Quellservers an.</p>
                    <p>Der Zielserver benötigt Linux mit systemd und Python ab 3.9. Bei abweichender Python-Version werden Code und gespeicherte Paketversionen vor dem Stoppen der Dienste auf Kompatibilität geprüft.
                    Beide Dienste werden während der Wiederherstellung unterbrochen. Das kann durch die Installation der Python-Pakete mehrere Minuten dauern.</p>
                    ${st.can_restore ? '' : `<p class="form-error">Der Diensthelfer fehlt. Einmal im HBlink4-Verzeichnis auf dem Zielserver ausführen:</p>
                        <pre><code>${escapeHtml(st.install_command)}</code></pre><p>Danach diesen Bereich aktualisieren.</p>`}
                    <label>Backup-Datei (.tar.gz oder .tar.gz.age, maximal ${backupSize(st.max_upload_bytes)})
                        <input type="file" accept=".tar.gz,.age,application/gzip,application/octet-stream" id="backupUpload" ${busy ? 'disabled' : ''}></label>
                    <label>Bei verschlüsselten AutoBackups: separater Wiederherstellungsschlüssel (.agekey)
                        <input type="file" accept=".agekey,.txt" id="backupRecoveryKey" ${busy ? 'disabled' : ''}></label>
                    <button class="btn-s" data-click="inspectFullBackup" data-args='["@this"]' ${busy ? 'disabled' : ''}>Datei hochladen und prüfen</button>
                    <p id="backupUploadProgress" role="status" aria-live="polite"></p>
                    <div id="backupPreview"></div>
                    <form data-submit="restoreFullBackup" data-args='["@this"]'>
                        <p><label>Dein aktuelles Superadmin-Passwort <input name="password" type="password" autocomplete="current-password" required ${busy ? 'disabled' : ''}></label></p>
                        <p><label>Zur Bestätigung RESTORE eingeben <input name="confirmation" autocomplete="off" pattern="RESTORE" required ${busy ? 'disabled' : ''}></label></p>
                        <button class="btn-s btn-primary" id="backupRestoreButton" disabled data-helper="${st.can_restore ? 'yes' : 'no'}">Geprüftes Backup wiederherstellen</button>
                    </form>
                    <p id="backupRestoreProgress" role="status" aria-live="polite">${escapeHtml(st.restore.message || '')}</p>
                    <button class="btn-s" data-click="adminTab" data-args='["backup"]'>⟳ Aktualisieren</button>
                </div></div>`;
        }
        async function deleteFullBackup(btn) {
            const name = btn.dataset.backupName;
            if (!window.confirm(`Lokales Backup endgültig löschen?\n\n${name}\n\nKopien auf SFTP oder Google Drive bleiben erhalten.`)) return;
            btn.disabled = true;
            try {
                await api('DELETE', '/api/admin/backup/' + encodeURIComponent(name), {confirmation: name});
                toast('Lokales Backup gelöscht.', 'ok');
                adminTab('backup');
            } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
        }
        async function createFullBackup(btn) {
            btn.disabled = true;
            const progress = document.getElementById('backupCreateProgress');
            progress.textContent = 'Backup wird erstellt. Dieses Fenster geöffnet lassen.';
            try {
                const result = await api('POST', '/api/admin/backup/create', {});
                progress.textContent = `Backup erstellt (${backupSize(result.size)}). Download wird gestartet.`;
                const link = document.createElement('a');
                link.href = '/api/admin/backup/download/' + encodeURIComponent(result.name);
                link.download = result.name;
                link.textContent = 'Backup erneut herunterladen';
                progress.append(' ', link);
                link.click();
            } catch (e) { progress.textContent = e.message; }
            finally { btn.disabled = false; }
        }
        async function inspectFullBackup(btn) {
            const file = document.getElementById('backupUpload').files[0];
            if (!file) { toast('Wähle zuerst eine Backup-Datei.', 'err'); return; }
            if (file.size > 2 * 1024 ** 3 + 1024 ** 2) { toast('Die Datei ist größer als 2 GiB.', 'err'); return; }
            backupPreview = null;
            const restoreBtn = document.getElementById('backupRestoreButton');
            restoreBtn.disabled = true;
            btn.disabled = true;
            document.getElementById('backupPreview').textContent = '';
            const progress = document.getElementById('backupUploadProgress');
            progress.textContent = 'Archiv wird hochgeladen und vollständig geprüft …';
            try {
                const key = document.getElementById('backupRecoveryKey').files[0];
                if (key && !backupSecureTransport()) throw new Error('Wiederherstellungsschlüssel nur über HTTPS oder einen lokalen SSH-Tunnel übertragen.');
                const headers = key ? {'X-Backup-Key': (await api('POST', '/api/admin/backup/recovery-key', undefined, key)).token} : {};
                backupPreview = await api('POST', '/api/admin/backup/inspect', undefined, file, headers);
                const b = backupPreview.backup;
                document.getElementById('backupPreview').textContent = `Geprüft: ${new Date(b.created_at).toLocaleString()} · Version ${b.version.version || b.version.label || 'unbekannt'} · Python ${b.python} · ${b.files} Dateien · ${backupSize(b.unpacked_bytes)} entpackt`;
                progress.textContent = 'Prüfsummen, Dateipfade und Datenbanken sind gültig. Es wurde noch nichts wiederhergestellt.' +
                    (b.python_migration ? ` Python im Backup: ${b.python}; Ziel: ${b.target_python}. Vor dem Stoppen der Dienste werden Code und gespeicherte Paketversionen mit Ziel-Python geprüft.` : '');
                restoreBtn.disabled = restoreBtn.dataset.helper !== 'yes';
            } catch (e) { progress.textContent = e.message; }
            finally { btn.disabled = false; }
        }
        async function restoreFullBackup(form) {
            if (!backupPreview) return;
            const progress = document.getElementById('backupRestoreProgress');
            const btn = document.getElementById('backupRestoreButton');
            btn.disabled = true;
            try {
                await api('POST', '/api/admin/backup/restore', {token: backupPreview.token,
                    password: form.elements.password.value, confirmation: form.elements.confirmation.value});
                form.elements.password.value = '';
                form.querySelectorAll('input').forEach(el => el.disabled = true);
                progress.textContent = 'Wiederherstellung gestartet. Beide Dienste werden neu gestartet. Lade die Seite nach Abschluss neu und melde dich mit dem Konto des Quellservers an. Bei einem Fehler startet der vorherige Zustand wieder; die Meldung steht nach der Anmeldung hier.';
            } catch (e) { progress.textContent = e.message; btn.disabled = false; }
        }

        let autoBackupConfig = null;
        function backupSecureTransport() { return location.protocol === 'https:' || ['localhost','127.0.0.1','[::1]'].includes(location.hostname); }
        function autoBackupHtml(status) {
            autoBackupConfig = status.config;
            const cfg = status.config, st = status.state || {};
            const history = (st.history || []).slice(0, 5).map(h => `<li>${escapeHtml(new Date(h.at * 1000).toLocaleString())}: ${escapeHtml(h.status)} ${escapeHtml(h.error || '')}</li>`).join('');
            const title = `<h3>⏱️ AutoBackup</h3><p>Vollständige Backups nach Zeitplan erstellen, verschlüsseln und nach SFTP oder Google Drive übertragen.
                Der Zeitplan läuft im Dashboard-Dienst, auch ohne geöffneten Browser. AutoBackup-Zugangsdaten werden verschlüsselt gespeichert;
                der Wiederherstellungsschlüssel bleibt außerhalb der Programmdaten.</p>
                ${backupSecureTransport() ? '' : '<p class="form-error">Für Zugangsdaten und Schlüsselexport HTTPS oder einen lokalen SSH-Tunnel verwenden.</p>'}`;
            if (!status.ready) return `<div class="ap-card">${title}<p class="form-error">${escapeHtml(status.error)}</p>
                <pre><code>sudo ./scripts/install_autobackup.sh</code></pre><p>Danach diesen Bereich aktualisieren.</p></div>`;
            if (status.locked) return `<div class="ap-card">${title}<p class="form-error">${escapeHtml(status.error)}</p>
                <form data-submit="unlockAutoBackup" data-args='["@this"]'>
                    <label>Ursprünglicher Wiederherstellungsschlüssel <input name="key" type="file" accept=".agekey,.txt" required></label>
                    <label>Aktuelles Superadmin-Passwort <input name="password" type="password" autocomplete="current-password" required></label>
                    <button class="btn-s" type="submit">Gespeicherte Ziele entsperren</button>
                </form><p>Nach dem Entsperren den Schlüssel dieses Servers exportieren und den Zeitplan neu aktivieren.</p>
                <form data-submit="resetAutoBackup" data-args='["@this"]'>
                    <label>Alternativ neu einrichten: RESET eingeben <input name="confirmation" pattern="RESET" required></label>
                    <label>Superadmin-Passwort <input name="password" type="password" autocomplete="current-password" required></label>
                    <button class="btn-s" type="submit">Ziele und Zeitplan zurücksetzen</button>
                </form><p>Vorhandene Backup-Dateien bleiben erhalten.</p></div>`;
            return `<div class="ap-card">${title}
                <p><b>Status:</b> ${escapeHtml(st.status || 'idle')} · Letzter Erfolg: ${st.last_success ? escapeHtml(new Date(st.last_success * 1000).toLocaleString()) : 'noch keiner'}
                · Nächster Termin: ${status.next_due ? escapeHtml(new Date(status.next_due * 1000).toLocaleString()) : 'deaktiviert'}
                ${st.error ? '<br><span class="form-error">' + escapeHtml(st.error) + '</span>' : ''}</p>
                <p>Die Ziele verwenden einen eigenen Unterordner <code>hblink4-${escapeHtml(status.instance)}</code> für diesen Server.</p>
                <form data-submit="exportAutoBackupKey" data-args='["@this"]'>
                    <label>Superadmin-Passwort zum Schlüsselexport <input name="password" type="password" autocomplete="current-password" required></label>
                    <button class="btn-s" type="submit">Wiederherstellungsschlüssel herunterladen</button>
                </form><p>${cfg.key_exported ? '✓ Schlüssel wurde exportiert.' : 'Zuerst den Schlüssel exportieren.'} Außerhalb dieses Servers sicher aufbewahren; ohne ihn sind die AutoBackups nicht entschlüsselbar.</p>
                <form id="autoBackupForm" data-submit="saveAutoBackup" data-args='["@this"]'>
                    <label><span><input name="enabled" type="checkbox" ${cfg.enabled ? 'checked' : ''} style="width:auto"> AutoBackup aktivieren</span></label>
                    <div class="auto-backup-grid">
                        <label>Rhythmus <select name="frequency"><option value="daily" ${cfg.frequency === 'daily' ? 'selected' : ''}>Täglich</option><option value="weekly" ${cfg.frequency === 'weekly' ? 'selected' : ''}>Wöchentlich</option></select></label>
                        <label>Uhrzeit <input name="at" type="time" value="${escapeHtml(cfg.at)}" required></label>
                        <label>Zeitzone <input name="timezone" value="${escapeHtml(cfg.timezone)}" placeholder="Europe/Stockholm" required></label>
                        <label>Wochentag <select name="weekday">${['Montag','Dienstag','Mittwoch','Donnerstag','Freitag','Samstag','Sonntag'].map((d,i) => `<option value="${i}" ${cfg.weekday === i ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
                        <label>Tägliche Stände aufbewahren <input name="keep_daily" type="number" min="1" max="90" value="${cfg.keep_daily}"></label>
                        <label>Wöchentliche Stände aufbewahren <input name="keep_weekly" type="number" min="0" max="52" value="${cfg.keep_weekly}"></label>
                        <label>Übertragungsgrenze (MiB/s) <input name="bandwidth_mib" type="number" min="1" max="100" value="${cfg.bandwidth_mib}"></label>
                    </div>
                    <div id="autoBackupTargets">${cfg.targets.map(autoBackupTargetHtml).join('')}</div>
                    <p><button class="btn-s" type="button" data-click="addAutoBackupTarget" data-args='["sftp"]'>＋ SFTP-Ziel</button>
                    <button class="btn-s" type="button" data-click="addAutoBackupTarget" data-args='["drive"]'>＋ Google Drive</button></p>
                    <button class="btn-s btn-primary" type="submit">AutoBackup-Einstellungen speichern</button>
                </form>
                <p>Leere Passwort-/Tokenfelder behalten gespeicherte Werte. Alte Stände werden erst nach erfolgreichem Upload und Inhaltsprüfung bereinigt; manuelle Backups bleiben erhalten.</p>
                <button class="btn-s" data-click="runAutoBackup" data-args='["@this"]' ${st.status === 'running' ? 'disabled' : ''}>Verschlüsseltes Backup jetzt ausführen</button>
                <button class="btn-s" data-click="adminTab" data-args='["backup"]'>Status aktualisieren</button>
                <p id="autoBackupProgress" role="status" aria-live="polite"></p><ul>${history}</ul>
                </div>`;
        }
        function autoBackupTargetHtml(t) {
            const input = (name, label, secret = false, fallback = '') => `<label>${label}<input name="${name}" ${secret ? 'type="password" autocomplete="new-password"' : ''}
                value="${secret ? '' : escapeHtml(t[name] == null ? fallback : t[name])}" placeholder="${secret && t[name + '_set'] ? 'Gespeichert – leer lassen zum Beibehalten' : ''}"></label>`;
            return `<fieldset class="auto-backup-target" data-id="${escapeHtml(t.id)}" data-type="${escapeHtml(t.type)}"><legend>${t.type === 'drive' ? 'Google Drive' : 'SFTP'}</legend>
                ${input('label','Zielname')}${input('path','Zielordner',false,'HBlink4Backups')}
                <label><span><input name="target_enabled" type="checkbox" ${t.enabled !== false ? 'checked' : ''} style="width:auto"> Ziel aktiv</span></label>
                ${t.type === 'sftp' ? `${input('host','SFTP-Host')}${input('port','Port',false,'22')}${input('user','SFTP-Benutzer')}
                    ${input('password','SFTP-Passwort',true)}${input('key_file','Oder: SSH-Schlüsseldatei auf dem Server (absoluter Pfad)')}
                    <label>Geprüfter SSH-Hostschlüssel (OpenSSH known_hosts-Zeile)<textarea name="known_hosts" rows="3">${escapeHtml(t.known_hosts || '')}</textarea></label>
                    <p>Hostschlüssel vorab mit dem Serverbetreiber prüfen. SSH-Schlüsseldateien müssen für den Dashboard-Dienstbenutzer lesbar sein.</p>` :
                    `${input('client_id','Eigene Google OAuth Client ID')}${input('client_secret','OAuth Client Secret',true)}${input('token','OAuth Token-JSON mit refresh_token',true)}${input('folder_id','Folder ID (optional)')}
                    <p>Auf einem Computer mit Browser <code>rclone config</code> ausführen: Google Drive, eigener OAuth-Client und Scope <code>drive.file</code>.
                    Das Token-JSON hier eintragen. <a href="https://rclone.org/drive/#making-your-own-client-id" target="_blank" rel="noopener">OAuth-Anleitung</a>.
                    Ohne Folder ID wird der Zielordner automatisch angelegt.</p>`}
                <button class="btn-s" type="button" data-click="testAutoBackupTarget" ${ACT(t.id, '@this')}>Gespeichertes Ziel testen</button>
                <button class="btn-s" type="button" data-click="removeClosest" data-args='["@this","fieldset"]'>Ziel entfernen</button></fieldset>`;
        }
        function addAutoBackupTarget(type) {
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            const id = Array.from(bytes).map(b => b.toString(16).padStart(2,'0')).join('');
            document.getElementById('autoBackupTargets').insertAdjacentHTML('beforeend', autoBackupTargetHtml({id,type,enabled:true,label:'',path:'HBlink4Backups'}));
        }
        async function saveAutoBackup(form) {
            if (!backupSecureTransport()) { toast('Zugangsdaten nur über HTTPS oder einen lokalen SSH-Tunnel speichern.','err'); return; }
            const value = {};
            for (const key of ['frequency','at','timezone','weekday','keep_daily','keep_weekly','bandwidth_mib']) value[key] = form.elements[key].value;
            value.enabled = form.elements.enabled.checked;
            value.targets = Array.from(form.querySelectorAll('fieldset[data-id]')).map(el => {
                const t = {id:el.dataset.id,type:el.dataset.type};
                el.querySelectorAll('[name]').forEach(input => { t[input.name === 'target_enabled' ? 'enabled' : input.name] = input.type === 'checkbox' ? input.checked : input.value; });
                return t;
            });
            try { await api('POST','/api/admin/autobackup/config',value); toast('AutoBackup gespeichert.','ok'); adminTab('backup'); }
            catch(e) { toast(e.message,'err'); }
        }
        async function exportAutoBackupKey(form) {
            if (!backupSecureTransport()) { toast('Schlüssel nur über HTTPS oder einen lokalen SSH-Tunnel exportieren.','err'); return; }
            const btn = form.querySelector('button'); btn.disabled = true;
            try {
                const response = await fetch('/api/admin/autobackup/key',{method:'POST',credentials:'same-origin',
                    headers:{'X-Dashboard':'1','Content-Type':'application/json'},body:JSON.stringify({password:form.elements.password.value})});
                if (!response.ok) { const error = await response.json(); throw new Error(error.error || 'Export fehlgeschlagen'); }
                const url = URL.createObjectURL(await response.blob());
                const a = document.createElement('a'); a.href=url; a.download='HBlink4-Wiederherstellung.agekey'; a.click();
                setTimeout(() => URL.revokeObjectURL(url),60000); form.elements.password.value='';
                toast('Schlüssel heruntergeladen. Außerhalb dieses Servers aufbewahren.','ok'); adminTab('backup');
            } catch(e) { toast(e.message,'err'); } finally { btn.disabled=false; }
        }
        async function testAutoBackupTarget(id,btn) {
            btn.disabled=true;
            try { await api('POST','/api/admin/autobackup/test/'+encodeURIComponent(id),{}); toast('Schreiben, Lesen und Löschen erfolgreich.','ok'); }
            catch(e) { toast(e.message,'err'); } finally { btn.disabled=false; }
        }
        async function runAutoBackup(btn) {
            btn.disabled=true;
            try { await api('POST','/api/admin/autobackup/run',{}); document.getElementById('autoBackupProgress').textContent='AutoBackup läuft im Hintergrund. Status nach Abschluss aktualisieren.'; }
            catch(e) { toast(e.message,'err'); btn.disabled=false; }
        }
        async function unlockAutoBackup(form) {
            if (!backupSecureTransport()) { toast('Schlüssel nur über HTTPS oder einen lokalen SSH-Tunnel übertragen.','err'); return; }
            try {
                const key=await api('POST','/api/admin/backup/recovery-key',undefined,form.elements.key.files[0]);
                await api('POST','/api/admin/autobackup/unlock',{key_token:key.token,password:form.elements.password.value});
                toast('Ziele entsperrt. Schlüssel dieses Servers exportieren und Zeitplan neu aktivieren.','ok'); adminTab('backup');
            } catch(e) { toast(e.message,'err'); }
        }
        async function resetAutoBackup(form) {
            if (!backupSecureTransport()) { toast('Nur über HTTPS oder einen lokalen SSH-Tunnel zurücksetzen.','err'); return; }
            try { await api('POST','/api/admin/autobackup/reset',{confirmation:form.elements.confirmation.value,password:form.elements.password.value}); adminTab('backup'); }
            catch(e) { toast(e.message,'err'); }
        }

        async function adminUsers() {
            const { users } = await api('GET', '/api/admin/users');
            const superMe = state.me.role === 'superadmin';
            const roleOpts = (sel) => `<option value="user" ${sel === 'user' ? 'selected' : ''}>User</option>` +
                (superMe ? `<option value="admin" ${sel === 'admin' ? 'selected' : ''}>Admin</option>` : '');
            const rows = users.map(u => {
                const locked = u.role === 'superadmin' || (u.role === 'admin' && !superMe);
                return `
                <tr data-id="${u.id}" class="${u.disabled ? 'is-disabled' : ''}">
                    <td><span class="lh-user">${avatarHtml(u.dmr_id || 0, u.display_name || u.username, 26, u.dmr_id ? undefined : '')}
                        <span><b>${escapeHtml(u.username)}</b>${u.display_name ? `<br><small class="muted">${escapeHtml(u.display_name)}</small>` : ''}</span></span></td>
                    <td><span class="role-tag role-${u.role}">${ROLE_LABEL[u.role]}</span>${u.disabled ? ' <span class="role-tag role-off">disabled</span>' : ''}</td>
                    <td>${u.dmr_id || '—'}</td>
                    <td>${fmtTime(u.last_login)}</td>
                    <td class="actions">${locked
                        ? `<small class="muted">${u.role === 'superadmin' ? 'config.json' : 'superadmin only'}</small>`
                        : `<button class="btn-s" data-click="editUserRow" ${ACT(u.id)}>Edit</button>`}</td>
                </tr>
                <tr class="edit-row" id="edit-${u.id}" hidden><td colspan="5">
                    <form class="inline-form" data-submit="saveUser" ${ACT(u.id, '@this')}>
                        <input name="display_name" placeholder="Display name" value="${escapeHtml(u.display_name)}">
                        <input name="dmr_id" placeholder="DMR-ID" inputmode="numeric" value="${u.dmr_id || ''}">
                        <input name="password" type="password" placeholder="New password (optional)" autocomplete="new-password">
                        <select name="role">${roleOpts(u.role)}</select>
                        <label class="check"><input type="checkbox" name="disabled" ${u.disabled ? 'checked' : ''}> disabled</label>
                        <button class="btn-primary btn-s" type="submit">Save</button>
                        <button class="btn-s danger" type="button" data-click="deleteUser" ${ACT(u.id, '@this')}>Delete</button>
                    </form>
                </td></tr>`;
            }).join('');
            return `
                <form class="inline-form create" data-submit="createUser" data-args='["@this"]'>
                    <input name="username" placeholder="Username" required autocomplete="off">
                    <input name="display_name" placeholder="Display name">
                    <input name="dmr_id" placeholder="DMR-ID" inputmode="numeric">
                    <input name="password" type="password" placeholder="Password (min. 8)" minlength="8" required autocomplete="new-password">
                    <select name="role">${roleOpts('user')}</select>
                    <button class="btn-primary btn-s" type="submit">＋ Add user</button>
                </form>
                <table class="admin-table">
                    <thead><tr><th>User</th><th>Role</th><th>DMR-ID</th><th>Last login</th><th></th></tr></thead>
                    <tbody>${rows}</tbody>
                </table>
                <p class="muted small">Admins see IP addresses and manage users and settings. Only the superadmin
                (set in <code>dashboard/config.json</code>) can create admins.</p>`;
        }

        function accessOpts() {
            return {
                req: api, me: state.me || {}, fields: ['display_name', 'dmr_id'], toast: (m, bad) => toast(m, bad ? 'err' : 'ok'),
                roles: [{ id: 'superadmin', label: 'Superadmin', assign: 'none' }, { id: 'admin', label: 'Admin', assign: 'superadmin' }, { id: 'user', label: 'Benutzer', assign: 'all' }],
                avatar: u => avatarHtml(u.dmr_id || 0, u.display_name || u.username, 26, u.dmr_id ? undefined : ''),
                locked: (u, me) => u.role === 'superadmin' ? 'config.json' : (u.role === 'admin' && me.role !== 'superadmin' ? 'nur Superadmin' : ''),
                note: 'Admins sehen IP-Adressen und verwalten Benutzer und Einstellungen. Nur der Superadmin (in dashboard/config.json) legt Admins an.',
            };
        }

        function editUserRow(id) {
            const row = document.getElementById(`edit-${id}`);
            row.hidden = !row.hidden;
        }

        function formData(form) {
            const d = {};
            for (const el of form.elements) {
                if (!el.name) continue;
                d[el.name] = el.type === 'checkbox' ? el.checked : el.value.trim();
            }
            return d;
        }

        async function createUser(form) {
            try {
                const d = formData(form);
                await api('POST', '/api/admin/users', { ...d, dmr_id: d.dmr_id || null });
                toast(`User ${d.username} created`, 'ok');
                adminTab('users');
            } catch (e) { toast(e.message, 'err'); }
        }

        async function saveUser(id, form) {
            const d = formData(form);
            const changes = { display_name: d.display_name, dmr_id: d.dmr_id || null, role: d.role, disabled: d.disabled };
            if (d.password) changes.password = d.password;
            try {
                await api('PATCH', `/api/admin/users/${id}`, changes);
                toast('Saved', 'ok');
                adminTab('users');
            } catch (e) { toast(e.message, 'err'); }
        }

        async function deleteUser(id, btn) {
            if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = 'Really delete?'; return; }
            try {
                await api('DELETE', `/api/admin/users/${id}`);
                toast('User deleted', 'ok');
                adminTab('users');
            } catch (e) { toast(e.message, 'err'); }
        }

        function shortUA(ua) {
            if (!ua) return '—';
            const b = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
            const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
            return `${b}${os ? ' · ' + os : ''}`;
        }

        async function adminSessions() {
            const { sessions } = await api('GET', '/api/admin/sessions');
            const tokens = '';
            if (!sessions.length) return '<div class="muted">No active sessions.</div>' + tokens;
            return `<table class="admin-table">
                <thead><tr><th>User</th><th>IP</th><th>Browser</th><th>Last active</th><th>Expires</th><th></th></tr></thead>
                <tbody>${sessions.map(s => `<tr>
                    <td><b>${escapeHtml(s.username)}</b> <span class="role-tag role-${s.role}">${ROLE_LABEL[s.role]}</span></td>
                    <td><code>${escapeHtml(s.ip)}</code></td><td>${escapeHtml(shortUA(s.user_agent))}</td>
                    <td>${fmtTime(s.last_seen)}</td><td>${fmtTime(s.expires_at)}</td>
                    <td class="actions"><button class="btn-s danger" data-click="revokeSession" ${ACT(s.id)}>Revoke</button></td>
                </tr>`).join('')}</tbody></table>` + tokens;
        }

        async function revokeSession(id) {
            try { await api('DELETE', `/api/admin/sessions/${id}`); toast('Session revoked', 'ok'); adminTab('sessions'); }
            catch (e) { toast(e.message, 'err'); }
        }

        // ---------- Settings (SQLite) ----------
        let _sysInfo = null;

        // ================= Settings: sub navigation, dependencies, advanced options =================
        // Sections with their own admin tab are not listed here.
        const SET_CUSTOM = new Set(['https', 'appearance', 'live', 'links', 'dmr_obp', 'aprs_server', 'aprs_uplink', 'aprs_daprs', 'dmr_daprs', 'aprs_map', 'aprs_sites']);
        const setUi = { sections: null, current: null, advanced: false };

        function setIcon(title) { const m = title.match(/^(\S+)\s/); return m ? m[1] : '•'; }
        function setName(title) { return title.replace(/^\S+\s/, ''); }

        function settingInput(f, opts = {}) {
            const id = `set-${f.key.replace(/\./g, '-')}`;
            const v = f.value;
            const name = `name="${escapeHtml(f.key)}" id="${id}" data-kind="${f.kind}"`;
            let input;
            if (f.kind === 'bool') {
                input = `<label class="switch"><input type="checkbox" ${name} ${v ? 'checked' : ''}><span></span></label>`;
            } else if (f.kind === 'longtext') {
                input = `<textarea ${name} rows="3">${escapeHtml(v ?? '')}</textarea>`;
            } else if (f.kind === 'choice') {
                input = `<select ${name}>${f.choices.map(([val, label]) =>
                    `<option value="${escapeHtml(val)}" ${val === v ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select>`;
            } else if (f.kind === 'countries') {
                input = `<input ${name} value="${escapeHtml(Array.isArray(v) ? v.join(', ') : (v || ''))}">`;
            } else if ((f.kind === 'int' || f.kind === 'float') && opts.slider) {
                input = `<span class="range-wrap"><input type="range" ${name} min="${f.min}" max="${f.max}" step="1" value="${escapeHtml(v)}"
                           data-input="rangeOut" data-args='["@this"]'><output>${escapeHtml(v)}</output></span>`;
            } else if (f.kind === 'int' || f.kind === 'float') {
                input = `<input type="number" ${name} min="${f.min}" max="${f.max}" step="${f.kind === 'float' ? '0.1' : '1'}" value="${escapeHtml(v)}">`;
            } else if (f.kind === 'password') {
                input = `<span class="pw-wrap"><input type="password" ${name} value="${escapeHtml(v ?? '')}" autocomplete="off">
                         <button type="button" class="btn-s pw-eye" title="Show/hide" data-click="pwEye" data-args='["@this"]'>👁</button></span>`;
            } else if (f.kind === 'tglist') {
                const txt = v === null || v === undefined ? 'all' : (Array.isArray(v) && v.length === 0 ? 'none' : (v || []).join(', '));
                input = `<input ${name} value="${escapeHtml(txt)}" placeholder="e.g. 262, 2620 · all · none">`;
            } else if (f.kind === 'json') {
                input = `<textarea ${name} class="json-edit" rows="${Array.isArray(v) && v.length ? 7 : 2}" spellcheck="false">${escapeHtml(JSON.stringify(v ?? [], null, 2))}</textarea>`;
            } else if (f.kind === 'time') {
                input = `<input type="time" ${name} value="${escapeHtml(v || '')}">`;
            } else if (f.kind === 'color') {
                input = `<span class="color-wrap"><input type="color" value="${escapeHtml(v || opts.placeholder || '#5ac8fa')}"
                            data-input="colorPicked" data-args='["@this"]'>
                         <input ${name} value="${escapeHtml(v || '')}" placeholder="${escapeHtml(opts.placeholder || 'from the profile')}" maxlength="7"
                            data-input="colorTyped" data-args='["@this"]'>
                         <button type="button" class="btn-s" title="Back to the profile colour"
                            data-click="colorReset" data-args='["@this"]'>↺</button></span>`;
            } else {
                input = `<input ${name} value="${escapeHtml(v ?? '')}" ${f.kind === 'url' ? 'placeholder="https://…"' : ''}>`;
            }
            return `<div class="set-row ${f.kind === 'bool' ? 'is-bool' : ''} ${['json', 'longtext'].includes(f.kind) ? 'is-wide' : ''}"
                        ${f.depends ? `data-depends="${escapeHtml(f.depends)}"` : ''}>
                <label for="${id}">${escapeHtml(f.label)}${f.restart ? ' <span class="restart-tag" title="Takes effect after a restart">restart</span>' : ''}</label>
                ${input}
                ${f.help ? `<small class="muted">${escapeHtml(f.help)}</small>` : ''}
            </div>`;
        }

        // Rows whose switch is off are hidden (and ignored): fewer things to read.
        function setApplyDepends(root) {
            root.querySelectorAll('[data-depends]').forEach(row => {
                const sw = root.querySelector(`[name="${CSS.escape(row.dataset.depends)}"]`);
                row.hidden = !!(sw && sw.type === 'checkbox' && !sw.checked);
            });
        }
        function setWatch(form) {
            form.addEventListener('change', () => setApplyDepends(form));
            form.addEventListener('input', () => { form.classList.add('is-dirty'); });
            setApplyDepends(form);
        }

        function settingsSectionHtml(sec) {
            const basic = sec.fields.filter(f => !f.advanced), adv = sec.fields.filter(f => f.advanced);
            return `
                <form class="tile set-tile set-panel-form" data-section="${sec.id}" data-submit="saveSettings" data-args='["@this"]'>
                    <div class="set-panel-head">
                        <div><h3 class="set-panel-title">${escapeHtml(sec.title)}</h3>
                            ${sec.help ? `<p class="set-panel-help">${escapeHtml(sec.help)}</p>` : ''}</div>
                        <span class="dirty-tag">unsaved</span>
                    </div>
                    ${basic.map(f => settingInput(f)).join('')}
                    ${adv.length ? `<details class="set-adv" ${setUi.advanced ? 'open' : ''} data-toggle="setAdvToggled" data-args='["@open"]'>
                        <summary>Advanced options <span class="muted">(${adv.length})</span></summary>
                        ${adv.map(f => settingInput(f)).join('')}</details>` : ''}
                    <div class="set-actions">
                        ${sec.id === 'userdb' ? '<button type="button" class="btn-s" data-click="refreshUserDb">⟳ Refresh now</button>' : ''}
                        <button type="button" class="btn-s" data-click="resetSettings" ${ACT(sec.id, '@this')} title="Take the values of this section from the config file again">↺ Defaults from file</button>
                        <button type="submit" class="btn-s btn-primary">💾 Save</button>
                    </div>
                </form>`;
        }

        function setNavHtml(sections) {
            const list = sections.filter(s => !SET_CUSTOM.has(s.id));
            const group = (dmr) => list.filter(s => s.dmr === dmr).map(s =>
                `<button type="button" class="${s.id === setUi.current ? 'active' : ''}" data-sec="${s.id}" data-click="setShow" ${ACT(s.id)}>
                    <span class="ic">${setIcon(s.title)}</span>${escapeHtml(setName(s.title))}</button>`).join('');
            const opt = (dmr) => list.filter(s => s.dmr === dmr).map(s =>
                `<option value="${s.id}" ${s.id === setUi.current ? 'selected' : ''}>${escapeHtml(s.title)}</option>`).join('');
            return `<nav class="set-nav">
                    <div class="set-nav-group">📊 Dashboard <small>live</small></div>${group(false)}
                    <div class="set-nav-group">🛰️ DMR server <small>HBlink4</small></div>${group(true)}
                </nav>
                <label class="set-nav-select">Section
                    <select data-change="setShow" data-args='["@value"]'>
                        <optgroup label="📊 Dashboard">${opt(false)}</optgroup>
                        <optgroup label="🛰️ DMR server (HBlink4)">${opt(true)}</optgroup>
                    </select></label>`;
        }

        function setShow(id) {
            setUi.current = id;
            const sec = setUi.sections.find(s => s.id === id);
            const panel = document.getElementById('setPanel');
            if (!sec || !panel) return;
            panel.innerHTML = settingsSectionHtml(sec) + (sec.dmr
                ? '<p class="muted small">Sent to the DMR server on save. Port, links and trunks change after a DMR server restart.</p>'
                : '<p class="muted small">Takes effect immediately. HTTPS and ports after a dashboard restart.</p>');
            document.querySelectorAll('.set-nav button').forEach(b => b.classList.toggle('active', b.dataset.sec === id));
            const sel = document.querySelector('.set-nav-select select'); if (sel) sel.value = id;
            setWatch(panel.querySelector('form'));
        }

        function adminBanners(sys) {
            return `
                <div id="restartBanner" class="restart-banner" hidden>
                    Some changes take effect after a restart of the dashboard.
                    ${sys.systemd ? '<button class="btn-s btn-primary" data-click="restartDashboard">Restart now</button>'
                                  : '<span class="muted">Restart it (sudo systemctl restart hblink4-dash).</span>'}
                </div>
                <div id="dmrBanner" class="restart-banner" hidden>
                    <span id="dmrBannerText"></span>
                    ${sys.systemd ? '<button class="btn-s btn-primary" data-click="restartDmr">Restart DMR server</button>' : ''}
                </div>`;
        }

        async function loadSettingsData() {
            const [{ sections }, sys] = await Promise.all([api('GET', '/api/admin/settings'), api('GET', '/api/admin/system')]);
            setUi.sections = sections;
            _sysInfo = sys;
            return sys;
        }
        function setField(key) {
            for (const s of setUi.sections || []) for (const f of s.fields) if (f.key === key) return f;
            return null;
        }

        async function adminSettings() {
            const sys = await loadSettingsData();
            if (!setUi.current || SET_CUSTOM.has(setUi.current)) setUi.current = 'announcement';
            setTimeout(() => setShow(setUi.current));
            return `${adminBanners(sys)}
                <div class="set-layout">${setNavHtml(setUi.sections)}<div class="set-panel" id="setPanel"></div></div>
                <p class="muted small">All values live in the database (<code>dashboard/data/dashboard.db</code>). Only the
                superadmin and the start-up addresses stay in the config files.</p>`;
        }

        function collectSettings(form) {
            const changes = {};
            for (const el of form.elements) {
                if (!el.name || el.dataset.skip) continue;
                changes[el.name] = el.type === 'checkbox' ? el.checked : el.value;
            }
            return changes;
        }

        function afterSettingsSaved(j) {
            setUi.sections = j.sections;
            if (document.getElementById('setPanel') && setUi.current) setShow(setUi.current);
            if (typeof afterCustomSaved === 'function') afterCustomSaved(j);
            if (j.restart_required) { const b = document.getElementById('restartBanner'); if (b) b.hidden = false; }
            if (j.dmr_changed) {
                const b = document.getElementById('dmrBanner');
                const t = document.getElementById('dmrBannerText');
                if (b && t && !j.dmr_applied) {
                    t.textContent = 'Saved. The DMR server is not connected right now; it uses the new values when it starts.';
                    b.hidden = false;
                } else if (b && t && j.dmr_restart_required) {
                    t.textContent = 'Saved. Port, links and trunks change after a restart of the DMR server.';
                    b.hidden = false;
                }
            }
            toast(!j.changed.length ? 'No changes'
                  : j.dmr_changed && j.dmr_applied ? `Saved and applied to the DMR server (${j.changed.length})`
                  : `Saved (${j.changed.length} changed)`, 'ok');
            loadConfig();
        }

        // ================= APRS: server, APRS-IS uplink, DAPRS, map, domains =================
        const aprsUi = { view: 'overview', status: null };
        const APRS_VIEWS = [['overview', '📊 Overview'], ['aprs_server', '📡 Server'], ['aprs_uplink', '🌍 Uplink & downlink'],
                            ['dmr_daprs', '🛰️ DAPRS decoding'], ['aprs_daprs', '📍 DMR → APRS'], ['aprs_map', '🗺️ Map'], ['aprs_sites', '🌐 Domains']];

        function afterCustomSaved(j) { if (document.getElementById('aprsPanel')) setTimeout(() => aprsShow(aprsUi.view), 300); }

        async function adminAprs() {
            const [sys, st] = await Promise.all([loadSettingsData(), api('GET', '/api/admin/aprs')]);
            aprsUi.status = st;
            setTimeout(() => aprsShow(aprsUi.view));
            return `${adminBanners(sys)}
                <div class="tab-intro"><h3 class="set-panel-title">📡 APRS</h3>
                <p class="set-panel-help">APRS server in Python, uplink &amp; downlink to APRS-IS, CB-APRS or your own servers, DAPRS (GPS positions
                of DMR radios become APRS positions) and the map – also under up to three own domains with Let's Encrypt.</p></div>
                <div class="set-layout"><nav class="set-nav">${APRS_VIEWS.map(([k, l]) =>
                    `<button type="button" data-av="${k}" data-click="aprsShow" ${ACT(k)}><span class="ic">${setIcon(l)}</span>${escapeHtml(setName(l))}</button>`).join('')}</nav>
                <label class="set-nav-select">Section <select data-change="aprsShow" data-args='["@value"]'>${APRS_VIEWS.map(([k, l]) =>
                    `<option value="${k}">${escapeHtml(l)}</option>`).join('')}</select></label>
                <div class="set-panel" id="aprsPanel"></div></div>`;
        }

        async function aprsShow(view) {
            aprsUi.view = view;
            document.querySelectorAll('.set-nav button[data-av]').forEach(b => b.classList.toggle('active', b.dataset.av === view));
            const sel = document.querySelector('#adminBody .set-nav-select select'); if (sel) sel.value = view;
            const panel = document.getElementById('aprsPanel'); if (!panel) return;
            if (view === 'overview') {
                try { aprsUi.status = await api('GET', '/api/admin/aprs'); } catch (e) { }
                panel.innerHTML = aprsOverviewHtml(aprsUi.status || {});
                return;
            }
            const sec = (setUi.sections || []).find(x => x.id === view);
            if (!sec) { panel.innerHTML = '<div class="muted">Unknown section</div>'; return; }
            panel.innerHTML = settingsSectionHtml(sec) + (sec.dmr
                ? '<p class="muted small">Sent to the DMR server on save and used at once.</p>'
                : '<p class="muted small">Takes effect immediately (server and uplink restart by themselves). Domains: after a dashboard restart.</p>');
            const form = panel.querySelector('form');
            // logos as image pickers (upload like in Appearance)
            ['aprs.site1.logo', 'aprs.site2.logo', 'aprs.site3.logo'].forEach(k => {
                const el = form.querySelector(`[name="${k}"]`); if (!el) return;
                const row = el.closest('.set-row'); const f = setField(k);
                row.outerHTML = imagePicker(f, k);
            });
            const ov = form.querySelector('[name="daprs.overrides"]');
            if (ov) aprsOverridesEditor(ov);
            const ml = form.querySelector('[name="aprs.uplink.manual"]');
            if (ml) aprsLinksEditor(ml);
            setWatch(form);
            aprsUplinkModes(form);
        }

        function aprsChip(ok, warn, text) {
            return `<span class="aprs-st ${ok ? 'ok' : warn ? 'warn' : 'off'}">${text}</span>`;
        }
        const aprsNum = n => Number(n || 0).toLocaleString(N8Kit.locale());
        function aprsOverviewHtml(st) {
            const s = st.stats || {}, c = st.counts || {}, https = st.https || {}, net = st.network || 'Downlink';
            const kpi = (icon, label, value, sub) => `<div class="ap-kpi"><div class="k">${icon} ${label}</div><div class="v">${value}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;
            // ---- server
            const srvState = !st.enabled ? aprsChip(false, false, 'APRS off') : !st.server_enabled ? aprsChip(false, true, 'ports closed')
                : (st.listening || []).length ? aprsChip(true, false, 'listening') : aprsChip(false, false, 'not running');
            const ports = (st.listening || []).map(l => { const m = l.match(/:(\d+)\s*\((.*)\)/); return m ? `<span class="ap-pill"><b>${m[1]}</b> ${escapeHtml(m[2])}</span>` : `<span class="ap-pill">${escapeHtml(l)}</span>`; }).join('') || '<span class="muted">—</span>';
            // ---- links
            const dirTxt = { both: '⇅ up &amp; down', up: '↑ up only', down: '↓ down only' };
            const links = !st.uplink_enabled ? '<div class="ap-empty">Uplink &amp; downlink are switched off – the map shows only DMR and own clients.</div>'
                : (st.links || []).map(l => {
                    const ok = l.state === 'connected' && (l.verified || l.direction === 'down');
                    const chip = ok ? aprsChip(true, false, l.verified ? 'verified' : 'receiving') : l.state === 'connected' ? aprsChip(false, true, 'not verified') : aprsChip(false, false, escapeHtml(l.state));
                    return `<div class="ap-link">
                        <div class="ap-link-top"><b>${escapeHtml(l.name)}</b><span class="ap-host">${escapeHtml(l.server)}</span>${chip}</div>
                        <div class="ap-pills"><span class="ap-pill">${dirTxt[l.direction] || ''}</span>
                            <span class="ap-pill">↓ <b>${aprsNum(l.rx)}</b> in</span><span class="ap-pill">↑ <b>${aprsNum(l.tx)}</b> out</span>
                            ${l.login ? `<span class="ap-pill">👤 ${escapeHtml(l.login)}</span>` : ''}
                            ${l.server_name ? `<span class="ap-pill">🖧 ${escapeHtml(l.server_name)}</span>` : ''}
                            ${ok && l.since ? `<span class="ap-pill">⏱ since ${fmtTime(l.since)}</span>` : ''}</div>
                        ${l.error ? `<div class="ap-err">⚠️ ${escapeHtml(l.error)}</div>` : ''}</div>`;
                }).join('') || '<div class="ap-empty">No link configured.</div>';
            const anyUp = (st.links || []).some(l => l.state === 'connected' && l.verified);
            // ---- stations by source
            const parts = [['dmr', 'DMR', '#bf5af2', c.active_dmr], ['rpt', 'Repeaters', '#0a84ff', c.active_rpt],
                           ['local', 'Clients', '#30d158', c.active_local], ['aprsis', net, '#8e8e93', c.active_aprsis]];
            const total = parts.reduce((a, p) => a + (p[3] || 0), 0) || 1;
            const bar = parts.map(p => p[3] ? `<i style="width:${(p[3] / total * 100).toFixed(2)}%;background:${p[2]}" title="${p[1]}: ${p[3]}"></i>` : '').join('');
            const legend = parts.map(p => `<span><i style="background:${p[2]}"></i>${escapeHtml(p[1])} <b>${aprsNum(p[3])}</b></span>`).join('');
            // ---- domains
            const doms = (st.domains || []).map(d => {
                const wantsHttps = (st.https_domains || []).includes(d);
                const inCert = (https.cert_names || []).includes(d);
                const chip = !https.enabled || !wantsHttps ? aprsChip(false, true, 'HTTP only') : inCert ? aprsChip(true, false, '🔒 certificate') : aprsChip(false, true, '⏳ pending');
                return `<div class="ap-row"><a href="//${escapeHtml(d)}/" target="_blank" rel="noopener">🌐 ${escapeHtml(d)}</a>${chip}</div>`;
            }).join('') || '<div class="ap-empty">No own domain. The map is always at <a href="/aprs" target="_blank">/aprs</a>.</div>';
            const clients = st.client_list || [];
            const errs = (st.errors || []).slice(-5).reverse();
            return `
            <div class="ap-kpis">
                ${kpi('📍', 'Stations', aprsNum(c.active_1h), 'active in the last hour')}
                ${kpi('📻', 'DMR positions', aprsNum(s.daprs_positions), `${aprsNum(s.daprs_gated)} sent up`)}
                ${kpi('🖥️', 'Clients', aprsNum(st.clients), st.server_enabled ? 'on the APRS ports' : 'ports closed')}
                ${kpi('📥', 'Packets in', aprsNum(s.rx), `${aprsNum(s.dupes)} duplicates dropped`)}
                ${kpi('📤', 'Sent up', aprsNum(s.to_uplink), anyUp ? escapeHtml(net) : 'no uplink')}
            </div>
            <div class="ap-grid">
                <div class="ap-card"><div class="ap-head"><h3>📡 Server</h3>${srvState}</div>
                    <div class="ap-row"><span>Server ID</span><b>${escapeHtml(st.server_id || '— not set —')}</b></div>
                    <div class="ap-row"><span>Passcode</span><b>${st.passcode != null ? st.passcode : '—'}</b></div>
                    <div class="ap-row"><span>Ports</span><span class="ap-pills">${ports}</span></div>
                    <div class="ap-row"><span>Version</span><span>N8-APRS ${escapeHtml(st.version || '')}</span></div>
                </div>
                <div class="ap-card"><div class="ap-head"><h3>🌍 Uplink &amp; downlink</h3><span class="ap-tag">${escapeHtml(net)}</span></div>
                    ${links}
                </div>
                <div class="ap-card"><div class="ap-head"><h3>🗺️ Stations by source</h3><span class="muted small">last hour · ${aprsNum(c.stations)} stored</span></div>
                    <div class="ap-bar">${bar || '<i style="width:100%;background:rgba(127,127,127,.25)"></i>'}</div>
                    <div class="ap-legend">${legend}</div>
                </div>
                <div class="ap-card"><div class="ap-head"><h3>🛰️ DAPRS – DMR → APRS</h3>${st.enabled ? aprsChip(true, false, 'on') : aprsChip(false, false, 'off')}</div>
                    <div class="ap-row"><span>Positions from DMR</span><b>${aprsNum(s.daprs_positions)}</b></div>
                    <div class="ap-row"><span>Sent up</span><b>${aprsNum(s.daprs_gated)}</b></div>
                    <div class="ap-row"><span>ID without callsign</span><b>${aprsNum(s.daprs_unknown)}</b></div>
                    <div class="ap-row"><span>Repeater objects</span><span class="ap-pills">${(st.objects || []).map(o => `<span class="ap-pill">${escapeHtml(o)}</span>`).join('') || '—'}</span></div>
                </div>
                <div class="ap-card"><div class="ap-head"><h3>🌐 Domains</h3>${https.enabled ? '' : aprsChip(false, true, 'HTTPS off')}</div>${doms}
                    ${(https.missing || []).length && https.enabled ? '<p class="muted small" style="margin-top:6px">Pending names are requested as soon as they point to this server (DNS), at the latest after a dashboard restart.</p>' : ''}</div>
                <div class="ap-card"><div class="ap-head"><h3>🔑 Passcode for a callsign</h3></div>
                    <form class="ap-pc" data-submit="aprsPasscode" data-args='["@this"]'>
                        <input name="call" placeholder="e.g. DL1ABC" autocomplete="off">
                        <button class="btn-s btn-primary" type="submit">Compute</button></form>
                    <p class="muted small" id="aprsPcOut" style="margin-top:8px">APRS apps need it to send. Give it only to licensed amateurs.</p></div>
            </div>
            <div class="ap-toolbar">
                <button class="btn-s btn-primary" data-click="aprsReload" data-args='["@this"]'>↻ Restart APRS server</button>
                <button class="btn-s" data-click="aprsObjects" data-args='["@this"]'>📡 Send repeater objects now</button>
                <a class="btn-s" href="/aprs" target="_blank" rel="noopener">🗺️ Open map</a>
                <button class="btn-s" data-click="aprsShow" data-args='["overview"]'>⟳ Refresh</button>
            </div>
            <div class="ap-card wide"><div class="ap-head"><h3>🖥️ Connected clients</h3><span class="ap-tag">${clients.length}</span></div>
                ${clients.length ? `<table class="admin-table"><thead><tr><th>Login</th><th>Port</th><th>Software</th><th>Filter</th><th>IP</th><th>Since</th><th>In / out</th><th></th></tr></thead><tbody>
                ${clients.map(cl => `<tr><td><b>${escapeHtml(cl.login || '…')}</b> ${cl.verified ? '<span class="role-tag role-admin">verified</span>' : '<span class="role-tag">read only</span>'}</td>
                    <td>${escapeHtml(cl.port)}</td><td><small>${escapeHtml(cl.software || '')}</small></td><td><code>${escapeHtml(cl.filter || '—')}</code></td>
                    <td><code>${escapeHtml(cl.ip)}</code></td><td>${fmtTime(cl.connected)}</td><td>${cl.rx} / ${cl.tx}</td>
                    <td class="actions"><button class="btn-s danger" data-click="aprsKick" ${ACT(cl.id, '@this')}>Disconnect</button></td></tr>`).join('')}
                </tbody></table>` : '<div class="ap-empty">No APRS app or iGate connected right now.</div>'}
            </div>
            ${errs.length ? `<div class="ap-card wide warn"><div class="ap-head"><h3>⚠️ Recent problems</h3></div>${errs.map(e =>
                `<div class="ap-row"><span>${fmtTime(e.ts)}</span><span>${escapeHtml(e.text)}</span></div>`).join('')}</div>` : ''}`;
        }
        async function aprsReload(btn) {
            btn.disabled = true;
            try { await api('POST', '/api/admin/aprs/reload'); toast('APRS server restarted', 'ok'); setTimeout(() => aprsShow('overview'), 800); }
            catch (e) { toast(e.message, 'err'); } finally { btn.disabled = false; }
        }
        async function aprsObjects(btn) {
            try { const j = await api('POST', '/api/admin/aprs/objects'); toast(`${j.sent} object(s) sent`, 'ok'); aprsShow('overview'); }
            catch (e) { toast(e.message, 'err'); }
        }
        async function aprsKick(id, btn) {
            try { await api('POST', `/api/admin/aprs/kick/${id}`); toast('Client disconnected', 'ok'); setTimeout(() => aprsShow('overview'), 300); }
            catch (e) { toast(e.message, 'err'); }
        }
        async function aprsPasscode(form) {
            try { const j = await api('GET', `/api/admin/aprs/passcode?call=${encodeURIComponent(form.call.value.trim())}`);
                  document.getElementById('aprsPcOut').innerHTML = `Passcode for <b>${escapeHtml(j.call)}</b>: <b style="color:var(--accent);font-size:16px">${j.passcode}</b>`; }
            catch (e) { toast(e.message, 'err'); }
        }

        // Tables instead of raw JSON (they write into the hidden JSON field of the setting)
        function aprsTableEditor(ta, cols, addLabel, normalize) {
            let rows = []; try { rows = JSON.parse(ta.value || '[]'); } catch (e) { rows = []; }
            ta.style.display = 'none';
            const box = document.createElement('div'); box.className = 'aprs-ov';
            ta.after(box);
            const sync = () => {
                const out = [...box.querySelectorAll('tbody tr')].map(tr => {
                    const o = {};
                    cols.forEach(c => {
                        const el = tr.querySelector(`[data-f="${c.f}"]`);
                        if (c.type === 'check') { if (el.checked !== !!c.def) o[c.f] = el.checked; }
                        else { const v = el.value.trim(); if (v !== '') o[c.f] = c.upper ? v.toUpperCase() : v; }
                    });
                    return o;
                }).filter(normalize);
                ta.value = JSON.stringify(out); ta.dispatchEvent(new Event('input', { bubbles: true }));
            };
            const cell = (c, o) => {
                const v = o[c.f];
                if (c.type === 'check') return `<td style="text-align:center"><input type="checkbox" data-f="${c.f}" ${(v === undefined ? c.def : v) ? 'checked' : ''} title="${escapeHtml(c.title || '')}"></td>`;
                if (c.type === 'select') return `<td><select data-f="${c.f}">${c.opts.map(([k, l]) => `<option value="${k}" ${(v || c.opts[0][0]) === k ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select></td>`;
                return `<td><input data-f="${c.f}" ${c.num ? 'inputmode="numeric"' : ''} ${c.max ? `maxlength="${c.max}"` : ''} placeholder="${escapeHtml(c.ph || '')}"
                         value="${escapeHtml(v ?? '')}" ${c.upper ? 'style="text-transform:uppercase"' : ''}></td>`;
            };
            const row = o => `<tr>${cols.map(c => cell(c, o)).join('')}<td><button type="button" class="btn-s danger" data-del>✕</button></td></tr>`;
            box.innerHTML = `<table class="admin-table aprs-ov-table"><thead><tr>${cols.map(c => `<th>${escapeHtml(c.label)}</th>`).join('')}<th></th></tr></thead>
                <tbody>${rows.map(row).join('')}</tbody></table>
                <button type="button" class="btn-s" data-add>＋ ${escapeHtml(addLabel)}</button>`;
            const mark = () => box.querySelectorAll('[data-f]').forEach(i => i.dataset.skip = '1');
            box.addEventListener('input', e => { if (e.target.dataset.f) { e.stopPropagation(); sync(); } });
            box.addEventListener('change', e => { if (e.target.dataset.f) { e.stopPropagation(); sync(); } });
            box.addEventListener('click', e => {
                if (e.target.dataset.add !== undefined) { box.querySelector('tbody').insertAdjacentHTML('beforeend', row({})); mark(); }
                if (e.target.dataset.del !== undefined) { e.target.closest('tr').remove(); sync(); }
            });
            mark();
        }
        function aprsOverridesEditor(ta) {
            aprsTableEditor(ta, [
                { f: 'dmr_id', label: 'DMR ID', ph: '2621234', num: true },
                { f: 'callsign', label: 'Callsign', ph: 'from list', upper: true },
                { f: 'ssid', label: 'SSID', ph: String(setField('daprs.ssid')?.value ?? 7), num: true },
                { f: 'symbol', label: 'Symbol', ph: setField('daprs.symbol')?.value || '/[', max: 2 },
                { f: 'comment', label: 'Comment', ph: 'default' },
                { f: 'off', label: 'Off', type: 'check', def: false, title: 'Do not use positions of this ID' },
            ], 'Add DMR ID', o => o.dmr_id);
        }
        function aprsLinksEditor(ta) {
            aprsTableEditor(ta, [
                { f: 'name', label: 'Name', ph: 'e.g. Own T2' },
                { f: 'host', label: 'Server', ph: 'aprs.example.org' },
                { f: 'port', label: 'Port', ph: '14580', num: true },
                { f: 'login', label: 'Login', ph: 'server ID', upper: true },
                { f: 'passcode', label: 'Passcode', ph: 'auto', num: true },
                { f: 'filter', label: 'Downlink filter', ph: 'r/52.3/8.9/100' },
                { f: 'direction', label: 'Direction', type: 'select', opts: [['both', '⇅ up & down'], ['up', '↑ up only'], ['down', '↓ down only']] },
                { f: 'enabled', label: 'On', type: 'check', def: true },
            ], 'Add link', o => o.host);
        }
        // Uplink: only the fields of the chosen network
        function aprsUplinkModes(form) {
            const sel = form.querySelector('[name="aprs.uplink.mode"]'); if (!sel) return;
            const apply = () => {
                const on = form.querySelector('[name="aprs.uplink.enabled"]');
                ['aprsis', 'cbaprs', 'manual'].forEach(m => form.querySelectorAll(`[name^="aprs.uplink.${m}"]`).forEach(el => {
                    const r = el.closest('.set-row'); if (r) r.hidden = !(on && on.checked) || sel.value !== m;
                }));
            };
            form.addEventListener('change', () => setTimeout(apply)); apply();
        }

        // ================= Appearance: colour profiles, titles, logos =================
        const hexRgb = h => { const n = parseInt((h || '#000000').slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
        const mixHex = (h, w, t) => { const a = hexRgb(h), b = hexRgb(w); return '#' + a.map((x, i) => Math.round(x + (b[i] - x) * t).toString(16).padStart(2, '0')).join(''); };

        // cfg: { theme: {preset, accent, background, glow, glass, blur}, logo_size, logo_radius }
        // cfg: { theme: {preset, accent, accent2, background, glow1..3, text, panel, glow, glass, blur, radius}, logo_size, logo_radius }
        // The colours themselves come from the shared N8 Theme 2 engine (static/n8-theme.js).
        function applyTheme(cfg) {
            cfg = cfg || {};
            N8Theme.apply(cfg.theme || {});
            const root = document.documentElement.style;
            root.setProperty('--logo-size', `${Math.max(24, Math.min(96, Number(cfg.logo_size || 44)))}px`);
            root.setProperty('--logo-radius', `${Math.max(0, Math.min(50, Number(cfg.logo_radius || 0)))}%`);
        }

        function appearanceValues(form) {
            const v = k => form.elements[k] ? (form.elements[k].type === 'checkbox' ? form.elements[k].checked : form.elements[k].value) : undefined;
            const ed = document.getElementById('apTheme');
            return { theme: ed ? N8Theme.readEditor(ed) : {},
                     logo_size: v('logo_size'), logo_radius: v('logo_radius'),
                     dashboard_title: v('dashboard_title'), server_name: v('server_name'),
                     logo: v('logo'), favicon: v('favicon') };
        }

        function appearancePreview(form) {
            const a = appearanceValues(form);
            applyTheme(a);                               // the real dashboard behind the window changes live
            const pv = document.getElementById('apPreview'); if (!pv) return;
            pv.querySelector('.pv-title').textContent = a.dashboard_title || 'DMR Die N8schicht';
            pv.querySelector('.pv-sub').textContent = a.server_name || '';
            pv.querySelector('.pv-logo').src = a.logo || '/static/n8logos/hblink4.svg';
            pv.querySelector('.pv-fav').src = a.favicon || a.logo || '/static/n8logos/hblink4.svg';
            pv.querySelector('.pv-tab-title').textContent = form.elements['page_title'].value || a.dashboard_title || 'DMR Die N8schicht';
        }

        // The theme editor writes into hidden fields named theme.*, so the normal settings save takes them along
        function themeToFields(form, t) {
            Object.entries(t).forEach(([k, v]) => {
                const el = form.elements['theme.' + k]; if (!el) return;
                const nv = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v ?? '');
                if (el.value !== nv) { el.value = nv; form.classList.add('is-dirty'); }
            });
        }

        function imagePicker(f, kind) {
            const v = f.value || '';
            return `<div class="set-row is-wide img-row">
                <label>${escapeHtml(f.label)}</label>
                <div class="img-pick">
                    <span class="img-thumb ${kind}"><img src="${escapeHtml(v || '/static/n8logos/hblink4.svg')}" alt=""></span>
                    <div class="img-actions">
                        <input type="hidden" name="${f.key}" value="${escapeHtml(v)}">
                        <label class="btn-s btn-primary file-btn">⬆️ Upload image
                            <input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/x-icon,.ico,.svg" hidden
                                   data-change="uploadBranding" ${ACT(kind, '@this')}></label>
                        <button type="button" class="btn-s" data-click="removeBranding" ${ACT(kind)} ${v ? '' : 'disabled'}>${kind.startsWith('aprs.') ? '↺ Default' : '↺ N8 logo'}</button>
                        <small class="muted">${escapeHtml(f.help || '')} · PNG, JPEG, WebP, GIF, SVG${kind === 'favicon' ? ', ICO' : ''} · max. 1 MB</small>
                        <input class="img-url" data-skip="1" placeholder="…or address of an image (https://… or /static/…)" value="${escapeHtml(v.startsWith('/branding/') ? '' : v)}"
                               data-change="imgPickUrl" data-args='["@this"]'>
                    </div>
                </div>
            </div>`;
        }

        async function uploadBranding(kind, input) {
            const file = input.files && input.files[0]; if (!file) return;
            if (file.size > 1024 * 1024) { toast('The image must be smaller than 1 MB', 'err'); return; }
            const data = await new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = bad; r.readAsDataURL(file); });
            try {
                const j = await api('POST', `/api/admin/branding/${kind}`, { data });
                toast(kind === 'favicon' ? 'Browser icon replaced' : 'Logo replaced', 'ok');
                await loadSettingsData(); adminTab(kind.startsWith('aprs.') ? 'aprs' : 'appearance'); loadConfig();
            } catch (e) { toast(e.message, 'err'); }
        }
        async function removeBranding(kind) {
            try { await api('DELETE', `/api/admin/branding/${kind}`); toast('Back to the N8schicht logo', 'ok');
                  await loadSettingsData(); adminTab(kind.startsWith('aprs.') ? 'aprs' : 'appearance'); loadConfig(); }
            catch (e) { toast(e.message, 'err'); }
        }

        async function adminAppearance() {
            const sys = await loadSettingsData();
            const F = k => setField(k);
            const row = (k, o) => settingInput(F(k), o);
            const THEME_KEYS = ['preset', ...N8Theme.COLOR_KEYS, 'glow', 'glass', 'blur', 'radius'];
            const cur = {}; THEME_KEYS.forEach(k => { const f = F('theme.' + k); if (f) cur[k] = f.value; });
            setTimeout(() => { const f = document.getElementById('apForm'); if (f) { setWatch(f);
                N8Theme.bindEditor(document.getElementById('apTheme'), t => { themeToFields(f, t); appearancePreview(f); });
                appearancePreview(f);
                f.addEventListener('input', () => appearancePreview(f)); f.addEventListener('change', () => appearancePreview(f)); } });
            return `${adminBanners(sys)}
            <form id="apForm" class="ap-layout" data-submit="saveAppearance" data-args='["@this"]'>
                <div class="ap-main">
                    <section class="tile set-tile">
                        <div class="set-panel-head"><div><h3 class="set-panel-title">🏷️ Titles</h3>
                            <p class="set-panel-help">What the header and the browser tab say.</p></div><span class="dirty-tag">unsaved</span></div>
                        ${row('dashboard_title')}${row('server_name')}${row('server_description')}${row('page_title')}
                    </section>
                    <section class="tile set-tile">
                        <div class="set-panel-head"><div><h3 class="set-panel-title">🎨 Colours</h3>
                            <p class="set-panel-help">Pick a profile, then change any colour you like – or build a completely own scheme. You see the result right away.</p></div></div>
                        ${THEME_KEYS.map(k => `<input type="hidden" name="theme.${k}" value="${escapeHtml(cur[k] === true ? 'true' : cur[k] === false ? 'false' : (cur[k] ?? ''))}">`).join('')}
                        ${N8Theme.editorHtml(cur, 'apTheme')}
                    </section>
                    <section class="tile set-tile">
                        <div class="set-panel-head"><div><h3 class="set-panel-title">🖼️ Logo &amp; browser icon</h3>
                            <p class="set-panel-help">Upload your own images or go back to the N8schicht logo at any time.</p></div></div>
                        ${imagePicker(F('logo'), 'logo')}
                        ${row('logo_size', { slider: true })}${row('logo_radius', { slider: true })}
                        ${imagePicker(F('favicon'), 'favicon')}
                    </section>
                </div>
                <aside class="ap-side">
                    <div class="tile ap-preview" id="apPreview">
                        <h3 class="set-panel-title">👁️ Preview</h3>
                        <div class="pv-browser"><img class="pv-fav" alt=""><span class="pv-tab-title"></span></div>
                        <div class="pv-header"><img class="pv-logo logo" alt=""><div><div class="pv-title"></div><div class="pv-sub"></div></div></div>
                        <div class="pv-row"><span class="pv-chip">✓ Live Data</span><span class="pv-tab">🎙️ Live</span><span class="pv-num">1.287</span></div>
                        <p class="muted small">The whole dashboard behind this window already shows your changes. Not saved yet? Close the window and everything returns.</p>
                        <div class="set-actions">
                            <button type="button" class="btn-s" data-click="resetAppearance">↺ N8 standard</button>
                            <button type="submit" class="btn-s btn-primary">💾 Save appearance</button>
                        </div>
                    </div>
                </aside>
            </form>`;
        }

        function resetAppearance() {
            const f = document.getElementById('apForm');
            const set = (k, v) => { if (f.elements[k]) { if (f.elements[k].type === 'checkbox') f.elements[k].checked = v; else f.elements[k].value = v; } };
            N8Theme.setEditor(document.getElementById('apTheme'), N8Theme.DEFAULTS);
            themeToFields(f, N8Theme.normalize(N8Theme.DEFAULTS));
            set('logo_size', 44); set('logo_radius', 0);
            f.querySelectorAll('.range-wrap').forEach(w => w.querySelector('output').textContent = w.querySelector('input').value);
            f.classList.add('is-dirty');
            appearancePreview(f);
        }

        async function saveAppearance(form) {
            try { afterSettingsSaved(await api('PUT', '/api/admin/settings', { changes: collectSettings(form) })); form.classList.remove('is-dirty'); }
            catch (e) { toast(e.message, 'err'); }
        }

        // ================= Link menu =================
        function renderLinks(cfg) {
            const L = (cfg && cfg.links) || {};
            const items = (L.enabled && Array.isArray(L.items)) ? L.items.filter(i => i && i.label && i.url) : [];
            const btn = document.getElementById('linksMenu'), bar = document.getElementById('linksBar');
            // site icon of the linked page (cached on the server); the emoji stays as fallback
            const ic = i => i.logo    // 🔗 a system of the N8 network: its N8schicht logo
                ? `<span class="li-ic"><img class="li-fav" src="${escapeHtml(i.logo)}" alt="" loading="lazy"
                       data-err="fb" data-fb="${escapeHtml(i.icon || '🔗')}"></span>`
                : i.icon_key
                ? `<span class="li-ic"><img class="li-fav" src="/api/link-icon/${encodeURIComponent(i.icon_key)}" alt="" loading="lazy"
                       data-err="fb" data-fb="${escapeHtml(i.icon || '🔗')}"></span>`
                : `<span class="li-ic">${escapeHtml(i.icon || '🔗')}</span>`;
            const a = i => `<a href="${escapeHtml(i.url)}" ${i.new_tab !== false && !/^[#/]/.test(i.url) ? 'target="_blank" rel="noopener"' : ''}>`
                + `${ic(i)}${escapeHtml(i.label)}</a>`;
            if (!items.length) { btn.hidden = true; bar.hidden = true; return; }
            if (L.style === 'bar') {
                btn.hidden = true; bar.hidden = false;
                bar.innerHTML = items.map(a).join('');
            } else {
                bar.hidden = true; btn.hidden = false;
                btn.querySelector('.links-label').textContent = L.label || '🔗 Links';
                btn.querySelector('.links-pop').innerHTML = items.map(a).join('');
            }
        }
        function toggleLinks(ev) {
            ev.stopPropagation();
            const m = document.getElementById('linksMenu');
            m.classList.toggle('open');
        }
        document.addEventListener('click', ev => { const m = document.getElementById('linksMenu'); if (m && !m.contains(ev.target)) m.classList.remove('open'); });

        let lnItems = [];
        function lnRows() {
            const el = document.getElementById('lnList'); if (!el) return;
            el.innerHTML = lnItems.length ? lnItems.map((it, i) => `
                <div class="ln-row" data-i="${i}">
                    <input class="ln-icon" value="${escapeHtml(it.icon || '')}" placeholder="🔗" maxlength="8" title="Emoji in front of the name" data-input="lnSet" ${ACT(i, 'icon', '@value')}>
                    <input class="ln-label" value="${escapeHtml(it.label || '')}" placeholder="Name, e.g. N8schicht website" maxlength="40" data-input="lnSet" ${ACT(i, 'label', '@value')}>
                    <input class="ln-url" value="${escapeHtml(it.url || '')}" placeholder="https://…" data-input="lnSetUrl" ${ACT(i, '@this')}>
                    <label class="ln-newtab" title="Open in a new browser tab"><span class="switch"><input type="checkbox" ${it.new_tab !== false ? 'checked' : ''} data-change="lnSet" ${ACT(i, 'new_tab', '@checked')}><span></span></span> new tab</label>
                    <label class="ln-newtab ln-site ${/^https?:\/\//i.test(it.url || '') ? '' : 'off'}" title="Show the icon of the linked website instead of the emoji (fetched once and stored on the server; web links only)"><span class="switch"><input type="checkbox" ${it.site_icon !== false ? 'checked' : ''} ${/^https?:\/\//i.test(it.url || '') ? '' : 'disabled'} data-change="lnSet" ${ACT(i, 'site_icon', '@checked')}><span></span></span> site icon</label>
                    <span class="ln-move">
                        <button type="button" class="btn-s" title="Up" data-click="lnMove" ${ACT(i, -1)} ${i ? '' : 'disabled'}>↑</button>
                        <button type="button" class="btn-s" title="Down" data-click="lnMove" ${ACT(i, 1)} ${i < lnItems.length - 1 ? '' : 'disabled'}>↓</button>
                        <button type="button" class="btn-s danger" title="Remove" data-click="lnDel" ${ACT(i)}>🗑</button></span>
                </div>`).join('') : '<div class="tgs-empty">No links yet. Add the first one below.</div>';
        }
        // the site icon only exists for web links (https://, http://)
        function lnWeb(inp) {
            const lab = inp.closest('.ln-row').querySelector('.ln-site'), web = /^https?:\/\//i.test(inp.value.trim());
            lab.classList.toggle('off', !web); lab.querySelector('input').disabled = !web;
        }
        function lnDirty() { const f = document.getElementById('lnForm'); if (f) f.classList.add('is-dirty'); }
        function lnSet(i, k, v) { lnItems[i][k] = v; lnDirty(); }
        function lnMove(i, d) { const j = i + d; [lnItems[i], lnItems[j]] = [lnItems[j], lnItems[i]]; lnRows(); lnDirty(); }
        function lnDel(i) { lnItems.splice(i, 1); lnRows(); lnDirty(); }
        function lnAdd(tpl) { lnItems.push(tpl || { icon: '🔗', label: '', url: '', new_tab: true, site_icon: true }); lnRows(); lnDirty();
            const rows = document.querySelectorAll('#lnList .ln-label'); if (rows.length) rows[rows.length - 1].focus(); }

        async function adminLinks() {
            const sys = await loadSettingsData();
            const F = k => setField(k);
            lnItems = JSON.parse(JSON.stringify(F('links.items').value || []));
            setTimeout(() => { lnRows(); const f = document.getElementById('lnForm'); if (f) setWatch(f); });
            const adv = ['network_info.enabled', 'network_info.button_text', 'network_info.url'].map(k => settingInput(F(k))).join('');
            return `${adminBanners(sys)}
            <form id="lnForm" class="tile set-tile" data-submit="saveLinks" data-args='["@this"]'>
                <div class="set-panel-head"><div><h3 class="set-panel-title">🔗 Link menu</h3>
                    <p class="set-panel-help">${escapeHtml(F('links.enabled') ? 'Your own links in the header: website, chat group, wiki, donation page… Everyone sees them, also without login.' : '')}</p></div>
                    <span class="dirty-tag">unsaved</span></div>
                ${settingInput(F('links.enabled'))}${settingInput(F('links.label'))}${settingInput(F('links.style'))}
                <div class="set-row is-wide" data-depends="links.enabled">
                    <label>Links <small class="muted">(order = order in the menu)</small></label>
                    <div id="lnList" class="ln-list"></div>
                    <div class="ln-add">
                        <button type="button" class="btn-s btn-primary" data-click="lnAdd">➕ Add link</button>
                        <span class="muted small">Quick start:</span>
                        <button type="button" class="btn-s" data-click="lnAdd" ${ACT({ icon: '🌐', label: 'Website', url: 'https://', new_tab: true })}>🌐 Website</button>
                        <button type="button" class="btn-s" data-click="lnAdd" ${ACT({ icon: '💬', label: 'Chat group', url: 'https://', new_tab: true })}>💬 Chat</button>
                        <button type="button" class="btn-s" data-click="lnAdd" ${ACT({ icon: '✉️', label: 'Contact', url: 'mailto:', new_tab: false })}>✉️ E-mail</button>
                        <button type="button" class="btn-s" data-click="lnAdd" ${ACT({ icon: '🛠️', label: 'How to connect', url: '#config', new_tab: false })}>🛠️ Setup tab</button>
                    </div>
                </div>
                <details class="set-adv"><summary>Advanced options <span class="muted">(single extra button)</span></summary>${adv}</details>
                <div class="set-actions"><button type="submit" class="btn-s btn-primary">💾 Save links</button>
                    <button type="button" class="btn-s" data-click="refreshSiteIcons" data-args='["@this"]'>↻ Refresh site icons now</button></div>
            </form>`;
        }

        async function refreshSiteIcons(button) {
            const label = button.textContent;
            button.disabled = true; button.textContent = 'Refreshing…';
            try {
                const r = await api('POST', '/api/admin/link-icons/refresh');
                toast(`Site icons refreshed: ${r.cached}/${r.total} cached${r.unavailable ? `, ${r.unavailable} unavailable` : ''}.`, r.unavailable ? 'warn' : 'ok');
            } catch (e) { toast(e.message, 'err'); }
            finally { button.disabled = false; button.textContent = label; }
        }

        async function saveLinks(form) {
            const changes = collectSettings(form);
            changes['links.items'] = lnItems;
            try { afterSettingsSaved(await api('PUT', '/api/admin/settings', { changes })); form.classList.remove('is-dirty');
                  lnItems = JSON.parse(JSON.stringify((setField('links.items') || {}).value || [])); lnRows(); }
            catch (e) { toast(e.message, 'err'); }
        }

        // ================= Configuration converter (import from other DMR servers) =================
        const imp = { result: null, text: '', rules: '', format: 'auto', fileName: '', rulesName: '' };

        async function adminImport() {
            const sys = await loadSettingsData();
            const { formats } = await api('GET', '/api/admin/import/formats');
            setTimeout(impRenderResult);
            return `${adminBanners(sys)}
            <div class="imp-layout">
                <form class="tile set-tile imp-src" data-submit="impAnalyze">
                    <div class="set-panel-head"><div><h3 class="set-panel-title">📥 Import a configuration</h3>
                        <p class="set-panel-help">Moving from another DMR server? Load its configuration file; HBlink4 shows what it can take over.
                        Nothing is changed before you click <b>Apply</b>.</p></div></div>
                    <div class="imp-steps"><span class="on">① File</span><span id="impStep2">② Check</span><span id="impStep3">③ Apply</span></div>
                    <div class="set-row"><label>Server software</label>
                        <select id="impFormat" data-change="impSet" data-args='["format","@value"]'>${formats.map(([k, l]) =>
                            `<option value="${k}" ${k === imp.format ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>
                        <small class="muted">Auto-detect recognises all of them.</small></div>
                    <div class="set-row is-wide"><label>Configuration file</label>
                        <div class="imp-drop" id="impDrop">
                            <label class="btn-s btn-primary file-btn">📂 Choose file
                                <input type="file" hidden accept=".cfg,.ini,.conf,.yaml,.yml,.json,.txt" data-change="impLoadFile" data-args='["@this","text"]'></label>
                            <span class="muted small" id="impFileName">${escapeHtml(imp.fileName || 'hblink.cfg, freedmr.cfg, adn-server.yaml or config.json – or drop it here')}</span>
                        </div>
                        <textarea id="impText" class="json-edit" rows="9" spellcheck="false" placeholder="…or paste the content here" data-input="impSet" data-args='["text","@value"]'>${escapeHtml(imp.text)}</textarea></div>
                    <details class="set-adv" ${imp.rules ? 'open' : ''}><summary>HBlink3/FreeDMR: add rules.py (conference bridges)</summary>
                        <div class="set-row is-wide"><label>rules.py</label>
                            <div class="imp-drop"><label class="btn-s file-btn">📂 Choose rules.py
                                <input type="file" hidden accept=".py,.txt" data-change="impLoadFile" data-args='["@this","rules"]'></label>
                                <span class="muted small" id="impRulesName">${escapeHtml(imp.rulesName || 'optional – its talkgroups become talkgroup lists')}</span></div>
                            <textarea id="impRules" class="json-edit" rows="5" spellcheck="false" placeholder="BRIDGES = { … }" data-input="impSet" data-args='["rules","@value"]'>${escapeHtml(imp.rules)}</textarea>
                            <small class="muted">Only read, never executed.</small></div>
                    </details>
                    <div class="set-actions">
                        <button type="button" class="btn-s" data-click="impSample">🧪 Load an HBlink3 example</button>
                        <button type="submit" class="btn-s btn-primary">🔍 Analyse</button>
                    </div>
                </form>
                <div id="impResult"></div>
            </div>`;
        }

        function impLoadFile(input, kind) {
            const f = input.files && input.files[0]; if (!f) return;
            if (f.size > 512 * 1024) { toast('The file is too large (max. 512 KB)', 'err'); return; }
            const r = new FileReader();
            r.onload = () => {
                if (kind === 'rules') { imp.rules = r.result; imp.rulesName = f.name; document.getElementById('impRules').value = r.result; document.getElementById('impRulesName').textContent = f.name; }
                else { imp.text = r.result; imp.fileName = f.name; document.getElementById('impText').value = r.result; document.getElementById('impFileName').textContent = f.name;
                       if (/rules.*\.py$/i.test(f.name)) toast('That looks like rules.py – put it under „add rules.py“', 'err'); }
            };
            r.readAsText(f);
        }
        function impBindDrop() {
            const d = document.getElementById('impDrop'); if (!d || d.dataset.bound) return;
            d.dataset.bound = '1';
            ['dragover', 'dragenter'].forEach(e => d.addEventListener(e, ev => { ev.preventDefault(); d.classList.add('over'); }));
            ['dragleave', 'drop'].forEach(e => d.addEventListener(e, ev => { ev.preventDefault(); d.classList.remove('over'); }));
            d.addEventListener('drop', ev => { const f = ev.dataTransfer.files[0]; if (f) impLoadFile({ files: [f] }, /\.py$/i.test(f.name) ? 'rules' : 'text'); });
        }

        function impSample() {
            imp.text = `[GLOBAL]\nPATH: ./\nPING_TIME: 5\nMAX_MISSED: 3\nUSE_ACL: True\nREG_ACL: PERMIT:ALL\nSUB_ACL: DENY:1\nTGID_TS1_ACL: PERMIT:ALL\nTGID_TS2_ACL: PERMIT:ALL\n\n[REPORTS]\nREPORT: True\nREPORT_PORT: 4321\n\n[LOGGER]\nLOG_LEVEL: INFO\n\n[OBP-1]\nMODE: OPENBRIDGE\nENABLED: True\nIP:\nPORT: 62035\nNETWORK_ID: 3129100\nPASSPHRASE: password\nTARGET_IP: 1.2.3.4\nTARGET_PORT: 62035\nUSE_ACL: True\nSUB_ACL: DENY:1\nTGID_ACL: PERMIT:ALL\n\n[MASTER-1]\nMODE: MASTER\nENABLED: True\nREPEAT: True\nMAX_PEERS: 10\nIP:\nPORT: 54000\nPASSPHRASE: s3cr37w0rd\nGROUP_HANGTIME: 5\nUSE_ACL: True\nREG_ACL: DENY:1\nSUB_ACL: DENY:1\nTGID_TS1_ACL: PERMIT:ALL\nTGID_TS2_ACL: PERMIT:ALL\n\n[REPEATER-1]\nMODE: PEER\nENABLED: False\nIP:\nPORT: 54001\nMASTER_IP: 172.16.1.1\nMASTER_PORT: 54000\nPASSPHRASE: homebrew\nCALLSIGN: W1ABC\nRADIO_ID: 312000\nUSE_ACL: True\nSUB_ACL: DENY:1\nTGID_TS1_ACL: PERMIT:ALL\nTGID_TS2_ACL: PERMIT:ALL\n`;
            imp.rules = `BRIDGES = {\n    'HBLink-Peer-TG11': [\n        {'SYSTEM': 'MASTER-1', 'TS': 2, 'TGID': 11, 'ACTIVE': True, 'TIMEOUT': 30, 'TO_TYPE': 'OFF', 'ON': [11], 'OFF': [55], 'RESET': []},\n    ],\n}\n`;
            imp.fileName = 'hblink.cfg (example of lz5pn/HBlink3)'; imp.rulesName = 'rules.py (example)';
            adminTab('import');
        }

        async function impAnalyze() {
            imp.text = document.getElementById('impText').value; imp.rules = (document.getElementById('impRules') || {}).value || '';
            try {
                imp.result = await api('POST', '/api/admin/import/analyze', { text: imp.text, rules: imp.rules, format: imp.format });
                impRenderResult(); toast(`Recognised: ${imp.result.format_label}`, 'ok');
                document.getElementById('impResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
            } catch (e) { toast(e.message, 'err'); }
        }

        function impShow(v) {
            if (v === null || v === undefined) return '–';
            if (Array.isArray(v)) return v.length ? v.join(', ') : 'none';
            if (typeof v === 'boolean') return v ? 'on' : 'off';
            if (typeof v === 'object') return JSON.stringify(v);
            return String(v);
        }

        function impRenderResult() {
            impBindDrop();
            const el = document.getElementById('impResult'); if (!el) return;
            const r = imp.result;
            ['impStep2', 'impStep3'].forEach((id, i) => { const s = document.getElementById(id); if (s) s.classList.toggle('on', !!r && (i === 0 || r.applied)); });
            if (!r) { el.innerHTML = `<div class="tile imp-help"><h3 class="set-panel-title">What is taken over?</h3>
                <table class="admin-table"><tbody>
                <tr><td>🛰️ MASTER</td><td>DMR port, hotspot password, hang time, talkgroups per timeslot (ACL, <code>TS1/TS2_STATIC</code>, rules.py)</td></tr>
                <tr><td>↔️ OPENBRIDGE</td><td>OpenBridge trunks incl. FreeDMR keep-alives, protocol version and talkgroups</td></tr>
                <tr><td>🔗 PEER / XLXPEER</td><td>links to other servers</td></tr>
                <tr><td>🚫 ACLs</td><td><code>DENY</code> lists of radio and repeater IDs become blacklist entries</td></tr>
                <tr><td>📄 config.json</td><td>everything from another HBlink4: server, access, patterns, blacklist, links, trunks</td></tr>
                </tbody></table>
                <p class="muted small">Not taken over: reporting, logger, MySQL, AllStar, proxies, alias downloads – HBlink4 does that itself or does not need it. You see the list after the analysis.</p></div>`; return; }
            const groups = [...new Set(r.items.map(i => i.group))];
            el.innerHTML = `<div class="tile imp-res">
                <div class="set-panel-head"><div><h3 class="set-panel-title">② ${escapeHtml(r.format_label)}</h3>
                    <p class="set-panel-help">${r.items.length} setting${r.items.length === 1 ? '' : 's'} found${r.bridges ? `, ${r.bridges} conference bridge${r.bridges === 1 ? '' : 's'} from rules.py` : ''}. Tick what you want to take over.</p></div>
                    <span class="imp-sel"><button type="button" class="btn-s" data-click="impAll" data-args='[true]'>☑️ All</button><button type="button" class="btn-s" data-click="impAll" data-args='[false]'>☐ None</button>
                        <button type="button" class="btn-s btn-primary" data-click="impApply" data-args='["@this"]'>③ Apply selected</button></span></div>
                ${r.notes.map(n => `<div class="imp-note">ℹ️ ${escapeHtml(n)}</div>`).join('')}
                ${r.skipped.length ? `<details class="set-adv imp-skipped"><summary>Not taken over <span class="muted">(${r.skipped.length})</span></summary>
                    <table class="admin-table"><tbody>${r.skipped.map(s => `<tr><td><code>[${escapeHtml(s.section)}]</code></td><td>${escapeHtml(s.reason)}</td></tr>`).join('')}</tbody></table></details>` : ''}
                ${groups.map(g => `<h4 class="imp-group">${escapeHtml(g)}</h4>` + r.items.filter(i => i.group === g).map(i => `
                    <label class="imp-item ${i.selected ? 'on' : ''} ${i.same ? 'same' : ''}">
                        <input type="checkbox" data-id="${i.id}" ${i.selected ? 'checked' : ''} data-change="impToggle" ${ACT(i.id, '@checked', '@this')}>
                        <div class="imp-body">
                            <div class="imp-title">${escapeHtml(i.title)}
                                ${i.merge ? `<span class="imp-tag ${i.replaces ? 'warn' : ''}">${i.replaces ? 'replaces existing' : 'new'}</span>` : ''}
                                ${i.same ? '<span class="imp-tag">already set</span>' : ''}</div>
                            ${i.merge ? `<div class="imp-val">${escapeHtml(i.detail)}</div>`
                                : `<div class="imp-val">${'current' in i ? `<span class="old">${escapeHtml(impShow(i.current))}</span> → ` : ''}<b>${escapeHtml(impShow(i.show))}</b>
                                   <span class="muted"> · ${escapeHtml(i.detail)}</span></div>`}
                            ${i.warnings.map(w => `<div class="imp-warn">⚠️ ${escapeHtml(w)}</div>`).join('')}
                        </div>
                    </label>`).join('')).join('')}
                <div class="set-actions imp-apply">
                    <span class="muted small" id="impCount"></span>
                    <button type="button" class="btn-s btn-primary" data-click="impApply" data-args='["@this"]'>③ Apply selected</button>
                </div>
            </div>`;
            impCount();
        }
        function impToggle(id, on, box) { const it = imp.result.items.find(i => i.id === id); it.selected = on; box.closest('.imp-item').classList.toggle('on', on); impCount(); }
        function impAll(on) { imp.result.items.forEach(i => i.selected = on); impRenderResult(); }
        function impCount() { const n = imp.result.items.filter(i => i.selected).length; const c = document.getElementById('impCount'); if (c) c.textContent = `${n} of ${imp.result.items.length} selected`; }

        async function impApply(btn) {
            const sel = imp.result.items.filter(i => i.selected).map(i => ({ key: i.key, value: i.value, merge: i.merge }));
            if (!sel.length) { toast('Nothing selected', 'err'); return; }
            if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = `Really apply ${sel.length}?`; return; }
            try {
                const j = await api('POST', '/api/admin/import/apply', { items: sel, format: imp.result.format });
                imp.result.applied = true; afterSettingsSaved(j); impRenderResult();
                document.getElementById('impResult').insertAdjacentHTML('afterbegin',
                    `<div class="imp-done tile">✅ <b>${j.changed.length} settings taken over.</b> Check them under ⚙️ Settings and ↔️ OpenBridge.
                     ${j.dmr_restart_required ? 'Port, links and trunks change after a restart of the DMR server.' : ''}</div>`);
            } catch (e) { btn.dataset.armed = ''; btn.textContent = '③ Apply selected'; toast(e.message, 'err'); }
        }

        // ================= OpenBridge editor (admin) =================
        // Guided form for dmr.openbridge_connections. Options appear depending on the
        // protocol and the talkgroup filter; the raw JSON stays available for experts.
        const obe = { trunks: [], idx: 0, names: {}, q: '', show: 'all', limit: 150, newTs: 2 };
        const OBP_PROTOCOLS = [
            ['freedmr', '🟢 FreeDMR v5'],
            ['classic', '⚪ Classic OpenBridge'],
        ];

        function obeBlank() {
            return { enabled: true, name: `OBP-${obe.trunks.length + 1}`, description: '', network_id: 2624,
                     local_address: '0.0.0.0', local_port: 51084, target_address: '', target_port: 62046, passphrase: '',
                     preserve_source_peer: false, enhanced_obp: true, proto_ver: 5, relax_checks: true,
                     all_talkgroups: true, default_slot: 2, talkgroup_slots: {} };
        }
        const obeProto = t => (t.enhanced_obp || (t.proto_ver || 1) > 1) ? 'freedmr' : 'classic';
        const obeCur = () => obe.trunks[obe.idx];

        async function adminObp() {
            const sys = await loadSettingsData();
            obe.trunks = JSON.parse(JSON.stringify((setField('dmr.openbridge_connections') || {}).value || []));
            const tr = setField('dmr.openbridge_transit');
            obe.transit = !tr || tr.value !== false;
            if (obe.idx >= obe.trunks.length) obe.idx = 0;
            try { obe.names = (await (await fetch('/api/talkgroups', { credentials: 'same-origin' })).json()).names || {}; } catch (e) { obe.names = state.tgNames || {}; }
            setTimeout(obeRender);
            return `${adminBanners(sys)}<div id="obeRoot"></div>`;
        }

        function obeRender() {
            const root = document.getElementById('obeRoot'); if (!root) return;
            const list = obe.trunks.map((t, i) => {
                const all = t.all_talkgroups, n = Object.keys(t.talkgroup_slots || {}).length;
                return `<button type="button" class="obe-item ${i === obe.idx ? 'active' : ''}" data-click="obeSelect" ${ACT(i)}>
                    <span class="obe-dot ${t.enabled === false ? 'off' : 'on'}"></span>
                    <span class="obe-name">${escapeHtml(t.name || 'unnamed')}</span>
                    <span class="obe-meta">${obeProto(t) === 'freedmr' ? 'FreeDMR v5' : 'Classic'} · ${all ? 'all TGs' : n.toLocaleString(N8Kit.locale()) + ' TGs'}</span></button>`;
            }).join('');
            root.innerHTML = `
                <div class="obe-layout">
                    <aside class="obe-list tile">
                        <h3 class="set-panel-title">↔️ Trunks</h3>
                        ${list || '<p class="muted small">No trunk yet.</p>'}
                        <button type="button" class="btn-s" data-click="obeNewTrunk">➕ New trunk</button>
                        ${obe.trunks.length > 1 ? `<div class="obe-transit">
                            <label class="obe-transit-row"><span>🔀 Pass calls between trunks</span>
                                <label class="switch"><input type="checkbox" ${obe.transit ? 'checked' : ''} data-change="obeTransit" data-args='["@checked"]'><span></span></label></label>
                            <small class="muted">${obe.transit
                                ? 'A call from one trunk also goes out over the others. Loops are blocked.'
                                : 'Calls from a trunk only reach the stations here.'}</small></div>` : ''}
                        <div class="obe-flow">${obeFlowHtml()}</div>
                        <div class="obe-savebox"><span class="dirty-tag" id="obeDirty">unsaved</span>
                            <button type="button" class="btn-s btn-primary" data-click="obeSave">💾 Save trunks</button></div>
                    </aside>
                    <div class="obe-main">${obe.trunks.length ? obeFormHtml(obeCur()) : `<div class="tile"><div class="tgs-empty">
                        OpenBridge connects this server with another network, e.g. a FreeDMR server.<br>Click <b>➕ New trunk</b> to start.</div></div>`}
                        <details class="tile set-adv obe-json" ${obe.jsonOpen ? 'open' : ''} data-toggle="obeJsonToggled" data-args='["@open"]'><summary>🧑‍💻 Expert: all trunks as JSON – or paste an hblink.cfg stanza</summary>
                            <p class="muted small">Here you see all trunks as JSON. You can also paste OpenBridge sections from a FreeDMR/HBlink3 <code>hblink.cfg</code>
                                (<code>[OBP-…]</code> with <code>MODE: OPENBRIDGE</code>). Lines starting with <code>#</code> are ignored.
                                A section updates the trunk with the same name – or the one on the same port or network ID; otherwise it adds a trunk.</p>
                            <textarea class="json-edit" id="obeJson" rows="10" spellcheck="false" autocapitalize="off" autocorrect="off">${escapeHtml(JSON.stringify(obe.trunks, null, 2))}</textarea>
                            <div class="set-actions"><button type="button" class="btn-s" data-click="obeFromJson">⤴ Take over into the form</button></div>
                            <div class="obe-json-notes" id="obeJsonNotes" hidden></div>
                        </details>
                        <div class="set-actions obe-save">
                            <button type="button" class="btn-s btn-primary" data-click="obeSave">💾 Save trunks</button>
                        </div>
                    </div>
                </div>`;
            if (obe.trunks.length) { obeApplyVisibility(); obeTgRender(); }
        }

        // Small picture of where a call goes – the same rules HBlink4 uses
        function obeFlowHtml() {
            const on = obe.trunks.filter(t => t.enabled !== false);
            if (!on.length) return '';
            const lines = [`<div class="flow-row"><span class="flow-from">📶 Stations here</span><span class="flow-arrow">→</span>
                <span class="flow-to">${on.length > 1 ? 'every trunk with the TG' : 'the trunk, if it has the TG'}</span></div>`];
            if (on.length > 1) lines.push(`<div class="flow-row"><span class="flow-from">↔️ Trunk</span><span class="flow-arrow">→</span>
                <span class="flow-to">${obe.transit ? 'stations here + other trunks with the TG' : 'stations here only'}</span></div>`);
            return `<div class="flow-title">Where a call goes</div>${lines.join('')}`;
        }

        function obeFormHtml(t) {
            const proto = obeProto(t);
            const sw = (k, label, help, dep) => `<div class="set-row is-bool" ${dep ? `data-show="${dep}"` : ''}>
                <label>${label}</label><label class="switch"><input type="checkbox" data-k="${k}" ${t[k] ? 'checked' : ''}><span></span></label>
                ${help ? `<small class="muted">${help}</small>` : ''}</div>`;
            const inp = (k, label, help, type = 'text', extra = '') => `<div class="set-row" ${extra}>
                <label>${label}</label><input data-k="${k}" type="${type}" value="${escapeHtml(t[k] ?? '')}">
                ${help ? `<small class="muted">${help}</small>` : ''}</div>`;
            return `
            <form class="tile set-tile obe-form" id="obeForm" data-submit="obeSave" data-input="obeInput" data-change="obeInput" data-args='["@event"]'>
                <div class="set-panel-head"><div><h3 class="set-panel-title">${escapeHtml(t.name || 'Trunk')}</h3>
                    <p class="set-panel-help">Fill in from top to bottom. The far end gets a ready-made stanza at the end.</p></div>
                    <button type="button" class="btn-s danger" data-click="obeDelete" data-args='["@this"]'>🗑 Delete trunk</button></div>

                <fieldset><legend>① Basics</legend>
                    ${sw('enabled', 'Trunk active', 'Off = keep the settings but do not connect')}
                    ${inp('name', 'Name', 'Shown in the dashboard, e.g. OBP-Funkerportal')}
                    ${inp('description', 'Description', 'Optional, for you')}
                </fieldset>

                <fieldset><legend>② Protocol</legend>
                    <div class="set-row"><label>Far end runs</label>
                        <select data-k="_proto">${OBP_PROTOCOLS.map(([v, l]) => `<option value="${v}" ${v === proto ? 'selected' : ''}>${l}</option>`).join('')}</select>
                        <small class="muted" data-show="freedmr">For FreeDMR, FDMR+ and FDMR-Secure-Server. The far end has <code>ENHANCED_OBP: True</code> / <code>PROTO_VER: 5</code>. Keep-alives, version check and source quench are on.</small>
                        <small class="muted" data-show="classic">For Brandmeister and HBlink3: plain DMRD with HMAC, no keep-alives.</small></div>
                    ${sw('enhanced_obp', 'Keep-alives (enhanced OBP)', 'Must match <code>ENHANCED_OBP</code> of the far end', 'freedmr')}
                    ${sw('relax_checks', 'Accept changing address (relaxed checks)', 'Helps when the far end sits behind NAT. Matches <code>RELAX_CHECKS: True</code>', 'freedmr')}
                    ${sw('preserve_source_peer', 'Send the real repeater ID', 'Off = our network ID (Brandmeister standard)', 'classic')}
                </fieldset>

                <fieldset><legend>③ Connection</legend>
                    <div class="obe-grid">
                        ${inp('target_address', 'Far end address', 'Host name or IP of the other server')}
                        ${inp('target_port', 'Far end port (UDP)', 'Their <code>PORT</code>', 'number')}
                        ${inp('local_port', 'Our port (UDP)', 'Their <code>TARGET_PORT</code>; open it in the firewall', 'number')}
                        ${inp('network_id', 'Network ID', 'Same number as <code>NETWORK_ID</code> on the far end', 'number')}
                    </div>
                    <div class="set-row"><label>Passphrase</label>
                        <span class="pw-wrap"><input type="password" data-k="passphrase" value="${escapeHtml(t.passphrase || '')}" autocomplete="off">
                        <button type="button" class="btn-s pw-eye" data-click="pwEye" data-args='["@this"]'>👁</button></span>
                        <small class="muted" id="obePwHint">Identical on both sides.</small></div>
                    <details class="set-adv"><summary>Advanced options</summary>
                        ${inp('local_address', 'Bind address', '0.0.0.0 = all network interfaces')}
                        ${inp('server_id', 'Source server ID', 'FreeDMR only; empty = network ID', 'number', 'data-show="freedmr"')}
                    </details>
                </fieldset>

                <fieldset><legend>④ Talkgroups</legend>
                    <div class="set-row"><label>Talkgroup filter</label>
                        <select data-k="_tgmode">
                            <option value="all" ${t.all_talkgroups ? 'selected' : ''}>🌐 All talkgroups – no filter</option>
                            <option value="list" ${t.all_talkgroups ? '' : 'selected'}>☑️ Only selected talkgroups</option>
                        </select></div>
                    <div data-show="all">
                        <div class="set-row"><label>Timeslot on our side</label>
                            <select data-k="default_slot"><option value="1" ${t.default_slot == 1 ? 'selected' : ''}>TS1</option><option value="2" ${t.default_slot != 1 ? 'selected' : ''}>TS2</option></select>
                            <small class="muted">Every talkgroup runs over the trunk. Local ones never leave the server: 1–79, 4000, 5000, 9990–9999. Any number of trunks may be unfiltered, and the same talkgroup may be on several trunks: every trunk whose filter lets a talkgroup through carries it, all at the same time.</small></div>
                    </div>
                    <div data-show="list" class="obe-tg">
                        <div class="obe-tg-tools">
                            <input class="tgdir-search" id="obeTgQ" placeholder="🔎 Number or name, e.g. 262 or Bayern" value="${escapeHtml(obe.q)}" data-input="obeTgSearch" data-args='["@value"]'>
                            <div class="tgs-seg" id="obeTgShow">${[['all', 'All'], ['on', '☑️ Selected'], ['off', 'Not selected']].map(([v, l]) =>
                                `<button type="button" data-v="${v}" class="${obe.show === v ? 'active' : ''}" data-click="obeTgShow" ${ACT(v)}>${l}</button>`).join('')}</div>
                        </div>
                        <div class="obe-tg-bulk">
                            <span class="obe-count" id="obeTgCount"></span>
                            <label class="muted small">new ones on <select id="obeNewTs" data-change="obeNewTsSet" data-args='["@value"]'><option value="1" ${obe.newTs === 1 ? 'selected' : ''}>TS1</option><option value="2" ${obe.newTs === 2 ? 'selected' : ''}>TS2</option></select></label>
                            <button type="button" class="btn-s" data-click="obeBulk" data-args='[true]'>☑️ Select all shown</button>
                            <button type="button" class="btn-s" data-click="obeBulk" data-args='[false]'>☐ Clear all shown</button>
                            <span class="obe-addtg"><input id="obeAddTg" type="number" min="1" placeholder="TG not in the list"><button type="button" class="btn-s" data-click="obeAddTg">➕</button></span>
                        </div>
                        <div class="obe-tglist" id="obeTgList"></div>
                        <div class="tgs-more" id="obeTgMore" hidden><button type="button" data-click="obeTgAll"></button></div>
                    </div>
                </fieldset>

                <fieldset><legend>⑤ For the far end</legend>
                    <p class="muted small">Send this to the sysop of the other server (FreeDMR <code>hblink.cfg</code>). Our address comes from the Configuration tab setting or the subtitle.
                        You can edit the text before copying – it is only a template and is not saved.</p>
                    <textarea class="obe-stanza" id="obeStanza" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off"
                              data-input="obeStanzaEdited" data-args='["@this"]' aria-label="Stanza for the far end"></textarea>
                    <div class="set-actions">
                        <span class="muted small" id="obeStanzaState" hidden>✏️ edited</span>
                        <button type="button" class="btn-s" id="obeStanzaReset" data-click="obeStanzaReset" hidden>↺ Reset</button>
                        <button type="button" class="btn-s" data-click="obeStanzaSelect">▣ Select all</button>
                        <button type="button" class="btn-s" data-click="obeStanzaCopy" data-args='["@this"]'>⧉ Copy</button>
                    </div>
                </fieldset>
            </form>`;
        }

        function obeApplyVisibility() {
            const f = document.getElementById('obeForm'); if (!f) return;
            const t = obeCur(), proto = obeProto(t), mode = t.all_talkgroups ? 'all' : 'list';
            f.querySelectorAll('[data-show]').forEach(el => { el.hidden = ![proto, mode].includes(el.dataset.show); });
            const pw = (t.passphrase || '').length;
            const hint = document.getElementById('obePwHint');
            hint.innerHTML = proto === 'freedmr' && pw > 20 ? '⚠️ FreeDMR uses only the first 20 characters – use at most 20.'
                : pw === 0 ? 'Required. Identical on both sides.' : 'Identical on both sides.';
            hint.classList.toggle('warn', proto === 'freedmr' && pw > 20);
            obeStanzaShow();
            const j = document.getElementById('obeJson'); if (j) j.value = JSON.stringify(obe.trunks, null, 2);
        }

        function obeInput(ev) {
            const el = ev.target, k = el.dataset && el.dataset.k; if (!k) return;
            const t = obeCur();
            if (k === '_proto') {
                if (el.value === 'freedmr') Object.assign(t, { enhanced_obp: true, proto_ver: 5, relax_checks: true, preserve_source_peer: false });
                else Object.assign(t, { enhanced_obp: false, proto_ver: 1, relax_checks: false });
                obeRenderKeepScroll();
            } else if (k === '_tgmode') {
                t.all_talkgroups = el.value === 'all';
                if (!t.all_talkgroups && !Object.keys(t.talkgroup_slots || {}).length) obe.show = 'all';
            } else if (el.type === 'checkbox') t[k] = el.checked;
            else if (['target_port', 'local_port', 'network_id', 'server_id', 'default_slot'].includes(k)) {
                if (el.value === '') delete t[k]; else t[k] = Number(el.value);
            } else t[k] = el.value;
            if (k === 'name') {
                const it = document.querySelector('.obe-item.active .obe-name'); if (it) it.textContent = el.value || 'unnamed';
                const h = document.querySelector('#obeForm .set-panel-title'); if (h) h.textContent = el.value || 'Trunk';
            }
            obeApplyVisibility(); obeDirty();
            if (k === '_tgmode') obeTgRender();
        }
        function obeRenderKeepScroll() { const b = document.getElementById('adminBody'); const y = b ? b.scrollTop : 0; obeRender(); if (b) b.scrollTop = y; }
        function obeDirty() { const d = document.getElementById('obeDirty'); if (d) d.classList.add('on'); }

        function obeTgRows() {
            const t = obeCur(), sel = t.talkgroup_slots || {};
            const keys = new Set([...Object.keys(obe.names).filter(k => Number(k) >= 80), ...Object.keys(sel)]);
            let rows = [...keys].map(k => ({ tg: k, name: obe.names[k] || '', ts: sel[k] }));
            const q = obe.q.trim().toLowerCase();
            if (q) rows = rows.filter(r => r.tg.startsWith(q) || r.name.toLowerCase().includes(q));
            if (obe.show === 'on') rows = rows.filter(r => r.ts);
            if (obe.show === 'off') rows = rows.filter(r => !r.ts);
            return rows.sort((a, b) => (b.ts ? 1 : 0) - (a.ts ? 1 : 0) || Number(a.tg) - Number(b.tg));   // selected first
        }
        function obeTgRender() {
            const el = document.getElementById('obeTgList'); if (!el) return;
            const t = obeCur(), rows = obeTgRows(), sel = t.talkgroup_slots || {};
            const n = Object.keys(sel).length, total = Object.keys(obe.names).filter(k => Number(k) >= 80).length;
            document.getElementById('obeTgCount').innerHTML = `<b>${n.toLocaleString(N8Kit.locale())}</b> of ${total.toLocaleString(N8Kit.locale())} known talkgroups selected`;
            el.innerHTML = rows.length ? rows.slice(0, obe.limit).map(r => `
                <label class="obe-tgrow ${r.ts ? 'on' : ''}" data-tg="${r.tg}">
                    <input type="checkbox" ${r.ts ? 'checked' : ''} data-change="obeTgToggle" ${ACT(r.tg, '@checked', '@this')}>
                    <b>${r.tg}</b><span class="n">${escapeHtml(r.name)}</span>
                    <select data-stop data-change="obeTgTs" ${ACT(r.tg, '@value')} ${r.ts ? '' : 'disabled'}>
                        <option value="1" ${String(r.ts) === '1' ? 'selected' : ''}>TS1</option><option value="2" ${String(r.ts) !== '1' ? 'selected' : ''}>TS2</option></select>
                </label>`).join('') : '<div class="tgs-empty">No talkgroup found.</div>';
            const more = document.getElementById('obeTgMore');
            more.hidden = rows.length <= obe.limit;
            more.querySelector('button').textContent = `Show all ${rows.length.toLocaleString(N8Kit.locale())}`;
        }
        function obeTgToggle(tg, on, box) {
            const t = obeCur(); t.talkgroup_slots = t.talkgroup_slots || {};
            if (on) t.talkgroup_slots[tg] = String(obe.newTs); else delete t.talkgroup_slots[tg];
            const row = box.closest('.obe-tgrow'); row.classList.toggle('on', on);
            const s = row.querySelector('select'); s.disabled = !on; if (on) s.value = String(obe.newTs);
            const n = Object.keys(t.talkgroup_slots).length;
            document.getElementById('obeTgCount').querySelector('b').textContent = n.toLocaleString(N8Kit.locale());
            obeApplyVisibility(); obeDirty();
        }
        function obeTgTs(tg, ts) { obeCur().talkgroup_slots[tg] = String(ts); obeApplyVisibility(); obeDirty(); }
        function obeBulk(on) {
            const t = obeCur(); t.talkgroup_slots = t.talkgroup_slots || {};
            obeTgRows().forEach(r => { if (on) t.talkgroup_slots[r.tg] = t.talkgroup_slots[r.tg] || String(obe.newTs); else delete t.talkgroup_slots[r.tg]; });
            obeTgRender(); obeApplyVisibility(); obeDirty();
        }
        function obeAddTg() {
            const i = document.getElementById('obeAddTg'), v = parseInt(i.value, 10);
            if (!(v >= 1 && v <= 16777215)) { toast('Talkgroup number 1–16777215', 'err'); return; }
            const t = obeCur(); t.talkgroup_slots = t.talkgroup_slots || {}; t.talkgroup_slots[String(v)] = String(obe.newTs);
            i.value = ''; obe.q = String(v); document.getElementById('obeTgQ').value = obe.q; obeTgRender(); obeApplyVisibility(); obeDirty();
        }

        // Stanza for the far end: generated from the form, editable before copying.
        // Own edits stay per trunk until "Reset" (not saved anywhere).
        function obeStanzaShow() {
            const ta = document.getElementById('obeStanza'); if (!ta) return;
            obe.stanzaEdits = obe.stanzaEdits || {};
            const edited = obe.stanzaEdits[obe.idx];
            const text = edited !== undefined ? edited : obeStanza(obeCur());
            if (ta.value !== text) ta.value = text;
            ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 4) + 'px';
            document.getElementById('obeStanzaState').hidden = edited === undefined;
            document.getElementById('obeStanzaReset').hidden = edited === undefined;
        }
        function obeStanzaEdited(ta) {
            obe.stanzaEdits = obe.stanzaEdits || {};
            obe.stanzaEdits[obe.idx] = ta.value;
            obeStanzaShow();
        }
        function obeStanzaReset() { if (obe.stanzaEdits) delete obe.stanzaEdits[obe.idx]; obeStanzaShow(); }
        function obeStanzaSelect() {
            const ta = document.getElementById('obeStanza'); ta.focus(); ta.select(); ta.setSelectionRange(0, ta.value.length);
        }

        // Copy that also works over plain http and on iOS (navigator.clipboard needs HTTPS)
        async function copyText(text, btn) {
            let ok = false;
            try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; } } catch (e) {}
            if (!ok) {
                const t = document.createElement('textarea');
                t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
                document.body.appendChild(t); t.focus(); t.select(); t.setSelectionRange(0, text.length);
                try { ok = document.execCommand('copy'); } catch (e) {}
                t.remove();
            }
            if (btn) {
                const old = btn.dataset.label || btn.textContent; btn.dataset.label = old;
                btn.textContent = ok ? '✓ Copied' : '✗ Select and copy by hand'; btn.classList.toggle('ok', ok);
                setTimeout(() => { btn.textContent = old; btn.classList.remove('ok'); }, 1800);
            } else toast(ok ? 'Copied' : 'Copy failed – select the text and copy by hand', ok ? 'ok' : 'err');
            return ok;
        }

        function obeStanza(t) {
            const host = ((setField('connect.host') || {}).value || (setField('server_name') || {}).value || 'our.server.example').trim();
            const fd = obeProto(t) === 'freedmr';
            const tgs = t.all_talkgroups ? 'PERMIT:ALL' : 'PERMIT:' + (Object.keys(t.talkgroup_slots || {}).sort((a, b) => a - b).join(',') || 'ALL');
            return `[${t.name || 'OBP-N8schicht'}]
MODE: OPENBRIDGE
ENABLED: True
IP:
PORT: ${t.target_port || ''}
NETWORK_ID: ${t.network_id || ''}
PASSPHRASE: ${t.passphrase || ''}
TARGET_IP: ${host}
TARGET_PORT: ${t.local_port || ''}
USE_ACL: True
SUB_ACL: PERMIT:ALL
TGID_ACL: ${tgs}
RELAX_CHECKS: ${fd && t.relax_checks ? 'True' : 'False'}
ENHANCED_OBP: ${fd && t.enhanced_obp ? 'True' : 'False'}
PROTO_VER: ${fd ? 5 : 1}`;
        }

        function obeDelete(btn) {
            if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = 'Really delete?'; return; }
            obe.trunks.splice(obe.idx, 1); obe.idx = 0; obe.stanzaEdits = {}; obeRender(); obeDirty();
        }
        // Expert field: JSON list of all trunks, or OpenBridge stanzas from an hblink.cfg
        async function obeFromJson() {
            const text = (document.getElementById('obeJson').value || '').trim();
            if (!text || text.startsWith('[{') || text.startsWith('{') || text === '[]' || /^\[\s*(\{|\])/.test(text)) {
                try {
                    let v = JSON.parse(text || '[]');
                    if (v && !Array.isArray(v) && typeof v === 'object') v = [v];     // a single trunk is fine too
                    if (!Array.isArray(v)) throw new Error('a list [ … ] is expected');
                    obe.trunks = v; obe.idx = 0; obe.stanzaEdits = {}; obeRender(); obeDirty(); toast('Taken over – check and save', 'ok');
                } catch (e) { toast('JSON: ' + e.message, 'err'); }
                return;
            }
            // hblink.cfg stanza(s): the server reads them with the import converter
            let r;
            try { r = await api('POST', '/api/admin/obp/parse', { text }); }
            catch (e) { toast('Not JSON and no readable hblink.cfg section: ' + e.message, 'err'); return; }
            let firstIdx = -1, needAddr = [], done = [];
            for (const t of r.trunks) {
                const mirrored = !!t.mirrored; delete t.mirrored;
                // same name first; otherwise the trunk on the same port or with the same network ID
                let i = obe.trunks.findIndex(x => (x.name || '').toLowerCase() === (t.name || '').toLowerCase());
                if (i < 0) i = obe.trunks.findIndex(x => +x.local_port === +t.local_port);
                if (i < 0) i = obe.trunks.findIndex(x => +x.network_id === +t.network_id && +t.network_id > 1);
                const pastedName = t.name;
                if (i >= 0 && (obe.trunks[i].name || '') !== t.name) t.name = obe.trunks[i].name;   // keep the existing name
                done.push(i >= 0 ? `✏️ [${pastedName}] → updated trunk "${t.name}"` : `➕ [${pastedName}] → new trunk`);
                if (i >= 0) {
                    const old = obe.trunks[i];
                    if (mirrored && !t.target_address) t.target_address = old.target_address || '';
                    if (old.description && t.description === 'Pasted stanza') t.description = old.description;
                    obe.trunks[i] = Object.assign({}, old, t);
                    if (firstIdx < 0) firstIdx = i;
                } else {
                    obe.trunks.push(t);
                    if (firstIdx < 0) firstIdx = obe.trunks.length - 1;
                }
                if (!t.target_address) needAddr.push(t.name);
            }
            obe.idx = Math.max(0, firstIdx); obe.stanzaEdits = {}; obeRender(); obeDirty();
            const n = r.trunks.length;
            toast(`${n} ${n === 1 ? 'section' : 'sections'} from hblink.cfg taken over – check and save`
                  + (needAddr.length ? ` · enter the far end address for ${needAddr.join(', ')}` : ''), needAddr.length ? 'warn' : 'ok');
            const box = document.getElementById('obeJsonNotes');
            if (box) {
                const lines = done.concat(r.notes || []);
                needAddr.forEach(nm => lines.push(`${nm}: the far end's address is missing – enter it under ③ Connection.`));
                box.innerHTML = lines.map(m => `<div>${/^[✏️➕]/u.test(m) ? '' : '⚠️ '}${escapeHtml(m)}</div>`).join('');
                box.hidden = !lines.length;
            }
        }
        async function obeSave() {
            const clean = obe.trunks.map(t => {
                const o = { ...t };
                if (!o.all_talkgroups) delete o.default_slot;
                if (!o.server_id) delete o.server_id;
                if (!(o.enhanced_obp || o.proto_ver > 1)) { delete o.enhanced_obp; delete o.relax_checks; o.proto_ver = 1; }
                return o;
            });
            try {
                afterSettingsSaved(await api('PUT', '/api/admin/settings', { changes: {
                    'dmr.openbridge_connections': clean, 'dmr.openbridge_transit': obe.transit !== false } }));
                const d = document.getElementById('obeDirty'); if (d) d.classList.remove('on');
            } catch (e) { toast(e.message, 'err'); }
        }

        async function restartDmr() {
            try { await api('POST', '/api/admin/dmr/restart'); toast('DMR server restarts…', 'ok'); }
            catch (e) { toast(e.message, 'err'); }
        }

        async function saveSettings(form) {
            try { afterSettingsSaved(await api('PUT', '/api/admin/settings', { changes: collectSettings(form) })); }
            catch (e) { toast(e.message, 'err'); }
        }

        async function resetSettings(section, btn) {
            if (!btn.dataset.armed) { btn.dataset.armed = '1'; btn.textContent = 'Really reset?'; return; }
            try { afterSettingsSaved(await api('POST', '/api/admin/settings/reset', { section })); }
            catch (e) { toast(e.message, 'err'); }
        }

        async function refreshUserDb() {
            try { await api('POST', '/api/admin/userdb/refresh'); toast('Callsign database is being refreshed…', 'ok'); }
            catch (e) { toast(e.message, 'err'); }
        }

        async function restartDashboard() {
            try {
                await api('POST', '/api/admin/restart');
                toast('Restarting… the page reloads in a few seconds', 'ok');
                setTimeout(() => location.reload(), 6000);
            } catch (e) { toast(e.message, 'err'); }
        }

        async function adminAudit() {
            const { audit } = await api('GET', '/api/admin/audit');
            const labels = { login: '✅ Login', login_failed: '⛔ Failed login', logout: '↩︎ Logout',
                             user_created: '➕ User created', user_updated: '✏️ User changed', user_deleted: '🗑 User deleted',
                             password_changed: '🔑 Password changed', session_revoked: '🔑 Session revoked',
                             settings_changed: '⚙️ Settings changed', settings_reset: '↺ Settings reset',
                             site_icons_refresh: '🌐 Site icons refreshed',
                             userdb_refresh: '📘 Callsign DB refresh', restart: '🔄 Dashboard restart',
                             dmr_restart: '🛰️ DMR server restart' };
            if (!audit.length) return '<div class="muted">Nothing logged yet.</div>';
            return `<table class="admin-table">
                <thead><tr><th>Time</th><th>Event</th><th>User</th><th>Detail</th><th>IP</th></tr></thead>
                <tbody>${audit.map(a => `<tr>
                    <td>${fmtTime(a.ts)}</td><td>${labels[a.action] || escapeHtml(a.action)}</td>
                    <td>${escapeHtml(a.username)}</td><td>${escapeHtml(a.detail)}</td><td><code>${escapeHtml(a.ip)}</code></td>
                </tr>`).join('')}</tbody></table>`;
        }

        // Admin → System: update, services, permissions & sudo, keep-alive – the N8 Kit views, identical in every N8 system
        function loadSysView(el, name) {
            N8Kit.sys.view(el, name, {
                req: api, console: 'sudo scripts/n8-admin.sh',
                update: {
                    load: async (force) => {
                        const u = await checkUpdate(force);
                        if (!u) throw new Error('GitHub not reachable');
                        const k = kitUpdateState(u);
                        k.extra = [['Branch', escapeHtml(u.branch || '—')],
                                   ['Restart after update', u.sudo_restart ? 'systemctl via sudo' : u.systemd ? 'by systemd (Restart=always)' : 'by hand'],
                                   ['Update now', u.can_install ? '<span class="auth-ok">allowed for you</span>' : `<span class="muted">${u.install_role === 'nobody' ? 'switched off' : 'superadmin only'}</span>`]];
                        return k;
                    },
                    onInstall: () => openUpdateDialog(),
                },
            });
        }

        async function adminSystem() {
            const s = await api('GET', '/api/admin/system');
            const yes = '<span class="auth-ok">yes</span>', no = '<span class="muted">no</span>';
            return `<div class="station-grid">
                <section class="tile"><h3>👥 Access</h3>
                    ${infoRow('Public dashboard', s.public_dashboard ? 'yes (anyone can view)' : 'no (login required)')}
                    ${infoRow('HTTPS', s.https_enabled ? (escapeHtml(s.domain || '') + ' · <a href="#" data-click="adminTab" data-args="[&quot;domains&quot;]">🔒 Domains &amp; HTTPS</a>') : '<a href="#" data-click="adminTab" data-args="[&quot;domains&quot;]">off – 🔒 Domains &amp; HTTPS</a>')}
                    ${infoRow('Superadmin', escapeHtml(s.superadmin || '— not set —'))}
                    ${infoRow('Accounts', s.users)}
                    ${infoRow('IP addresses', 'admins only')}
                    ${infoRow('Runs as', s.systemd ? 'systemd service' : 'manually (run_all.sh)')}
                    ${infoRow('DMR server (HBlink4)', s.hblink_connected ? '<span class="auth-ok">connected</span>' : '<span class="auth-guest">not connected</span>')}
                    ${infoRow('FreeRadioID IDs', s.frid_ids)}
                    ${infoRow('Avatars cached', s.frid_avatars)}
                </section>
                </div>
                <div class="set-actions" style="justify-content:flex-start">
                    <button class="btn-s" data-click="adminTab" data-args='["settings"]'>⚙️ Change settings</button>
                    ${s.systemd ? '<button class="btn-s" data-click="restartDashboard">🔄 Restart dashboard</button>' : ''}
                    ${s.hblink_connected ? '<button class="btn-s" data-click="restartDmr">🛰️ Restart DMR server</button>' : ''}
                </div>`;
        }

        // ---------- Station detail view ----------
        function escapeHtml(v) {
            return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
        }

        // Avatars come through the dashboard server: own uploads first, then
        // FreeRadioID (its grey placeholder counts as "no avatar" -> initials).
        function avatarUrl(radioId) {
            const frid = (state.config && state.config.freeradioid) || {};
            if (!radioId || frid.avatars === false) return '';
            const v = state.avatarVersion || frid.avatar_version || 0;
            return `/api/avatar/${encodeURIComponent(radioId)}?v=${v}`;
        }

        // Avatar with an initials fallback if the image cannot load
        function avatarHtml(radioId, callsign, size, url) {
            const initials = escapeHtml((callsign || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?');
            const src = url !== undefined ? url : avatarUrl(radioId);
            return `<span class="avatar" style="--size:${size}px">
                <span class="avatar-fallback">${initials}</span>
                ${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-err="remove">` : ''}
            </span>`;
        }

        function tgChipList(tgs) {
            if (tgs === null || tgs === undefined) return '<span class="chip chip-all">All talkgroups</span>';
            if (Array.isArray(tgs) && tgs.length === 0) return '<span class="chip chip-none">None</span>';
            if (!Array.isArray(tgs)) return '<span class="muted">Unknown</span>';
            return tgs.map(tg => `<span class="chip">${escapeHtml(tg)}${tgName(tg) ? `<span class="tg-name">${escapeHtml(tgName(tg))}</span>` : ''}</span>`).join('');
        }

        function infoRow(label, value) {
            if (value === undefined || value === null || value === '') return '';
            return `<div class="info-row"><span class="info-label">${label}</span><span class="info-value">${value}</span></div>`;
        }

        function mhz(v) {
            const n = parseFloat(v);
            return n ? `${(n / 1000000).toFixed(4)} MHz` : '';
        }

        function demoDetails(repeaterId) {
            const r = (state.repeaters || []).find(x => x.repeater_id == repeaterId) || {};
            return {
                repeater_id: r.repeater_id, callsign: r.callsign, connection_type: r.connection_type,
                connection: { address: '203.0.113.17:62031', uptime_seconds: Date.now() / 1000 - (r.connected_at || 0),
                              last_ping: Date.now() / 1000 - 4, missed_pings: r.missed_pings || 0, status: 'connected' },
                location: { location: r.location, latitude: '52.2965', longitude: '8.9131', height: '45' },
                frequencies: { rx_freq: r.rx_freq, tx_freq: r.tx_freq, tx_power: '25', colorcode: '1', slots: '3' },
                access_control: { connection_category: 'Default', category_description: 'Using default configuration',
                                  rpto_received: r.rpto_received, auth_method: r.auth_method,
                                  slot1_talkgroups: r.slot1_talkgroups, slot2_talkgroups: r.slot2_talkgroups,
                                  talkgroups_source: r.rpto_received ? 'RPTO' : 'Pattern/Config' },
                metadata: { description: 'Demo station', url: 'https://freeradioid.net',
                            software_id: r.software_id || '20210520_V1.6.8', package_id: r.package_id || 'MMDVM_DMO' },
                freeradioid: r.auth_method === 'freeradioid'
                    ? { registered: true, callsign: r.callsign, name: 'N8schicht Crosslink', city: 'Internet', country: 'Germany',
                        avatar: 'https://freeradioid.net/avatar-0.png' }
                    : null,
                statistics: { total_streams_today: 42, slot1_active: true, slot2_active: false },
            };
        }

        // ---------- Any radio ID: popup with FreeRadioID.net data ----------
        // Clickable ID/callsign wherever a caller shows up (Last Heard, slots, OpenBridge)
        // 1.27.0: role badges like the FRN stations in the N8-Client and the N8-Portal (👑 owner, 🛡️ admin) – a DMR ID that
        // belongs to a dashboard account (superadmin → owner, admin → admin). Hotspot/repeater IDs with two extra digits count too.
        const STATION_BADGE = { owner: ['👑', 'Server owner'], netowner: ['⭐', 'Room owner'], admin: ['🛡️', 'Admin'] };
        let stationRoles = {};
        function roleOfId(radioId) {
            const id = parseInt(radioId, 10);
            if (!id || id < 1) return '';
            return stationRoles[id] || (id >= 100000000 ? stationRoles[Math.floor(id / 100)] || '' : '');
        }
        function roleBadge(radioId) {
            const r = roleOfId(radioId), x = STATION_BADGE[r];
            return x ? `<span class="role-badge ${r}" title="${escapeHtml(x[1])}" aria-label="${escapeHtml(x[1])}">${x[0]}</span>` : '';
        }
        async function loadStationRoles() {
            try {
                const d = await (await fetch('/api/station-roles')).json();
                const next = {};
                Object.entries(d.roles || {}).forEach(([k, v]) => { next[parseInt(k, 10)] = v; });
                const changed = JSON.stringify(next) !== JSON.stringify(stationRoles);
                stationRoles = next;
                if (changed && typeof renderLastHeard === 'function') { try { renderLastHeard(); } catch (e) { } }
            } catch (e) { }
        }
        loadStationRoles();
        setInterval(loadStationRoles, 120000);

        function idLink(radioId, inner) {
            const id = parseInt(radioId, 10);
            if (!id || id < 1) return inner;
            inner = roleBadge(id) + inner;
            return `<span class="id-link" role="button" tabindex="0" title="Show station info"
                data-stop data-click="showIdDetails" data-enter="showIdDetails" ${ACT(id)}>${inner}</span>`;
        }

        function agoText(ts) {
            const sec = Math.max(0, Math.floor(Date.now() / 1000 - ts));
            if (sec < 60) return `${sec}s ago`;
            if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
            const d = new Date(ts * 1000);
            return d.toDateString() === new Date().toDateString()
                ? d.toLocaleTimeString(N8Kit.locale(), { hour: '2-digit', minute: '2-digit' })
                : d.toLocaleString(N8Kit.locale(), { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
        }

        async function showIdDetails(radioId) {
            document.querySelectorAll('.modal-overlay.id-modal').forEach(m => m.remove());
            const m = openModal(`<div class="id-card"><div class="id-loading">⏳ Loading station info …</div></div>`, 'station id-small');
            m.classList.add('id-modal');
            let d;
            try { d = await api('GET', `/api/station/${encodeURIComponent(radioId)}`); }
            catch (e) { m.querySelector('.id-card').innerHTML = `<div class="id-loading">⚠️ ${escapeHtml(e.message)}</div>`; return; }
            const p = d.profile || null;
            const h = d.heard || (state.last_heard || []).find(u => u.radio_id == d.radio_id) || null;
            const call = (p && p.callsign) || d.callsign || (h && h.callsign) || '';
            const where = p ? [p.city, p.state, p.country].filter(Boolean).join(', ') : '';
            const regPill = p && p.registered
                ? '<span class="pill pill-green">🛡️ Registered at FreeRadioID.net</span>'
                : '<span class="pill">Not registered at FreeRadioID.net</span>';
            const liveRow = h
                ? (h.active ? '<span class="on-air-pill"><span class="on-air-dot"></span>ON AIR</span>' : escapeHtml(agoText(h.last_heard)))
                : '';
            const dest = h ? (h.call_type === 'private'
                ? `👤 ${escapeHtml(h.talkgroup)}`
                : `👥 TG ${escapeHtml(h.talkgroup)}${tgName(h.talkgroup) ? ' <span class="muted">' + escapeHtml(tgName(h.talkgroup)) + '</span>' : ''}`) : '';
            m.querySelector('.id-card').innerHTML = `
                <button class="modal-close" aria-label="Close" data-click="modalRemove" data-args='["@this"]'>×</button>
                <div class="station-hero ${p && p.registered ? 'auth-freeradioid' : ''}">
                    ${avatarHtml(d.radio_id, call, 64)}
                    <div class="station-title">
                        <div class="station-callsign">${escapeHtml(call || 'Unknown callsign')}</div>
                        <div class="station-sub"><span class="rid">${escapeHtml(d.radio_id)}</span>
                            ${h ? `<span class="ts-chip">TS${escapeHtml(h.slot)}</span>` : ''}</div>
                        ${p && (p.name || where) ? `<div class="station-operator">${[p.name, where].filter(Boolean).map(escapeHtml).join(' · ')}</div>` : ''}
                        <div class="station-pills">${regPill}</div>
                    </div>
                </div>
                <div class="station-grid two id-grid">
                    <section class="tile ${p && p.registered ? 'tile-frid' : ''}"><h3>🛡️ FreeRadioID.net</h3>
                        ${p ? `
                            ${infoRow('Status', p.registered ? '<span class="auth-ok">Registered</span>' : '<span class="muted">not registered</span>')}
                            ${infoRow('Callsign', escapeHtml(p.callsign || call || '—'))}
                            ${infoRow('Name', escapeHtml(p.name || '—'))}
                            ${infoRow('Location', escapeHtml(where || '—'))}
                            ${p.remarks ? infoRow('Remarks', escapeHtml(p.remarks)) : ''}`
                          : `<p class="muted small">FreeRadioID.net knows nothing about this ID.</p>
                             ${infoRow('Callsign database', escapeHtml(d.callsign || '—'))}`}
                        ${infoRow('Profile', `<a class="modal-link" target="_blank" rel="noopener" href="https://freeradioid.net/api/dmr/user/?id=${encodeURIComponent(d.radio_id)}">freeradioid.net ↗</a>`)}
                    </section>
                    <section class="tile"><h3>🎙️ Heard here</h3>
                        ${h ? `
                            ${infoRow('Last heard', liveRow)}
                            ${infoRow('Talkgroup', dest)}
                            ${infoRow('Timeslot', 'TS' + escapeHtml(h.slot))}
                            ${infoRow('Via', escapeHtml(h.source_name || '—'))}
                            ${infoRow('Type', h.is_data ? '📟 Data' : '🎤 Voice')}`
                          : '<p class="muted small">Not in the Last Heard list right now.</p>'}
                        ${d.connected ? `<div class="set-actions" style="justify-content:flex-start;margin-top:8px">
                            <button class="btn-s" data-click="modalToRepeater" ${ACT('@this', d.radio_id)}>📶 Station logged in here – details ›</button></div>` : ''}
                    </section>
                </div>`;
        }

        async function showRepeaterDetails(repeaterId) {
            let details;
            try {
                if (new URLSearchParams(location.search).has('demo')) {
                    details = demoDetails(repeaterId);
                } else {
                    const response = await fetch(`/api/repeater/${repeaterId}`);
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    details = await response.json();
                    if (details.error) throw new Error(details.error);
                }
            } catch (error) {
                console.error('Error loading repeater details:', error);
                return;
            }

            const icons = { repeater: '📶', hotspot: '📱', network: '🔗', app: '📲', unknown: '❔' };
            const typeNames = { repeater: 'Repeater', hotspot: 'Hotspot', network: 'Network', app: 'App', unknown: 'Unknown device type' };
            const typeHelp = {
                repeater: 'Repeater: radio hardware with its own frequencies',
                hotspot: 'Hotspot: personal radio modem, e.g. Pi-Star, WPSD, MMDVM_HS',
                network: 'Network: another server connects here',
                app: 'App: phone or PC app without radio hardware, e.g. Z3DMR, DroidStar, BlueDV',
                unknown: 'The software reports a package name that is not in the detection list (admin area → Settings → Device detection)',
            };
            const ctype = ['repeater', 'hotspot', 'network', 'app'].includes(details.connection_type) ? details.connection_type : 'unknown';
            const ac = details.access_control || {};
            const conn = details.connection || {};
            const loc = details.location || {};
            const fq = details.frequencies || {};
            const md = details.metadata || {};
            const st = details.statistics || {};
            const frid = details.freeradioid;

            const authPill = ac.auth_method === 'freeradioid'
                ? '<span class="pill pill-green">🛡️ FreeRadioID verified</span>'
                : ac.auth_method === 'guest'
                    ? '<span class="pill pill-amber">👤 Guest login</span>'
                    : '<span class="pill">🔑 Server passphrase</span>';
            const regPill = frid && frid.registered && ac.auth_method !== 'freeradioid'
                ? '<span class="pill pill-green-soft">FreeRadioID registered</span>' : '';
            const statusOk = conn.status === 'connected' && !(conn.missed_pings > 0);

            const operatorLine = frid && (frid.name || frid.city || frid.country)
                ? [frid.name, [frid.city, frid.country].filter(Boolean).join(', ')].filter(Boolean).map(escapeHtml).join(' · ')
                : escapeHtml(loc.location || '');
            const hasCoords = loc.latitude && loc.longitude && parseFloat(loc.latitude) !== 0;
            const mapLink = hasCoords
                ? `<a class="modal-link" target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${encodeURIComponent(loc.latitude)}&mlon=${encodeURIComponent(loc.longitude)}#map=12/${encodeURIComponent(loc.latitude)}/${encodeURIComponent(loc.longitude)}">${escapeHtml(loc.latitude)}, ${escapeHtml(loc.longitude)} ↗</a>`
                : '';
            const lastPing = conn.last_ping ? `${Math.max(0, Math.round(Date.now() / 1000 - conn.last_ping))}s ago` : '';
            const safeUrl = md.url && /^https?:\/\//i.test(md.url) ? md.url : '';

            const modal = document.createElement('div');
            modal.className = 'modal-overlay';
            modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
            const onKey = (e) => { if (e.key === 'Escape') { modal.remove(); document.removeEventListener('keydown', onKey); } };
            document.addEventListener('keydown', onKey);

            modal.innerHTML = `
                <div class="modal-content station">
                    <button class="modal-close" aria-label="Close" data-click="modalRemove" data-args='["@this"]'>×</button>
                    <div class="station-hero ${ac.auth_method ? 'auth-' + ac.auth_method : ''}">
                        ${avatarHtml(details.repeater_id, details.callsign, 64)}
                        <div class="station-title">
                            <div class="station-callsign">${escapeHtml(details.callsign || 'Unknown')}</div>
                            <div class="station-sub">
                                <span class="rid">${escapeHtml(details.repeater_id)}</span>
                                <span class="type-badge type-${ctype}" title="${escapeHtml(typeHelp[ctype])}">${icons[ctype]} ${typeNames[ctype]}</span>
                                <span class="status-dot ${statusOk ? 'ok' : 'warn'}"></span>
                                <span>${statusOk ? 'Online' : escapeHtml(conn.status || 'unknown')}</span>
                            </div>
                            ${operatorLine ? `<div class="station-operator">${operatorLine}</div>` : ''}
                            <div class="station-pills">${authPill}${regPill}</div>
                            ${ctype === 'unknown' ? `<div class="type-hint" style="margin:6px 0 0">❔ The software reports <b>${escapeHtml((md.package_id || '').trim() || 'no package name')}</b>${(md.software_id || '').trim() ? ` (software ${escapeHtml(md.software_id.trim())})` : ''} – not in the detection list yet.</div>` : ''}
                        </div>
                    <div class="station-kpis">
                            <div class="kpi"><div class="kpi-value">${formatDuration(conn.uptime_seconds || 0)}</div><div class="kpi-label">Uptime</div></div>
                            <div class="kpi"><div class="kpi-value">${escapeHtml(st.total_streams_today ?? 0)}</div><div class="kpi-label">Calls today</div></div>
                            <div class="kpi"><div class="kpi-value"><span class="slot-led ${st.slot1_active ? 'on' : ''}"></span>TS1 <span class="slot-led second ${st.slot2_active ? 'on' : ''}"></span>TS2</div><div class="kpi-label">Activity</div></div>
                            <div class="kpi"><div class="kpi-value ${conn.missed_pings > 0 ? 'warn' : ''}">${escapeHtml(conn.missed_pings ?? 0)}</div><div class="kpi-label">Missed pings</div></div>
                        </div>

                    </div>

                    <div class="station-grid">
                        <section class="tile">
                            <h3>📢 Talkgroups <small>${escapeHtml(ac.talkgroups_source || '')}</small></h3>
                            <div class="tg-row"><span class="tg-slot">TS1</span><div class="chips">${tgChipList(ac.slot1_talkgroups)}</div></div>
                            <div class="tg-row"><span class="tg-slot">TS2</span><div class="chips">${tgChipList(ac.slot2_talkgroups)}</div></div>
                        </section>

                        <section class="tile">
                            <h3>🔐 Access</h3>
                            ${infoRow('Login', `<span class="${ac.auth_method === 'freeradioid' ? 'auth-ok' : ac.auth_method === 'guest' ? 'auth-guest' : ''}">${authLabel(ac.auth_method)}</span>`)}
                            ${infoRow('Pattern', escapeHtml(ac.connection_category))}
                            ${ac.category_description && ac.category_description !== 'Using default configuration' ? infoRow('Description', escapeHtml(ac.category_description)) : ''}
                            ${infoRow('Options (RPTO)', ac.rpto_received ? 'Received' : 'Not sent')}
                        </section>

                        <section class="tile">
                            <h3>📡 Connection</h3>
                            ${infoRow('Address', conn.address ? `<code>${escapeHtml(conn.address)}</code>` : fmtAddr(''))}
                            ${infoRow('Last ping', lastPing)}
                            ${infoRow('Software', escapeHtml(md.software_id))}
                            ${infoRow('Package', escapeHtml(md.package_id))}
                        </section>

                        <section class="tile">
                            <h3>📻 Radio</h3>
                            ${infoRow('TX', mhz(fq.tx_freq))}
                            ${infoRow('RX', mhz(fq.rx_freq))}
                            ${infoRow('Color code', escapeHtml(fq.colorcode))}
                            ${infoRow('Power', fq.tx_power ? escapeHtml(fq.tx_power) + ' W' : '')}
                            ${infoRow('Slots', escapeHtml(fq.slots))}
                            ${!mhz(fq.tx_freq) && !mhz(fq.rx_freq) && !fq.colorcode ? '<div class="muted">No radio data reported</div>' : ''}
                        </section>

                        <section class="tile">
                            <h3>📍 Location</h3>
                            ${infoRow('Location', escapeHtml(loc.location))}
                            ${infoRow('Coordinates', mapLink)}
                            ${infoRow('Height', loc.height && loc.height !== '0' ? escapeHtml(loc.height) + ' m' : '')}
                            ${infoRow('Description', escapeHtml(md.description))}
                            ${infoRow('Website', safeUrl ? `<a class="modal-link" target="_blank" rel="noopener" href="${escapeHtml(safeUrl)}">${escapeHtml(safeUrl.replace(/^https?:\/\//, ''))}</a>` : '')}
                        </section>

                        <section class="tile ${frid ? 'tile-frid' : ''}">
                            <h3>🛡️ FreeRadioID</h3>
                            ${frid ? `
                                ${infoRow('Status', frid.registered ? '<span class="auth-ok">Registered</span>' : 'Known (radioid.net)')}
                                ${infoRow('Callsign', escapeHtml(frid.callsign))}
                                ${infoRow('Name', escapeHtml(frid.name))}
                                ${infoRow('Location', escapeHtml([frid.city, frid.state, frid.country].filter(Boolean).join(', ')))}
                                ${infoRow('Profile', `<a class="modal-link" target="_blank" rel="noopener" href="https://freeradioid.net/api/dmr/user/?id=${encodeURIComponent(details.repeater_id)}">freeradioid.net ↗</a>`)}
                            ` : '<div class="muted">This ID is not registered at FreeRadioID.net.</div>'}
                        </section>
                    </div>
                </div>
            `;
            document.body.appendChild(modal);
        }
        
        function updateWebSocketStatus(connected) {
            const el = document.getElementById('wsStatus');
            
            if (connected) {
                el.innerHTML = '<span class="hdr-lbl">Live data</span><span class="hdr-sl">Live</span>';
                el.className = 'connection-status clickable connected';
                el.title = 'Live Data: Browser connected to the dashboard providing real-time updates - Click to reload';
            } else {
                el.textContent = 'Offline – click to reconnect';
                el.className = 'connection-status clickable disconnected';
                el.title = 'Live Data: Browser disconnected from dashboard server - Click to reconnect';
            }
        }
        
        function updateHBlinkStatus(connected) {
            const el = document.getElementById('hblinkStatus');
            
            if (connected) {
                el.innerHTML = '<span class="hdr-lbl">DMR server</span><span class="hdr-sl">DMR</span>';
                el.className = 'connection-status connected';
                el.title = 'DMR Server: Dashboard is connected to the DMR server';
            } else {
                el.innerHTML = '<span class="hdr-lbl">DMR server offline</span><span class="hdr-sl">DMR</span>';
                el.className = 'connection-status warning';
                el.title = 'DMR Server: Dashboard is not connected to the DMR server';
                
                // Clear stale data from display
                state.repeaters = {};
                state.streams = [];
                
                // Clear all connection groups, events, and last-heard via the
                // normal render paths. (The previous code targeted element IDs
                // that don't exist — repeatersList/eventsList/lastHeardList — so
                // the guarded blocks silently no-op'd and stale data lingered.
                // These also clear hotspots/networks/unknown, not just repeaters.)
                updateRepeaters([]);
                updateEvents([]);
                updateLastHeard([]);
                
                // Reset stats to zero
                document.getElementById('statConnections').textContent = '0';
                document.getElementById('statStreams').textContent = '0';
            }
        }
        
        function updateStats(stats, repeaters, streams) {
            // Count connected inbound repeaters
            const inboundCount = Array.isArray(repeaters) ? repeaters.filter(r => r.status === 'connected').length : 
                (repeaters ? Object.keys(repeaters).length : 0);
            // Count connected outbound connections
            const outboundList = Array.isArray(state.outbounds) ? state.outbounds : Object.values(state.outbounds || {});
            const outboundCount = outboundList.filter(o => o.status === 'connected').length;
            document.getElementById('statConnections').textContent = inboundCount + outboundCount + obpUpCount();
            document.getElementById('statStreams').textContent = 
                Array.isArray(streams) ? streams.filter(s => s.status === 'active').length :
                (streams ? Object.keys(streams).length : 0);
            document.getElementById('statTotalCalls').textContent = 
                (stats.total_calls_today || 0).toLocaleString();
            document.getElementById('statRetransmittedCalls').textContent = 
                (stats.retransmitted_calls || 0).toLocaleString();
            document.getElementById('statTotalDuration').textContent = 
                formatDuration(stats.total_duration_today || 0);

            // FreeRadioID: tile appears as soon as the server reports auth methods
            const inbound = Array.isArray(repeaters) ? repeaters : Object.values(repeaters || {});
            const fridSeen = inbound.some(r => r.auth_method === 'freeradioid' || r.auth_method === 'guest');
            const fridCard = document.getElementById('statFridCard');
            if (fridCard) {
                fridCard.style.display = fridSeen ? '' : 'none';
                const verified = inbound.filter(r => r.auth_method === 'freeradioid').length;
                const guests = inbound.filter(r => r.auth_method === 'guest').length;
                document.getElementById('statFrid').textContent = `${verified} verified`;
                document.getElementById('statFridGuests').textContent = guests ? ` · ${guests} guest` : '';
            }
        }

        // Login badge for a connection (FreeRadioID secure login)
        function authBadge(r) {
            if (r.auth_method === 'freeradioid') {
                return '<span class="auth-badge frid" title="Login verified by FreeRadioID.net – full access">🛡️ FreeRadioID ✓</span>';
            }
            if (r.auth_method === 'guest') {
                return '<span class="auth-badge guest" title="Logged in with the default passphrase – TX limited to guest talkgroups">👤 Guest</span>';
            }
            return '';
        }

        function authLabel(method) {
            return {
                freeradioid: '🛡️ FreeRadioID verified (full access)',
                guest: '👤 Guest – default passphrase, TX limited to guest talkgroups',
                local: '🔑 Server passphrase',
            }[method] || '🔑 Server passphrase';
        }
        
        function updateRepeaters(repeaters) {
            // Accept either an array or an object map for repeaters
            const repeaterList = Array.isArray(repeaters) ? repeaters : Object.values(repeaters || {});
            const connected = repeaterList.filter(r => r.status === 'connected');
            
            // Group by connection_type
            const groups = {
                repeater: connected.filter(r => r.connection_type === 'repeater'),
                hotspot: connected.filter(r => r.connection_type === 'hotspot'),
                network: connected.filter(r => r.connection_type === 'network'),
                app: connected.filter(r => r.connection_type === 'app'),
                unknown: connected.filter(r => !['repeater', 'hotspot', 'network', 'app'].includes(r.connection_type))
            };
            
            // Update total count in stats (inbound + connected outbound)
            const outboundList = Array.isArray(state.outbounds) ? state.outbounds : Object.values(state.outbounds || {});
            const outboundConnected = outboundList.filter(o => o.status === 'connected').length;
            document.getElementById('statConnections').textContent = connected.length + outboundConnected + obpUpCount();
            
            // Render each section
            renderConnectionGroup('repeaters', 'repeaterCount', groups.repeater, '📶');
            renderConnectionGroup('hotspots', 'hotspotCount', groups.hotspot, '📱');
            renderConnectionGroup('apps', 'appCount', groups.app, '📲');
            renderConnectionGroup('networks', 'networkCount', groups.network, '🔗');
            renderConnectionGroup('unknown', 'unknownCount', groups.unknown, '❔');
        }
        
        // Build per-RF-slot display arrays from net-side subscription + translations.
        // Subscriptions and translations on the wire are in network vocabulary; the
        // card shows the RF-side (what the radio user sees). Each TGID in the result
        // has {tgid, translated, title}: translated TGs are colored gold and carry a
        // hover tooltip pointing back to the net-side value.
        function rfTgLists(netSlot1, netSlot2, translations) {
            const netToRf = new Map();
            (translations || []).forEach(t => {
                // [rf_slot, rf_tgid, net_slot, net_tgid]
                netToRf.set(`${t[2]}.${t[3]}`, { rf_slot: t[0], rf_tgid: t[1] });
            });
            const rf1 = [], rf2 = [];
            function bucket(netSlot, tgs) {
                if (!Array.isArray(tgs)) return;
                tgs.forEach(tg => {
                    const xlate = netToRf.get(`${netSlot}.${tg}`);
                    if (xlate) {
                        const entry = {
                            tgid: xlate.rf_tgid,
                            translated: true,
                            title: `Net TS${netSlot}/TG${tg}`
                        };
                        (xlate.rf_slot === 1 ? rf1 : rf2).push(entry);
                    } else {
                        const entry = { tgid: tg, translated: false, title: '' };
                        (netSlot === 1 ? rf1 : rf2).push(entry);
                    }
                });
            }
            bucket(1, netSlot1);
            bucket(2, netSlot2);
            return { rf1, rf2 };
        }

        function renderTgChips(entries) {
            return entries.map(e => e.translated
                ? `<span class="translated-tg" title="${escapeHtml(e.title)}${tgName(e.tgid) ? ' · ' + escapeHtml(tgName(e.tgid)) : ''}">${e.tgid}</span>`
                : (tgName(e.tgid) ? `<span title="${escapeHtml(tgName(e.tgid))}" style="text-decoration: underline dotted rgba(255,255,255,.35); text-underline-offset: 3px;">${e.tgid}</span>` : `${e.tgid}`)
            ).join(', ');
        }

        // ---------- Connected systems: one symmetric card for every kind ----------
        // Head (avatar · name/ID · state), one row of equal chips, a fixed 2×2 grid, the time slots at the bottom.
        const CONN_KIND = { openbridge: ['↔️', 'OpenBridge'], repeaters: ['📶', 'Repeater'], hotspots: ['📱', 'Hotspot'], apps: ['📲', 'App'],
                            networks: ['🔗', 'Network inbound'], unknown: ['❔', 'Unknown device'], outbound: ['🔗', 'Network outbound'] };
        const ccAvatar = (html, kind) => `<span class="cc-av">${html}<span class="cc-kind" title="${escapeHtml(kind[1])}">${kind[0]}</span></span>`;
        const ccMhz = hz => (parseFloat(hz) / 1e6).toFixed(4);
        function ccChip(cls, icon, text, title) {
            return `<span class="cc-chip ${cls}"${title ? ` title="${escapeHtml(title)}"` : ''}><i aria-hidden="true">${icon}</i><span>${escapeHtml(text)}</span></span>`;
        }
        function ccAuthChip(method) {
            if (method === 'freeradioid') return ccChip('frid', '✓', 'FRID', 'Login verified by FreeRadioID.net – full access');
            if (method === 'guest') return ccChip('guest', '👤', 'Guest', 'Logged in with the default passphrase – TX limited to guest talkgroups');
            return '';
        }
        function ccTgs(cfg, rf, rpto) {
            if (cfg === null || cfg === undefined) return '<span class="cc-all" title="All talkgroups allowed (no configuration)">All</span>';
            if (!rf || !rf.length) return '<span class="muted" title="All talkgroups denied (empty configuration)">None</span>';
            const max = 2, shown = rf.slice(0, max);
            const html = shown.some(e => e.translated) ? renderTgChips(shown)
                : shown.map(e => `<span class="cc-tg">${escapeHtml(e.tgid)}</span>`).join('');
            const more = rf.length > max ? `<span class="cc-tg more" title="${escapeHtml(rf.map(e => e.tgid).join(', '))}">+${rf.length - max}</span>` : '';
            return `<span class="cc-tgs${rpto ? ' rpto' : ''}"${rpto ? ' title="TGs supplied by repeater via RPTO"' : ''}>${html}${more}</span>`;
        }
        // ---- Connected systems: summary pills that double as filter, empty state ----
        const CONN_FILTER_KEY = 'hblink4-conn-filter';
        let connFilter = ''; try { connFilter = localStorage.getItem(CONN_FILTER_KEY) || ''; } catch (e) { /* ignore */ }
        function connRefreshSummary() {
            const all = document.getElementById('connAll'), bar = document.getElementById('connFilter');
            if (!all || !bar) return;
            const cards = [...all.querySelectorAll('.conn-card')], counts = {};
            cards.forEach(c => { const k = (c.className.match(/kind-(\w+)/) || [])[1]; if (k) counts[k] = (counts[k] || 0) + 1; });
            if (connFilter && !counts[connFilter]) connFilter = '';
            if (connFilter) all.dataset.filter = connFilter; else delete all.dataset.filter;
            document.getElementById('connTotal').textContent = cards.length || '';
            document.getElementById('connEmpty').classList.toggle('show', !cards.length);
            const kinds = Object.keys(CONN_KIND).filter(k => counts[k]);
            const html = kinds.length < 2 ? '' : [`<button type="button" data-k="" class="${connFilter ? '' : 'on'}">All <b>${cards.length}</b></button>`]
                .concat(kinds.map(k => `<button type="button" data-k="${k}" class="${connFilter === k ? 'on' : ''}">${CONN_KIND[k][0]} ${escapeHtml(CONN_KIND[k][1])} <b>${counts[k]}</b></button>`)).join('');
            if (bar.dataset.html !== html) { bar.dataset.html = html; bar.innerHTML = html; if (window.N8Kit && N8Kit.i18n && N8Kit.i18n.apply) N8Kit.i18n.apply(bar); }
        }
        document.addEventListener('click', e => {
            const btn = e.target.closest('#connFilter button'); if (!btn) return;
            connFilter = btn.dataset.k || ''; try { localStorage.setItem(CONN_FILTER_KEY, connFilter); } catch (err) { /* ignore */ }
            connRefreshSummary();
        });
        document.addEventListener('DOMContentLoaded', () => {
            const all = document.getElementById('connAll'); if (!all) return;
            let t = 0; new MutationObserver(() => { clearTimeout(t); t = setTimeout(connRefreshSummary, 60); })
                .observe(all, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
            connRefreshSummary();
        });

        function connCard(c) {
            const click = c.click ? ` ${c.click} role="button" tabindex="0" title="Click for detailed information"` : '';
            return `<div class="repeater-card conn-card kind-${c.kind} ${c.cls || ''}" ${c.attrs || ''}>
                <div class="cc-head"${click}>
                    ${c.avatar}
                    <div class="cc-title"><div class="cc-name">${roleBadge(c.id)}<b>${escapeHtml(c.call)}</b><span class="rid">${escapeHtml(c.id)}</span></div>
                        <div class="cc-sub">${c.chips.filter(Boolean).join('')}<span class="cc-subtext">${escapeHtml(c.sub)}</span></div></div>
                    <span class="cc-state ${c.state[0]}" title="${escapeHtml(c.state[2] || '')}"><i></i>${escapeHtml(c.state[1])}</span>
                </div>
                <dl class="cc-grid">${c.cells.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
                <div class="cc-foot">${c.slots}</div>
            </div>`;
        }

        function renderConnectionGroup(sectionName, countId, connections, icon) {
            const section = document.getElementById(`${sectionName}Section`);
            const container = document.getElementById(`${sectionName}Container`);
            const countElement = document.getElementById(countId);
            
            // Show/hide section based on whether there are connections
            if (connections.length === 0) {
                section.style.display = 'none';
                return;
            }
            
            section.style.display = 'block';
            if (countElement) {
                countElement.textContent = `${connections.length}`;
            }
            
            // Get streams data to show on slots
            const streams = state.streams || [];

            // Whoever is talking (receiving RF) comes first, then hang time, then by callsign
            const onAir = (r) => streams.some(s => s.repeater_id == r.repeater_id && s.status === 'active' && !s.is_assumed);
            const busy = (r) => streams.some(s => s.repeater_id == r.repeater_id && (s.status === 'active' || s.status === 'hang_time'));
            connections = [...connections].sort((a, b) =>
                (onAir(b) - onAir(a)) || (busy(b) - busy(a)) ||
                String(a.callsign || '').localeCompare(String(b.callsign || '')));

            container.innerHTML = connections.map(r => {
                // Find active streams for this repeater (only active or hang_time, not ended)
                const slot1Stream = streams.find(s => 
                    s.repeater_id == r.repeater_id && 
                    s.slot == 1 && 
                    (s.status === 'active' || s.status === 'hang_time')
                );
                const slot2Stream = streams.find(s => 
                    s.repeater_id == r.repeater_id && 
                    s.slot == 2 && 
                    (s.status === 'active' || s.status === 'hang_time')
                );
                
                // Calculate initial connection duration
                const connectedDuration = r.connected_at ? formatDuration(Date.now() / 1000 - r.connected_at) : '—';
                const hasMissedPings = r.missed_pings > 0;
                const headerClass = hasMissedPings ? 'repeater-header-warning' : 'repeater-header';
                const hasTranslations = Array.isArray(r.translations) && r.translations.length > 0;
                const xlateTitle = hasTranslations ? `${r.translations.length} translation rule(s) active — translated TGs are shown in gold` : '';
                const xlateBadge = hasTranslations ? `<span title="${xlateTitle}">🔀</span> ` : '';
                const { rf1, rf2 } = rfTgLists(r.slot1_talkgroups, r.slot2_talkgroups, r.translations);

                const freq = parseFloat(r.tx_freq) ? `<span title="${escapeHtml('TX ' + ccMhz(r.tx_freq) + ' · RX ' + ccMhz(r.rx_freq || r.tx_freq) + ' MHz')}">${ccMhz(r.tx_freq)}</span>` : '';
                const kind = CONN_KIND[sectionName] || CONN_KIND.unknown;
                const sw = (r.package_id || '').trim();
                const swTxt = sw + ((r.software_id || '').trim() ? ' · ' + r.software_id.trim() : '');
                const chips = [ccAuthChip(r.auth_method),
                    hasTranslations ? ccChip('xlate', '🔀', String(r.translations.length), xlateTitle) : ''];
                const state = onAir(r) ? ['air', 'ON AIR'] : hasMissedPings ? ['warn', `${r.missed_pings} missed`, 'Missed keep-alive pings'] : ['ok', 'online'];
                return connCard({
                    cls: onAir(r) ? 'on-air' : '', kind: sectionName,
                    attrs: `data-repeater-id="${escapeHtml(r.repeater_id)}"`, click: `data-click="showRepeaterDetails" ${ACT(Number(r.repeater_id) || 0)}`,
                    avatar: ccAvatar(avatarHtml(r.repeater_id, r.callsign, 34), kind), call: r.callsign || 'Unknown', id: r.repeater_id,
                    sub: [r.location || 'Location unknown', sectionName === 'unknown' && sw ? swTxt : ''].filter(Boolean).join(' · '), state, chips,
                    cells: [['Online', `<span data-connected-duration data-connected-at="${escapeHtml(r.connected_at || '')}">${connectedDuration}</span>`],
                            ['TX MHz', freq || '<span class="muted">–</span>'],
                            ['TS1', ccTgs(r.slot1_talkgroups, rf1, r.rpto_received)],
                            ['TS2', ccTgs(r.slot2_talkgroups, rf2, r.rpto_received)]],
                    slots: renderSlotsCompact(slot1Stream, slot2Stream) });
            }).join('');
        }
        
        // Compact slot lines for the station grid: one line per busy slot, one line for "both idle"
        function slotDuration(stream) {
            if (!stream) return '';
            if (stream.status === 'active' && stream.start_time) {
                const e = Date.now() / 1000 - stream.start_time;
                return (e >= 0 && e < 3600 ? Math.round(e) : 0) + 's';
            }
            return stream.duration !== undefined ? Math.round(stream.duration) + 's' : '';
        }
        function renderSlotsCompact(s1, s2) {
            if (!s1 && !s2) {
                return `<div class="slots-compact"><div class="sc-row idle">
                    <span class="sc-ts">TS1</span><span class="slot-status-badge idle">IDLE</span>
                    <span class="sc-ts">TS2</span><span class="slot-status-badge idle">IDLE</span></div></div>`;
            }
            const line = (n, st) => {
                if (!st) return `<div class="sc-row idle"><span class="sc-ts">TS${n}</span><span class="slot-status-badge idle">IDLE</span></div>`;
                let cls = st.is_assumed ? 'transmitting' : 'receiving', lbl = st.is_assumed ? '⬆️ TX' : '⬇️ RX';
                if (st.status === 'hang_time') { cls = 'hang_time'; lbl = 'HANG'; }
                if (st.is_data) { cls = 'data'; lbl = 'DATA'; }
                const dst = st.call_type === 'private'
                    ? `👤 ${escapeHtml(st.dst_id)}`
                    : `<span class="sc-tg">TG${escapeHtml(st.dst_id)}</span>${tgName(st.dst_id) ? ` <span class="muted">${escapeHtml(tgName(st.dst_id))}</span>` : ''}`;
                if (cls === 'hang_time') {
                    return `<div class="sc-row ${cls}"><span class="sc-ts">TS${n}</span><span class="slot-status-badge ${cls}">${lbl}</span>
                        <span class="sc-dst">${dst}</span></div>`;
                }
                const who = idLink(st.src_id, st.talker_alias
                    ? `<b>${escapeHtml(st.talker_alias)}</b> <span class="ta-tag" title="Talker Alias${st.callsign ? ' · database: ' + escapeHtml(st.callsign) : ''}">TA</span> <span class="muted">${escapeHtml(st.src_id)}</span>`
                    : `<b>${escapeHtml(st.callsign || st.src_id || '—')}</b>${st.callsign ? ` <span class="muted">${escapeHtml(st.src_id)}</span>` : ''}`);
                return `<div class="sc-row ${cls}"><span class="sc-ts">TS${n}</span><span class="slot-status-badge ${cls}">${lbl}</span>
                    <span class="sc-who">${who}</span><span class="sc-arrow">→</span><span class="sc-dst">${dst}</span>
                    <span class="sc-dur">${slotDuration(st)}</span></div>`;
            };
            return `<div class="slots-compact">${line(1, s1)}${line(2, s2)}</div>`;
        }

        function renderSlot(slotNum, stream) {
            // Determine status and direction
            let status = 'idle';
            let statusLabel = 'IDLE';

            if (stream) {
                // Check if this is a TX (forwarded) stream or RX (received) stream
                if (stream.is_assumed) {
                    status = 'transmitting';
                    statusLabel = '⬆️ TX';
                } else {
                    status = 'receiving';
                    statusLabel = '⬇️ RX';
                }

                if (stream.status === 'hang_time') {
                    status = 'hang_time';
                    statusLabel = 'HANG';
                }

                // Data calls override the RX/HANG pill with a gold DATA pill.
                // Server stream state ends ~200ms after a single burst; the
                // 3s persistence-of-vision hold is enforced client-side via
                // DATA_PERSIST_MS in the stream_start handler.
                if (stream.is_data) {
                    status = 'data';
                    statusLabel = 'DATA';
                }
            }

            // Compose a human Type label from the two wire dimensions:
            //   call_type  ('group' | 'private')      — addressing
            //   is_data    (bool, payload kind)       — voice vs data
            function formatCallType(s) {
                if (!s) return '—';
                const addr = s.call_type === 'private' ? 'Private' : 'Group';
                const kind = s.is_data ? 'Data' : 'Voice';
                return `${addr} ${kind}`;
            }

            // Special rendering for hang time: show only TG and call type
            if (status === 'hang_time') {
                const destination = stream?.dst_id || '—';
                const callType = formatCallType(stream);
                
                return `
                    <div class="slot ${status}">
                        <div class="slot-col">
                            <div class="slot-col-label">Slot ${slotNum}</div>
                            <div class="slot-status-badge ${status}">${statusLabel}</div>
                        </div>
                        <div class="slot-col">
                            <div class="slot-col-label">Source</div>
                            <div class="slot-col-value empty">—</div>
                        </div>
                        <div class="slot-col">
                            <div class="slot-col-label">Destination</div>
                            <div class="slot-col-value highlight">${destination}${stream && stream.call_type !== 'private' ? tgNameHtml(stream.dst_id) : ''}</div>
                        </div>
                        <div class="slot-col">
                            <div class="slot-col-label">Type</div>
                            <div class="slot-col-value">${callType}</div>
                        </div>
                        <div class="slot-col">
                            <div class="slot-col-label">Duration</div>
                            <div class="slot-col-value empty">—</div>
                        </div>
                        <div class="slot-col">
                            <div class="slot-col-label">Callsign</div>
                            <div class="slot-col-value empty">—</div>
                        </div>
                    </div>
                `;
            }
            
            // Prepare field values
            const source = stream?.src_id || '—';
            const destination = stream?.dst_id || '—';
            const callType = formatCallType(stream);
            
            // Calculate real-time duration for active streams
            let duration = '—';
            if (stream) {
                if (stream.status === 'active' && stream.start_time) {
                    // For active streams, calculate elapsed time from start_time
                    const elapsed = Date.now() / 1000 - stream.start_time;
                    // Only show if elapsed time is reasonable (not negative, not more than 1 hour)
                    if (elapsed >= 0 && elapsed < 3600) {
                        duration = Math.round(elapsed) + 's';
                    } else {
                        duration = '0s';  // Reset if time is invalid
                    }
                } else if (stream.duration !== undefined) {
                    // For ended/hang_time streams, use the final duration
                    duration = Math.round(stream.duration) + 's';
                }
            }
            
            const packets = stream?.packets || 0;
            
            // Talker Alias (sent by the radio) replaces the database callsign when present
            const callsign = stream?.talker_alias
                ? `${escapeHtml(stream.talker_alias)} <span class="ta-tag" title="Talker Alias${stream.callsign ? ' · database: ' + escapeHtml(stream.callsign) : ''}">TA</span>`
                : escapeHtml(stream?.callsign || '—');
            
            return `
                <div class="slot ${status}">
                    <div class="slot-col">
                        <div class="slot-col-label">Slot ${slotNum}</div>
                        <div class="slot-status-badge ${status}">${statusLabel}</div>
                    </div>
                    <div class="slot-col">
                        <div class="slot-col-label">Source</div>
                        <div class="slot-col-value ${stream ? 'highlight' : 'empty'}">${source}</div>
                    </div>
                    <div class="slot-col">
                        <div class="slot-col-label">Destination</div>
                        <div class="slot-col-value ${stream ? 'highlight' : 'empty'}">${destination}${stream && stream.call_type !== 'private' ? tgNameHtml(stream.dst_id) : ''}</div>
                    </div>
                    <div class="slot-col">
                        <div class="slot-col-label">Type</div>
                        <div class="slot-col-value ${stream ? '' : 'empty'}">${callType}</div>
                    </div>
                    <div class="slot-col">
                        <div class="slot-col-label">Duration</div>
                        <div class="slot-col-value ${stream ? '' : 'empty'}" 
                             data-stream-duration 
                             data-start-time="${stream?.start_time || ''}" 
                             data-status="${escapeHtml(stream?.status || '')}" 
                             data-final-duration="${stream?.duration || ''}">${duration}</div>
                    </div>
                    <div class="slot-col">
                        <div class="slot-col-label">Callsign</div>
                        <div class="slot-col-value ${stream && callsign !== '—' ? '' : 'empty'}">${callsign}</div>
                    </div>
                </div>
            `;
        }
        
        function updateOpenbridges(openbridges) {
            const container = document.getElementById('openbridgesContainer');
            const countElement = document.getElementById('openbridgeCount');
            const section = document.getElementById('openbridgeSection');
            const list = Array.isArray(openbridges) ? openbridges : Object.values(openbridges || {});
            obpUpdateTile(list);

            if (list.length === 0) {
                if (section) section.style.display = 'none';
                return;
            }
            if (section) section.style.display = 'block';

            const upCount = list.filter(o => obpLink(o).up).length;
            if (countElement) countElement.textContent = upCount > 0 ? `${upCount}` : '';

            const streams = state.streams || [];
            const n = v => Number(v || 0).toLocaleString(N8Kit.locale());

            container.innerHTML = list.map(o => {
                const lk = obpLink(o), up = lk.up;
                const upDur = (up && o.connected_at) ? formatDuration(Date.now() / 1000 - o.connected_at) : '—';

                // Talkgroups only as a count per timeslot — the full list lives in the OpenBridge tab
                const tgs = o.talkgroups || {};
                const tgKeys = Object.keys(tgs);
                const ts1 = tgKeys.filter(t => String(tgs[t]) === '1').length, ts2 = tgKeys.length - ts1;
                const t = (state.obpToday || {})[o.connection_name];

                // Live streams on this trunk (OBP is stream-multiplexed — list them all)
                const active = streams.filter(s =>
                    s.connection_type === 'openbridge' &&
                    s.connection_name === o.connection_name &&
                    (s.status === 'active' || s.status === 'hang_time'));

                const st = lk.cls === 'up' ? (active.length ? ['air', 'LIVE'] : ['ok', 'online'])
                    : lk.cls === 'wait' ? ['warn', 'waiting', lk.hint] : ['bad', lk.label.toLowerCase(), lk.hint];
                const tgTxt = o.all_talkgroups ? `All · TS${o.default_slot || 2}`
                    : `${n(tgKeys.length)}${tgKeys.length ? ' · ' + obpTsSplit(ts1, ts2) : ''}`;
                return connCard({
                    kind: 'openbridge', cls: `obp-card ${up ? '' : 'is-down'} ${active.length ? 'on-air' : ''}`,
                    attrs: `data-obp="${escapeHtml(o.connection_name)}"`, click: `data-click="obpOpenCard" ${ACT('@this')}`,
                    avatar: `<span class="cc-av"><span class="cc-ico">↔️</span></span>`, call: o.connection_name, id: `NetID ${o.network_id}`,
                    sub: o.protocol ? obpProto(o) : 'OpenBridge', state: st, chips: [],
                    cells: [['Online', up && o.connected_at ? `<span data-connected-duration data-connected-at="${escapeHtml(o.connected_at)}">${upDur}</span>` : '<span class="muted">–</span>'],
                            ['Server', fmtAddr(o.remote_address, o.remote_port)],
                            ['Talkgroups', escapeHtml(tgTxt)],
                            ['Today', t ? `<span class="rx">↓${n(t.rx)}</span> <span class="tx">↑${n(t.tx)}</span>` : '<span class="muted">–</span>']],
                    slots: active.length ? `<div class="slots-compact">${active.map(obpStreamPill).join('')}</div>`
                        : `<div class="slots-compact"><div class="sc-row idle"><span class="slot-status-badge idle">IDLE</span><span class="muted">no traffic</span></div></div>` });
            }).join('');
        }

        function obpTsSplit(ts1, ts2) {
            const n = v => Number(v || 0).toLocaleString(N8Kit.locale());
            return !ts1 ? 'all on TS2' : !ts2 ? 'all on TS1' : `TS1 ${n(ts1)} · TS2 ${n(ts2)}`;
        }

        function obpStreamPill(s) {
            const who = idLink(s.src_id, s.callsign ? `${escapeHtml(s.callsign)} (${escapeHtml(s.src_id)})` : escapeHtml(s.src_id));
            // TX (forwarded to the peer) vs RX (received from the peer), with a DATA
            // override. OBP is stream-multiplexed with no hang time.
            let badge = s.is_assumed ? 'transmitting' : 'receiving';
            let label = s.is_assumed ? '⬆️ TX' : '⬇️ RX';
            if (s.is_data) { badge = 'data'; label = 'DATA'; }
            const nm = tgName(s.dst_id);
            return `<span class="obp-stream-pill">`
                 + `<span class="slot-status-badge ${badge}">${label}</span> `
                 + `${who} → <span class="slot-col-value highlight">TG${s.dst_id}</span>`
                 + (nm ? ` <span class="muted">${escapeHtml(nm)}</span>` : '')
                 + ` <span class="muted">TS${s.slot}</span></span>`;
        }

        // Live tile + Connections count include the OpenBridge trunks
        // Link state: classic OBP has no handshake (bound = up); FreeDMR enhanced OBP is up
        // only while keep-alives arrive from the far end.
        function obpLink(o) {
            if (o.status !== 'connected') return { cls: 'down', label: 'DOWN', up: false, hint: 'socket not bound' };
            if (!o.enhanced_obp) return { cls: 'up', label: 'UP', up: true, hint: '' };
            if (o.alive) return { cls: 'up', label: 'UP', up: true, hint: '' };
            if (!o.last_keepalive) return { cls: 'wait', label: 'WAITING', up: false, hint: 'no keep-alive from the far end yet' };
            return { cls: 'down', label: 'NO KEEP-ALIVE', up: false, hint: 'far end silent for more than 60 s' };
        }
        function obpList() { return Array.isArray(state.openbridges) ? state.openbridges : Object.values(state.openbridges || {}); }
        function obpUpCount() { return obpList().filter(o => obpLink(o).up).length; }
        function obpUpdateTile(list) {
            list = list || obpList();
            const card = document.getElementById('statObpCard');
            const tab = document.getElementById('mainTabObp');
            if (card) card.style.display = list.length ? '' : 'none';
            if (tab) {
                const was = tab.style.display !== 'none';
                tab.style.display = list.length ? '' : 'none';
                if (was !== !!list.length && typeof showTab === 'function') showTab(currentTab(), false);
            }
            const up = list.filter(o => obpLink(o).up).length;
            const tc = document.getElementById('obpTabCount'); if (tc) tc.textContent = list.length ? `${up}/${list.length}` : '';
            const v = document.getElementById('statObp'); if (v) v.textContent = `${up}/${list.length}`;
            const today = Object.values(state.obpToday || {});
            const rx = today.reduce((a, t) => a + (t.rx || 0), 0), tx = today.reduce((a, t) => a + (t.tx || 0), 0);
            const sub = document.getElementById('statObpSub');
            if (sub) sub.textContent = state.obpToday ? `⬇ ${rx.toLocaleString(N8Kit.locale())} · ⬆ ${tx.toLocaleString(N8Kit.locale())}` : '';
        }

        function updateOutbounds(outbounds) {
            const container = document.getElementById('outboundsContainer');
            const countElement = document.getElementById('outboundCount');
            const outboundSection = document.getElementById('outboundSection');
            
            // outbounds is always an array in state
            const outboundList = outbounds || [];
            
            // Hide entire section if no outbound connections configured
            if (outboundList.length === 0) {
                if (outboundSection) {
                    outboundSection.style.display = 'none';
                }
                return;
            }
            
            // Show section if there are outbound connections
            if (outboundSection) {
                outboundSection.style.display = 'block';
            }
            
            // Update the count in the header
            const connectedCount = outboundList.filter(o => o.status === 'connected').length;
            if (countElement) {
                countElement.textContent = connectedCount > 0 ? `${connectedCount}` : '';
            }
            
            // Get streams data to show on slots
            const streams = state.streams || [];

            container.innerHTML = outboundList.map(o => {
                // Color coding per design doc - same as repeater headers (colored text, no background)
                // - Cyan text: Connected and healthy
                // - Yellow text: Connected but missed ACKs
                // - Dark gray text: Disconnected or connecting
                
                let headerClass = 'outbound-header-connected';
                
                if (o.status === 'connected') {
                    if (o.missed_acks > 0) {
                        headerClass = 'outbound-header-warning';  // Yellow text for missed ACKs
                    } else {
                        headerClass = 'outbound-header-connected';  // Cyan text
                    }
                } else if (o.status === 'connecting' || o.status === 'disconnected') {
                    headerClass = 'outbound-header-disconnected';  // Dark gray text
                }
                
                const connectedDuration = (o.status === 'connected' && o.connected_at) ? 
                    formatDuration(Date.now() / 1000 - o.connected_at) : '—';
                
                // Status text for the first row
                let statusText = '';
                if (o.status === 'connecting') {
                    statusText = 'Connecting...';
                } else if (o.status === 'disconnected' && o.disconnect_reason) {
                    statusText = o.disconnect_reason;
                } else if (o.status === 'error' && o.error_message) {
                    statusText = o.error_message;
                } else {
                    statusText = fmtAddr(o.remote_address, o.remote_port);
                }
                
                // Find active streams for this outbound connection (by connection_name.slot key)
                const slot1Stream = streams.find(s => 
                    (s.connection_type === 'outbound' || (s.connection_name && s.connection_name === o.connection_name)) &&
                    s.connection_name === o.connection_name && 
                    Number(s.slot) === 1 && 
                    (s.status === 'active' || s.status === 'hang_time')
                ) || null;
                const slot2Stream = streams.find(s => 
                    (s.connection_type === 'outbound' || (s.connection_name && s.connection_name === o.connection_name)) &&
                    s.connection_name === o.connection_name && 
                    Number(s.slot) === 2 && 
                    (s.status === 'active' || s.status === 'hang_time')
                ) || null;
                
                const up = o.status === 'connected';
                const st = up ? (o.missed_acks > 0 ? ['warn', `${o.missed_acks} missed`] : ['ok', 'online'])
                    : o.status === 'connecting' ? ['warn', 'connecting'] : ['bad', o.status === 'error' ? 'error' : 'offline'];
                const server = (o.status === 'connected' || !statusText) ? fmtAddr(o.remote_address, o.remote_port)
                    : `<span class="${o.status === 'error' ? 'cc-err' : 'muted'}">${escapeHtml(statusText)}</span>`;
                return connCard({
                    cls: up ? '' : 'is-down', kind: 'outbound', attrs: `data-outbound-name="${escapeHtml(o.connection_name)}"`,
                    avatar: ccAvatar(avatarHtml(o.radio_id, o.connection_name, 34, ''), CONN_KIND.outbound), call: o.connection_name, id: o.radio_id,
                    sub: 'Outbound link', state: st, chips: [],
                    cells: [['Online', `<span data-connected-duration data-connected-at="${escapeHtml(up ? (o.connected_at || '') : '')}">${connectedDuration}</span>`],
                            ['Server', server],
                            ['TS1', ccTgs(o.slot1_talkgroups, (o.slot1_talkgroups || []).map(tg => ({ tgid: tg })), false)],
                            ['TS2', ccTgs(o.slot2_talkgroups, (o.slot2_talkgroups || []).map(tg => ({ tgid: tg })), false)]],
                    slots: renderSlotsCompact(slot1Stream, slot2Stream) });
            }).join('');
        }
        
        function updateStreams(streams) {
            // Streams are now displayed inline with repeaters
            // Just trigger a repeater update to refresh the display
            state.streams = Array.isArray(streams) ? streams : [];
            if (state.repeaters) {
                updateRepeaters(state.repeaters);
            }
            if (state.outbounds) {
                const outboundList = Array.isArray(state.outbounds) ? state.outbounds : Object.values(state.outbounds || {});
                updateOutbounds(outboundList);
                updateOpenbridges(state.openbridges);
            }
        }
        
        function updateEvents(events) {
            const log = document.getElementById('eventsLog');
            
            if (events.length === 0) {
                log.innerHTML = '<div class="empty-state">No events yet</div>';
                return;
            }
            
            log.innerHTML = events.slice(-20).reverse().map(e => {
                const time = new Date(e.timestamp * 1000).toLocaleTimeString();
                const dataStr = formatEventData(e.type, e.data);
                return `
                    <div class="event">
                        <div class="time">${time}</div>
                        <span class="type">${escapeHtml(e.type)}</span>
                        <span>${escapeHtml(dataStr)}</span>
                    </div>
                `;
            }).join('');
        }
        
        function updateUserDbStatus(status) {
            const el = document.getElementById('userDbStatus');
            if (!el) return;
            if (!status) { el.textContent = ''; el.title = ''; return; }

            const rows = status.loaded_rows || 0;
            const ts = status.refresh_timestamp || 0;
            const srcStatus = status.source_status || 'unknown';

            let ageStr;
            if (!ts) {
                ageStr = 'never refreshed';
            } else {
                const elapsed = Math.floor(Date.now() / 1000 - ts);
                if (elapsed < 60) ageStr = `${elapsed}s ago`;
                else if (elapsed < 3600) ageStr = `${Math.floor(elapsed / 60)}m ago`;
                else if (elapsed < 86400) ageStr = `${Math.floor(elapsed / 3600)}h ago`;
                else ageStr = `${Math.floor(elapsed / 86400)}d ago`;
            }

            let color = '#9ca3af';
            if (srcStatus === 'error') color = '#fbbf24';            // gold, matches other warnings
            else if (srcStatus === 'not_modified' || srcStatus === 'ok') color = '#9ca3af';

            el.style.color = color;
            const fridRows = status.freeradioid_rows || 0;
            el.textContent = `Callsign DB: ${rows.toLocaleString()} entries${fridRows ? ` + ${fridRows.toLocaleString()} FreeRadioID` : ''}, updated ${ageStr}`;

            // Verbose hover so operators can diagnose without digging into logs.
            const parts = [
                `Source: ${status.source_url || '(unset)'}`,
                `Status: ${srcStatus}`,
                `Rows: ${rows.toLocaleString()}`
            ];
            if (status.last_modified_header) parts.push(`Upstream Last-Modified: ${status.last_modified_header}`);
            if (status.last_error) parts.push(`Last error: ${status.last_error}`);
            if (fridRows) parts.push(`FreeRadioID registered IDs: ${fridRows.toLocaleString()}`);
            el.title = parts.join('\n');
        }

        // Re-tick the age string every 60s so it stays fresh between pushes.
        setInterval(() => {
            if (state.user_db_status) updateUserDbStatus(state.user_db_status);
        }, 60000);

        // ---- Collapsible sections -------------------------------------------
        // Every collapsible header carries data-section (a stable key). Normal
        // sections also carry data-collapse-target (the id of the body to hide).
        // Last Heard is special: collapsing it does NOT hide the body — it
        // filters the table to currently-active calls and retitles the header
        // "Active Streams". Collapse state persists in localStorage.
        const COLLAPSE_KEY = 'hblink4-collapsed-sections';
        // Default collapse state for sections the user hasn't explicitly toggled.
        // Everything starts open except Recent Events, which starts collapsed.
        const COLLAPSE_DEFAULTS = { events: true };
        let collapsedSections = {};
        try {
            collapsedSections = JSON.parse(localStorage.getItem(COLLAPSE_KEY)) || {};
        } catch (e) {
            collapsedSections = {};
        }

        function isSectionCollapsed(key) {
            // A stored preference wins; otherwise fall back to the default.
            return key in collapsedSections
                ? !!collapsedSections[key]
                : !!COLLAPSE_DEFAULTS[key];
        }

        function applySectionCollapse(key) {
            const collapsed = isSectionCollapsed(key);
            const header = document.querySelector(`.collapsible[data-section="${key}"]`);
            if (header) header.classList.toggle('collapsed', collapsed);

            if (key === 'lastHeard') { renderLastHeard(); return; }   // 1.28: the switch „On air“ replaces the old collapse

            const targetId = header && header.dataset.collapseTarget;
            const body = targetId ? document.getElementById(targetId) : null;
            if (body) body.style.display = collapsed ? 'none' : '';
        }

        function toggleSectionCollapse(key) {
            collapsedSections[key] = !isSectionCollapsed(key);
            try {
                localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsedSections));
            } catch (e) { /* ignore storage failures */ }
            applySectionCollapse(key);
        }

        function initCollapsibles() {
            document.querySelectorAll('.collapsible[data-section]').forEach(header => {
                const key = header.dataset.section;
                header.addEventListener('click', () => toggleSectionCollapse(key));
                applySectionCollapse(key);
            });
        }

        document.getElementById('lhOnly').addEventListener('click', e => {
            const b = e.target.closest('button'); if (!b) return;
            state.lhOnly = b.dataset.v === '1';
            document.querySelectorAll('#lhOnly button').forEach(x => x.classList.toggle('active', x === b));
            document.getElementById('lastHeardTitle').textContent = state.lhOnly ? 'Active Streams' : 'Last Heard';
            renderLastHeard();
        });

        function updateLastHeard(users) {
            // Persist the full list; renderLastHeard decides what to show based
            // on whether the section is collapsed (Active Streams) or not.
            state.last_heard = Array.isArray(users) ? users : [];
            renderLastHeard();
        }

        // Last Heard: compact rows. Desktop one line per entry, phone two short lines.
        // Shows the first few (desktop 8, phone 5); whoever is ON AIR is always on top.
        function lhLimit() { return window.matchMedia('(max-width: 600px)').matches ? 5 : 8; }
        function lhTime(user) {
            if (user.active) return '<span class="on-air-pill"><span class="on-air-dot"></span>ON AIR</span>';
            return escapeHtml(agoText(user.last_heard));
        }
        function renderLastHeard() {
            const list = document.getElementById('lastHeardTable');
            const more = document.getElementById('lhMore');
            if (!list) return;

            const activeOnly = !!state.lhOnly;    // 1.28: switch „On air“ in the head of the block
            let users = Array.isArray(state.last_heard) ? state.last_heard : [];
            if (activeOnly) users = users.filter(u => u.active);
            users = [...users].sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || (b.last_heard || 0) - (a.last_heard || 0));

            if (!users.length) {
                list.innerHTML = `<div class="lh-empty">${activeOnly ? 'No active streams' : 'No users heard yet'}</div>`;
                if (more) more.hidden = true;
                return;
            }
            const limit = Math.max(lhLimit(), users.filter(u => u.active).length);
            // 1.28: the block scrolls by itself – all entries, the button „Show all“ is gone
            const shown = users;
            if (more) {
                more.hidden = true;
                more.textContent = state.lhShowAll ? 'Show less ▴' : `Show all ${users.length} ▾`;
            }

            const repeaterList = Array.isArray(state.repeaters) ? state.repeaters : Object.values(state.repeaters || {});
            const repeaterById = {};
            repeaterList.forEach(r => { if (r && r.repeater_id != null) repeaterById[r.repeater_id] = r; });

            list.innerHTML = shown.map(user => {
                const srcRepeater = user.source_repeater_id != null ? repeaterById[user.source_repeater_id] : null;
                const xlate = srcRepeater && Array.isArray(srcRepeater.translations)
                    ? srcRepeater.translations.find(t => t[0] === user.slot && t[1] === user.talkgroup) : null;
                const srcXlate = xlate ? ` <span title="Translated: RF TS${xlate[0]}/TG${xlate[1]} ↔ Net TS${xlate[2]}/TG${xlate[3]}">🔀</span>` : '';
                const srcFrid = srcRepeater && srcRepeater.auth_method === 'freeradioid'
                    ? ' <span class="lh-frid" title="Source logged in via FreeRadioID">🛡️</span>' : '';
                const source = escapeHtml(user.source_name || user.repeater_id || '–') + srcXlate + srcFrid;
                const isUnit = user.call_type === 'private';
                const kind = (isUnit ? '<span title="Unit (private) call">👤</span>' : '<span title="Group call">👥</span>')
                           + (user.is_data ? '<span title="Data call (not forwarded)">📟</span>' : '<span title="Voice call">🎤</span>');
                const nm = isUnit ? '' : tgName(user.talkgroup);
                const dest = `${kind} <b class="lh-tg">${isUnit ? '' : 'TG'}${escapeHtml(user.talkgroup)}</b>${nm ? ` <span class="lh-tgname">${escapeHtml(nm)}</span>` : ''}`;
                const ta = user.talker_alias || '';
                const callsign = ta || user.callsign || '–';
                const taTag = ta ? `<span class="ta-tag" title="Talker Alias (sent by the radio)${user.callsign ? ' · database: ' + escapeHtml(user.callsign) : ''}">TA</span>` : '';
                return `
                    <div class="lh-row ${user.active ? 'lh-active' : ''}" role="listitem">
                        <div class="lh-c lh-id">${idLink(user.radio_id, escapeHtml(user.radio_id))}</div>
                        <div class="lh-c lh-call ${user.callsign || ta ? '' : 'muted'}">${idLink(user.radio_id,
                            `<span class="lh-user">${avatarHtml(user.radio_id, user.callsign, 26)}<span class="lh-cs">${escapeHtml(callsign)}</span>${taTag}`
                            + `${user.frid ? '<span class="frid-tag" title="Registered at FreeRadioID.net">FRID</span>' : ''}`
                            + `<span class="lh-mid">${escapeHtml(user.radio_id)}</span></span>`)}</div>
                        <div class="lh-c lh-src" title="Source">${source}</div>
                        <div class="lh-c lh-slot"><span class="ts-chip">TS${escapeHtml(user.slot)}</span></div>
                        <div class="lh-c lh-dst">${dest}<span class="lh-via"> · via ${source}</span></div>
                        <div class="lh-c lh-time">${lhTime(user)}</div>
                    </div>`;
            }).join('');
        }
        window.matchMedia('(max-width: 600px)').addEventListener?.('change', () => renderLastHeard());

        function processEventUpdate(event) {
            // Update last_heard if included in event
            if (event.last_heard) {
                state.last_heard = event.last_heard;
                updateLastHeard(state.last_heard);
            }
            
            // Update local state immediately based on event type
            const eventType = event.type;
            const data = event.data;
            
            switch(eventType) {
                case 'stream_start':
                    // Add or replace stream in state immediately with fresh start_time
                    // Handle both repeater and outbound streams
                    const connection_type = data.connection_type || 'repeater';
                    let startStreamIndex;

                    if (connection_type === 'outbound') {
                        startStreamIndex = state.streams.findIndex(s =>
                            s.connection_type === 'outbound' &&
                            s.connection_name === data.connection_name &&
                            s.slot === data.slot
                        );
                    } else if (connection_type === 'openbridge') {
                        // OBP is stream-multiplexed: identify by stream_id, not
                        // slot (many concurrent streams can share a slot).
                        startStreamIndex = state.streams.findIndex(s =>
                            s.connection_type === 'openbridge' &&
                            s.connection_name === data.connection_name &&
                            s.stream_id === data.stream_id
                        );
                    } else {
                        startStreamIndex = state.streams.findIndex(s =>
                            s.repeater_id == data.repeater_id && s.slot == data.slot
                        );
                    }

                    const newStream = {
                        ...data,
                        status: 'active',
                        start_time: event.timestamp  // Use fresh timestamp from event
                    };
                    if (startStreamIndex >= 0) {
                        state.streams[startStreamIndex] = newStream;
                    } else {
                        state.streams.push(newStream);
                    }

                    // Data calls: start/refresh the 3s persistence timer so
                    // the gold DATA pill stays visible long enough to read.
                    // Voice calls: clear any lingering data timer for this
                    // slot (a real voice transmission supersedes).
                    {
                        const persistConnId = (connection_type === 'outbound' || connection_type === 'openbridge')
                            ? data.connection_name : data.repeater_id;
                        // OBP is stream-multiplexed — scope the persist timer to the
                        // stream_id, not the slot (multiple streams share a slot).
                        const persistScope = connection_type === 'openbridge' ? data.stream_id : data.slot;
                        const persistKey = dataPersistKey(connection_type, persistConnId, persistScope);
                        if (data.is_data) {
                            scheduleDataPersistDrop(persistKey, connection_type, (s) => {
                                if (connection_type === 'outbound') {
                                    return s.connection_type === 'outbound'
                                        && s.connection_name === data.connection_name
                                        && Number(s.slot) === Number(data.slot);
                                }
                                if (connection_type === 'openbridge') {
                                    return s.connection_type === 'openbridge'
                                        && s.connection_name === data.connection_name
                                        && s.stream_id === data.stream_id;
                                }
                                return s.repeater_id == data.repeater_id
                                    && Number(s.slot) === Number(data.slot);
                            });
                        } else {
                            clearDataPersist(persistKey);
                        }
                    }

                    // Immediately update the display
                    if (connection_type === 'outbound') {
                        updateOutbounds(state.outbounds);
                        updateOpenbridges(state.openbridges);
                    } else if (connection_type === 'openbridge') {
                        updateOpenbridges(state.openbridges);
                    } else if (state.repeaters) {
                        updateRepeaters(state.repeaters);
                    }
                    // Update last heard display
                    updateLastHeard(state.last_heard);
                    break;

                case 'talker_alias': {
                    // DMR Talker Alias of a running call: replaces the name in slots, cards and Last Heard
                    const ct = data.connection_type || 'repeater';
                    const st = state.streams.find(s => ct === 'openbridge'
                        ? (s.connection_type === 'openbridge' && s.connection_name === data.connection_name && s.stream_id === data.stream_id)
                        : ct === 'outbound'
                            ? (s.connection_type === 'outbound' && s.connection_name === data.connection_name && Number(s.slot) === Number(data.slot))
                            : (s.repeater_id == data.repeater_id && Number(s.slot) === Number(data.slot)));
                    if (st) { st.talker_alias = data.talker_alias; st.talker_alias_complete = !!data.complete; }
                    if (ct === 'outbound') { updateOutbounds(state.outbounds); updateOpenbridges(state.openbridges); }
                    else if (ct === 'openbridge') updateOpenbridges(state.openbridges);
                    else if (state.repeaters) updateRepeaters(state.repeaters);
                    updateLastHeard(state.last_heard);
                    break;
                }
                    
                case 'stream_end':
                    if (!data.is_assumed) scheduleTgRefresh();   // talkgroup statistics
                    // Update stream status to hang_time
                    const endConnectionType = data.connection_type || 'repeater';

                    if (endConnectionType === 'openbridge') {
                        obpScheduleRefresh();
                        // OBP has no hang time — drop the ended stream outright so
                        // the pill clears immediately (matches server.py, which
                        // deletes OBP streams on end). Multiplexed: match by
                        // stream_id. Data pills are governed by the persistence
                        // timer; leave those for scheduleDataPersistDrop to remove.
                        const endObp = state.streams.find(s =>
                            s.connection_type === 'openbridge' &&
                            s.connection_name === data.connection_name &&
                            s.stream_id === data.stream_id);
                        if (endObp && !endObp.is_data) {
                            state.streams = state.streams.filter(s =>
                                !(s.connection_type === 'openbridge' &&
                                  s.connection_name === data.connection_name &&
                                  s.stream_id === data.stream_id));
                        }
                        updateOpenbridges(state.openbridges);
                        break;
                    }

                    const endStreamIndex = state.streams.findIndex(s => {
                        if (endConnectionType === 'outbound') {
                            return s.connection_type === 'outbound' &&
                                   s.connection_name === data.connection_name &&
                                   Number(s.slot) === Number(data.slot);
                        }
                        return s.repeater_id == data.repeater_id && Number(s.slot) === Number(data.slot);
                    });
                    if (endStreamIndex >= 0) {
                        const existingStream = state.streams[endStreamIndex];
                        // Data streams: do not transition to hang_time. The
                        // persistence timer controls DATA pill lifetime; a
                        // mid-persistence hang_time flip would just cause a
                        // hang-time rendering to flash before the timer drops
                        // the stream. Let the timer handle removal.
                        if (!existingStream.is_data) {
                            existingStream.status = 'hang_time';
                            existingStream.hang_time = data.hang_time !== undefined ? data.hang_time : 0;
                            const packetCount = (data.packet_count !== undefined) ? data.packet_count :
                                (data.packets !== undefined ? data.packets : (existingStream.packets !== undefined ? existingStream.packets : 0));
                            existingStream.packets = packetCount;
                            existingStream.duration = data.duration;
                            existingStream.end_reason = data.end_reason || data.reason || existingStream.end_reason || 'unknown';
                        }
                    }
                    // Immediately update the display
                    if (endConnectionType === 'outbound') {
                        const outboundList = Array.isArray(state.outbounds) ? state.outbounds : Object.values(state.outbounds || {});
                        updateOutbounds(outboundList);
                        updateOpenbridges(state.openbridges);
                    } else if (state.repeaters) {
                        updateRepeaters(state.repeaters);
                        // Update last heard display for repeater RX streams
                        updateLastHeard(state.last_heard);
                    }
                    break;
                    
                case 'hang_time_expired':
                    // Remove the stream from state
                    const hangConnectionType = data.connection_type || 'repeater';
                    state.streams = state.streams.filter(s => {
                        if (hangConnectionType === 'outbound') {
                            return !(s.connection_type === 'outbound' &&
                                     s.connection_name === data.connection_name &&
                                     Number(s.slot) === Number(data.slot));
                        }
                        return !(s.repeater_id == data.repeater_id && Number(s.slot) === Number(data.slot));
                    });
                    // Immediately update the display
                    if (hangConnectionType === 'outbound') {
                        const outboundList = Array.isArray(state.outbounds) ? state.outbounds : Object.values(state.outbounds || {});
                        updateOutbounds(outboundList);
                        updateOpenbridges(state.openbridges);
                    } else if (state.repeaters) {
                        updateRepeaters(state.repeaters);
                        // Also update last heard display for repeater RX streams
                        updateLastHeard(state.last_heard);
                    }
                    break;
                    

                    
                case 'repeater_connected':
                    // Update repeater info (especially missed_pings for yellow warning indicator)
                    if (state.repeaters && data.repeater_id) {
                        const repeaterIndex = state.repeaters.findIndex(r => r.repeater_id == data.repeater_id);
                        if (repeaterIndex >= 0) {
                            const oldMissedPings = state.repeaters[repeaterIndex].missed_pings || 0;
                            const newMissedPings = data.missed_pings !== undefined ? data.missed_pings : 0;
                            
                            // Update the repeater data while preserving other fields
                            state.repeaters[repeaterIndex] = {
                                ...state.repeaters[repeaterIndex],
                                ...data,
                                last_ping: data.last_ping || state.repeaters[repeaterIndex].last_ping,
                                missed_pings: newMissedPings
                            };
                            
                            // Play appropriate tone based on missed_pings change
                            if (oldMissedPings === 0 && newMissedPings > 0) {
                                // Repeater just missed a ping (blue -> yellow)
                                playAlertTone();
                            } else if (oldMissedPings > 0 && newMissedPings === 0) {
                                // Ping restored (yellow -> blue)
                                playConnectTone();
                            }
                            
                            // Immediately refresh the display to update yellow warning
                            updateRepeaters(state.repeaters);
                        } else {
                            // New repeater connection
                            playConnectTone();
                        }
                    }
                    break;
                
                case 'repeater_details':
                    // Store detailed repeater information (sent once on connection)
                    if (data.repeater_id) {
                        state.repeater_details[data.repeater_id] = data;
                    }
                    break;
                    
                case 'repeater_disconnected':
                    // Remove repeater from state immediately
                    if (state.repeaters && state.repeaters[data.repeater_id]) {
                        playDisconnectTone();
                        delete state.repeaters[data.repeater_id];
                        // Remove from DOM immediately
                        const repeaterCard = document.querySelector(`[data-repeater-id="${data.repeater_id}"]`);
                        if (repeaterCard) {
                            repeaterCard.remove();
                        }
                        // Also clean up any streams from this repeater
                        state.streams = state.streams.filter(s => s.repeater_id != data.repeater_id);
                        // Update stats
                        updateStats(state.stats, state.repeaters, state.streams);
                    }
                    break;
                
                case 'outbound_connected':
                    // Add/update outbound connection
                    const outboundIdx = state.outbounds.findIndex(o => o.connection_name === data.connection_name);
                    if (outboundIdx >= 0) {
                        state.outbounds[outboundIdx] = { ...data, status: 'connected' };
                    } else {
                        state.outbounds.push({ ...data, status: 'connected' });
                    }
                    updateOutbounds(state.outbounds);
                    updateOpenbridges(state.openbridges);
                    playConnectTone();
                    break;
                
                case 'outbound_connecting':
                    // Outbound connection is attempting to connect
                    const connectingIdx = state.outbounds.findIndex(o => o.connection_name === data.connection_name);
                    if (connectingIdx >= 0) {
                        state.outbounds[connectingIdx] = { ...data, status: 'connecting' };
                    } else {
                        state.outbounds.push({ ...data, status: 'connecting' });
                    }
                    updateOutbounds(state.outbounds);
                    updateOpenbridges(state.openbridges);
                    break;
                
                case 'outbound_disconnected':
                    // Update outbound connection to disconnected (don't remove)
                    const disconnectIdx = state.outbounds.findIndex(o => o.connection_name === data.connection_name);
                    if (disconnectIdx >= 0) {
                        state.outbounds[disconnectIdx] = { ...state.outbounds[disconnectIdx], ...data, status: 'disconnected' };
                        updateOutbounds(state.outbounds);
                        updateOpenbridges(state.openbridges);
                        playDisconnectTone();
                    }
                    break;
                
                case 'outbound_error':
                    // Update outbound connection error status
                    const errorIdx = state.outbounds.findIndex(o => o.connection_name === data.connection_name);
                    if (errorIdx >= 0) {
                        state.outbounds[errorIdx] = { ...state.outbounds[errorIdx], ...data, status: 'error' };
                    } else {
                        state.outbounds.push({ ...data, status: 'error' });
                    }
                    updateOutbounds(state.outbounds);
                    updateOpenbridges(state.openbridges);
                    playAlertTone();
                    break;

                case 'openbridge_connected':
                    // OBP trunk is up. There is no handshake to observe — "up"
                    // means the socket is bound and the trunk is configured, so
                    // this event is also re-sent on every sync_request. Treat it
                    // as idempotent (upsert, no tone) rather than an arrival.
                    // connected_at comes from the event envelope, matching what
                    // the server stamps on its own copy, so the card can show uptime.
                    {
                        const obpIdx = state.openbridges.findIndex(o => o.connection_name === data.connection_name);
                        if (obpIdx >= 0) {
                            state.openbridges[obpIdx] = {
                                ...state.openbridges[obpIdx], ...data,
                                status: 'connected',
                                connected_at: state.openbridges[obpIdx].connected_at || event.timestamp,
                                last_activity: event.timestamp
                            };
                        } else {
                            state.openbridges.push({
                                ...data,
                                status: 'connected',
                                connected_at: event.timestamp,
                                last_activity: event.timestamp
                            });
                        }
                        updateOpenbridges(state.openbridges);
                    }
                    break;

                case 'openbridge_status': {
                    const st = obpList().find(o => o.connection_name === data.connection_name);
                    if (st) Object.assign(st, data);
                    updateOpenbridges(state.openbridges);
                    if (obp.visible) renderObp();
                    break;
                }
                case 'openbridge_disconnected':
                    // Not emitted by the core today (a bound socket has nothing to
                    // drop), but the server already handles it — wire the browser
                    // to match so the card follows if that ever changes.
                    {
                        const obpDownIdx = state.openbridges.findIndex(o => o.connection_name === data.connection_name);
                        if (obpDownIdx >= 0) {
                            state.openbridges[obpDownIdx] = {
                                ...state.openbridges[obpDownIdx], ...data,
                                status: 'disconnected',
                                disconnected_at: event.timestamp
                            };
                            updateOpenbridges(state.openbridges);
                        }
                    }
                    break;
            }
        }
        
        function formatEventData(type, data) {
            switch(type) {
                case 'repeater_connected':
                    return `Repeater ${data.radio_id} (${data.callsign || 'UNKNOWN'}) connected${data.address ? ' from ' + data.address : ''}`;
                case 'repeater_disconnected':
                    return `Repeater ${data.repeater_id} (${data.callsign || 'UNKNOWN'}) disconnected - ${data.reason || 'unknown reason'}`;
                case 'stream_start':
                    return `Stream started: ${data.src_id} → TG ${data.dst_id} on repeater ${data.repeater_id} slot ${data.slot}`;
                case 'stream_update':
                    return `Stream update: ${data.packets} packets, ${data.duration}s`;
                case 'stream_end':
                    const endReason = data.end_reason || data.reason || 'unknown';
                    const hangTime = data.hang_time ? `, entering hang time (${data.hang_time}s)` : '';
                    return `Stream ended (${endReason}): ${data.packets} packets, ${data.duration}s${hangTime}`;
                case 'hang_time_expired':
                    return `Hang time expired: Repeater ${data.repeater_id} slot ${data.slot}`;
                default:
                    return JSON.stringify(data);
            }
        }
        
        function handleEvent(event) {
            // Re-fetch state and update local state object
            fetch('/api/repeaters').then(r => r.json()).then(data => {
                state.repeaters = data.repeaters;
                updateRepeaters(data.repeaters);
            });
            fetch('/api/streams').then(r => r.json()).then(data => {
                state.streams = data.streams;
                updateStreams(data.streams);
            });
            fetch('/api/events?limit=10').then(r => r.json()).then(data => {
                state.events = data.events;
                updateEvents(data.events);
            });
            fetch('/api/stats').then(r => r.json()).then(data => {
                state.stats = data.stats;
                // Compute total connections: inbound repeaters + connected outbounds
                const outboundList = Array.isArray(state.outbounds) ? state.outbounds : Object.values(state.outbounds || {});
                const outboundConnected = outboundList.filter(o => o.status === 'connected').length;
                document.getElementById('statConnections').textContent = data.repeaters_connected + outboundConnected + obpUpCount();
                document.getElementById('statStreams').textContent = data.active_streams;
                document.getElementById('statTotalCalls').textContent = data.stats.total_calls_today.toLocaleString();
                document.getElementById('statRetransmittedCalls').textContent = data.stats.retransmitted_calls.toLocaleString();
                document.getElementById('statTotalDuration').textContent = formatDuration(data.stats.total_duration_today || 0);
            });
        }
        
        // Update active stream durations and connection durations every second (without re-rendering everything)
        setInterval(() => {
            // Update stream durations
            document.querySelectorAll('[data-stream-duration]').forEach(el => {
                const status = el.dataset.status;
                const startTime = parseFloat(el.dataset.startTime);
                const finalDuration = parseFloat(el.dataset.finalDuration);
                
                if (status === 'active' && startTime) {
                    const elapsed = Date.now() / 1000 - startTime;
                    // Only update if elapsed time is reasonable (between 0 and 10 minutes)
                    // This prevents showing huge elapsed times when old data hasn't been cleared yet
                    if (elapsed >= 0 && elapsed < 600) {
                        el.textContent = Math.round(elapsed) + 's';
                    }
                } else if (finalDuration && status !== 'active') {
                    // For ended/hang_time streams, show final duration (don't let timer run)
                    if (!el.textContent.startsWith(Math.round(finalDuration) + 's')) {
                        el.textContent = Math.round(finalDuration) + 's';
                    }
                }
            });
            
            // Update connection durations
            document.querySelectorAll('[data-connected-duration]').forEach(el => {
                const connectedAt = parseFloat(el.dataset.connectedAt);
                if (connectedAt) {
                    const elapsed = Date.now() / 1000 - connectedAt;
                    el.textContent = formatDuration(elapsed);
                }
            });
        }, 1000);
        
        // Keep connection alive
        setInterval(() => {
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send('ping');
            }
        }, 30000);
        
        // Add click handlers to status badges
        document.getElementById('wsStatus').addEventListener('click', () => {
            const el = document.getElementById('wsStatus');
            if (el.classList.contains('disconnected')) {
                // Try to reconnect WebSocket immediately
                if (reconnectTimeout) {
                    clearTimeout(reconnectTimeout);
                    reconnectTimeout = null;
                }
                if (ws) {
                    ws.close();
                }
                connectWebSocket();
            } else {
                // Reload page when connected
                location.reload();
            }
        });
        
        // HBlink4 badge is not clickable - it's just a status indicator
        // Users can't control the server-side connection from the browser
        
        // Set up audio toggle button
        document.getElementById('audioToggle').addEventListener('click', toggleAudio);
        updateAudioToggle();
        
        // ---------------------------------------------------------------------------
        // Demo mode (?demo in URL) — coherent static scenario, no WebSocket/server.
        // Paradigm (HBlink4 = edge access server fed by an HBlink3 core over OBP):
        //   • OBP-Funkerportal trunk carries US-Nationwide (31/TS1), KS-Statewide
        //     (3120/TS2) and MO-Local (3100/TS2) to/from the core.
        //   • N0CAL is transmitting KS-Statewide (3120) IN on the trunk → delivered
        //     to subscribed devices (W0ABC, KD0XYZ) on TS2.
        //   • W0ABC keyed US-Nationwide (31) on its TS1 → egresses OUT the trunk.
        //   • W0DEF just finished MO-Local (3100) on KD0XYZ TS1 → TX hang.
        //   • N0MJS has an RF translation TS2/TG8 ↔ Net TS2/TG3120 (shown gold).
        // The 1s ticker still runs, so active durations count up live.
        // ---------------------------------------------------------------------------
        function loadDemo() {
            const now = Date.now() / 1000;   // unix seconds

            state.repeaters = [
                { repeater_id: 265800, callsign: 'XL0DIG', location: 'Auf der Nachtschicht',
                  status: 'connected', connection_type: 'repeater',
                  rx_freq: '448800000', tx_freq: '443800000',
                  connected_at: now - 3672, missed_pings: 0,
                  slot1_talkgroups: [31], slot2_talkgroups: [3120, 3100],
                  translations: [], rpto_received: false, auth_method: 'freeradioid' },
                { repeater_id: 3112002, callsign: 'KD0XYZ', location: 'Lawrence, KS',
                  status: 'connected', connection_type: 'hotspot',
                  rx_freq: '', tx_freq: '',
                  connected_at: now - 1245, missed_pings: 0,
                  slot1_talkgroups: [3100], slot2_talkgroups: [3120],
                  translations: [], rpto_received: true, auth_method: 'guest' },
                { repeater_id: 2629001, callsign: 'DL9APP', location: '',
                  status: 'connected', connection_type: 'app', package_id: 'Z3DMR', software_id: '20261118',
                  rx_freq: '433550000', tx_freq: '433550000',
                  connected_at: now - 2060, missed_pings: 0,
                  slot1_talkgroups: null, slot2_talkgroups: null,
                  translations: [], rpto_received: true, auth_method: 'freeradioid' },
                { repeater_id: 2629002, callsign: 'DO7SDR', location: 'Minden',
                  status: 'connected', connection_type: 'unknown', package_id: 'OpenGD77-Net', software_id: 'v4.2',
                  rx_freq: '', tx_freq: '',
                  connected_at: now - 640, missed_pings: 0,
                  slot1_talkgroups: [262], slot2_talkgroups: [26501],
                  translations: [], rpto_received: false, auth_method: 'guest' },
                { repeater_id: 3112003, callsign: 'N0MJS', location: 'Wichita, KS',
                  status: 'connected', connection_type: 'repeater',
                  rx_freq: '449500000', tx_freq: '444500000',
                  connected_at: now - 412, missed_pings: 1,
                  slot1_talkgroups: [31], slot2_talkgroups: [3120],
                  translations: [[2, 8, 2, 3120]], rpto_received: false },
            ];

            state.outbounds = [
                { connection_name: 'KC-REGIONAL', radio_id: 3129200, status: 'connected',
                  connected_at: now - 5412, missed_acks: 0,
                  remote_address: '10.5.0.1', remote_port: 54001,
                  slot1_talkgroups: [31], slot2_talkgroups: [3100] },
            ];

            state.openbridges = [
                { connection_name: 'OBP-Funkerportal', network_id: 2624, status: 'connected',
                  connected_at: now - 8130, last_activity: now - 4,
                  remote_address: 'freedmr.funkerportal.de', remote_port: 62046, local_port: 51084,
                  description: 'N8schicht-Bridge zum Funkerportal (FreeDMR, DMRE v5)',
                  preserve_source_peer: false, enhanced_obp: true, alive: true, last_keepalive: now - 4,
                  peer_version: 5, tx_version: 5, protocol: 'FreeDMR OBP v5 enhanced relaxed',
                  all_talkgroups: true, default_slot: 2, talkgroups: {} },
            ];

            // Like the server does for visitors: addresses and ports only for admins (?demo&admin shows them)
            if (!new URLSearchParams(location.search).has('admin')) {
                const strip = o => ['remote_address', 'remote_port', 'local_address', 'local_port', 'address', 'port'].forEach(k => delete o[k]);
                state.openbridges.forEach(strip); state.outbounds.forEach(strip); state.repeaters.forEach(strip);
            }

            state.streams = [
                // Call A: KS-Statewide (3120) inbound on the trunk → devices (TS2)
                { connection_type: 'openbridge', connection_name: 'OBP-Funkerportal', slot: 2,
                  status: 'active', is_assumed: false, is_data: false, call_type: 'group',
                  src_id: 3188765, callsign: 'N0CAL', dst_id: 3120, start_time: now - 6 },
                { repeater_id: 265800, slot: 2, status: 'active', is_assumed: true,
                  is_data: false, call_type: 'group', src_id: 3188765, dst_id: 3120, start_time: now - 6 },
                { repeater_id: 3112002, slot: 2, status: 'active', is_assumed: true,
                  is_data: false, call_type: 'group', src_id: 3188765, dst_id: 3120, start_time: now - 6 },
                // Call B: XL0DIG keys US-Nationwide (31) on TS1 → egress OUT the trunk
                { repeater_id: 265800, slot: 1, status: 'active', is_assumed: false,
                  is_data: false, call_type: 'group', src_id: 265800, callsign: 'XL0DIG', dst_id: 31, start_time: now - 4,
                  talker_alias: 'XL0DIG Nachtschicht', talker_alias_complete: true },
                { connection_type: 'openbridge', connection_name: 'OBP-Funkerportal', slot: 1,
                  status: 'active', is_assumed: true, is_data: false, call_type: 'group',
                  src_id: 265800, callsign: 'XL0DIG', dst_id: 31, start_time: now - 4 },
                // Call C: MO-Local (3100) just ended on KD0XYZ TS1 → TX hang
                { repeater_id: 3112002, slot: 1, status: 'hang_time', is_assumed: true,
                  is_data: false, call_type: 'group', src_id: 3161001, dst_id: 3100, start_time: now - 22 },
            ];

            state.last_heard = [
                { radio_id: 3188765, callsign: 'N0CAL', talkgroup: 3120, slot: 2,
                  call_type: 'group', is_data: false, active: true, connection_type: 'openbridge', start: now - 6,
                  source_name: 'OBP-Funkerportal', last_heard: now - 6 },
                { radio_id: 265800, callsign: 'XL0DIG', talkgroup: 31, slot: 1,
                  call_type: 'group', is_data: false, active: true, talker_alias: 'XL0DIG Nachtschicht', connection_type: 'repeater', start: now - 4,
                  source_name: 'XL0DIG', source_repeater_id: 265800, last_heard: now - 4, frid: true },
                { radio_id: 3161001, callsign: 'W0DEF', talkgroup: 3100, slot: 1, duration: 18.4,
                  call_type: 'group', is_data: false, active: false, talker_alias: 'W0DEF Dave Topeka', connection_type: 'repeater',
                  source_name: 'KD0XYZ', source_repeater_id: 3112002, last_heard: now - 22, frid: true },
                { radio_id: 2629001, callsign: 'DL9APP', talkgroup: 262, slot: 2, duration: 41.2,
                  call_type: 'group', is_data: false, active: false, connection_type: 'repeater', frid: true,
                  source_name: 'DL9APP', source_repeater_id: 2629001, last_heard: now - 64 },
                { radio_id: 3112003, callsign: 'KE0FGH', talkgroup: 265800, slot: 2, duration: 7.9,
                  call_type: 'private', is_data: false, active: false, connection_type: 'repeater',
                  source_name: 'N0MJS', source_repeater_id: 3112003, last_heard: now - 95 },
                { radio_id: 2629002, callsign: 'DO7SDR', talkgroup: 26501, slot: 2, duration: 23.5,
                  call_type: 'group', is_data: false, active: false, connection_type: 'repeater',
                  source_name: 'DO7SDR', source_repeater_id: 2629002, last_heard: now - 121 },
                { radio_id: 3112002, callsign: 'KD0XYZ', talkgroup: 3100, slot: 1, duration: 1.2,
                  call_type: 'group', is_data: true, active: false, connection_type: 'repeater',
                  source_name: 'KD0XYZ', source_repeater_id: 3112002, last_heard: now - 140 },
                { radio_id: 2624077, callsign: 'DK2NET', talkgroup: 262, slot: 2, duration: 32.6,
                  call_type: 'group', is_data: false, active: false, connection_type: 'openbridge',
                  source_name: 'OBP-Funkerportal', last_heard: now - 188 },
                { radio_id: 3129100, callsign: '', talkgroup: 31, slot: 1, duration: 12.1,
                  call_type: 'group', is_data: false, active: false, connection_type: 'outbound',
                  source_name: 'KC-REGIONAL', last_heard: now - 305 },
                { radio_id: 2629311, callsign: 'DG3ABC', talkgroup: 26501, slot: 2, duration: 54.0,
                  call_type: 'group', is_data: false, active: false, connection_type: 'openbridge',
                  source_name: 'OBP-Funkerportal', last_heard: now - 420 },
            ];
            state.events = [
                { type: 'repeater_connected', timestamp: now - 640, data: { radio_id: 2629002, callsign: 'DO7SDR' } },
                { type: 'repeater_connected', timestamp: now - 412, data: { radio_id: 3112003, callsign: 'N0MJS' } },
            ];

            state.stats = { total_calls_today: 1287, total_duration_today: 14520, retransmitted_calls: 342 };
            state.user_db_status = null;

            updateHBlinkStatus(true);
            updateWebSocketStatus(true);
            updateRepeaters(state.repeaters);
            updateOutbounds(state.outbounds);
            updateOpenbridges(state.openbridges);
            updateEvents(state.events);
            updateStats(state.stats, state.repeaters, state.streams);
            updateLastHeard(state.last_heard);
            updateUserDbStatus(state.user_db_status);
        }

        // 🧩 1.28: every change of the live data also redraws the blocks of the live view (radio, stations, events, display)
        ['updateRepeaters', 'updateOutbounds', 'updateOpenbridges', 'updateStreams', 'updateEvents', 'updateStats', 'updateLastHeard',
         'updateHBlinkStatus', 'updateWebSocketStatus'].forEach(name => {
            const fn = window[name];
            if (typeof fn !== 'function') return;
            window[name] = function () { const r = fn.apply(this, arguments); if (typeof N8Live !== 'undefined') N8Live.update(); return r; };
        });

        // ================= Talkgroup names (N8schicht list + own names) =================
        state.tgNames = {};
        async function loadTgNames() {
            try { state.tgNames = (await (await fetch('/api/talkgroups', { credentials: 'same-origin' })).json()).names || {}; }
            catch (e) { return; }
            refreshTgViews();
        }
        function tgName(tg) { return (state.tgNames && state.tgNames[tg]) || ''; }
        function tgNameHtml(tg) { const n = tgName(tg); return n ? `<span class="tg-name" title="${escapeHtml(n)}">${escapeHtml(n)}</span>` : ''; }
        function refreshTgViews() {
            try { updateLastHeard(state.last_heard); updateRepeaters(state.repeaters); } catch (e) {}
            try {
                if (obpDemo() && obpList()[0] && !obpList()[0].all_talkgroups) { obpList()[0].talkgroups = demoObpTgs(); updateOpenbridges(state.openbridges); }
                if (obp.visible) loadObp();
            } catch (e) {}
            if (tgd.data) renderTgDir();
            if (typeof cf !== 'undefined' && cf.data) renderConnect();
        }

        // ================= Talkgroup directory =================
        const tgd = { data: null, filter: 'all', limit: 150 };
        async function loadTgDir() {
            try { tgd.data = await (await fetch('/api/talkgroups?activity=1', { credentials: 'same-origin' })).json(); }
            catch (e) { return; }
            state.tgNames = tgd.data.names || state.tgNames;
            renderTgDir();
        }
        function renderTgDir() {
            const d = tgd.data; if (!d) return;
            const q = document.getElementById('tgDirSearch').value.trim().toLowerCase();
            const own = new Set(d.own || []), act = d.activity || {};
            let rows = [...new Set([...Object.keys(d.names), ...Object.keys(act)])].map(tg => ({ tg, name: d.names[tg] || '', a: act[tg], own: own.has(tg) }));
            if (tgd.filter === 'active') rows = rows.filter(r => r.a);
            if (tgd.filter === 'own') rows = rows.filter(r => r.own);
            if (q) rows = rows.filter(r => r.tg.startsWith(q) || r.name.toLowerCase().includes(q));
            rows.sort((x, y) => tgd.filter === 'active' ? y.a.duration - x.a.duration : Number(x.tg) - Number(y.tg));
            document.getElementById('tgDirCount').textContent = rows.length.toLocaleString(N8Kit.locale());
            const shown = rows.slice(0, tgd.limit);
            const dt = ts => new Date(ts * 1000).toLocaleString(N8Kit.locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
            document.getElementById('tgDirBody').innerHTML = shown.length ? shown.map(r => `<tr><td><b>${escapeHtml(r.tg)}</b></td>
                <td style="white-space:normal">${escapeHtml(r.name) || '<span style="color:var(--text-dim)">–</span>'}${r.own ? '<span class="own-tag">own</span>' : ''}</td>
                <td class="num">${r.a ? r.a.calls.toLocaleString(N8Kit.locale()) : '<span style="color:var(--text-dim)">–</span>'}</td>
                <td class="num hide-sm">${r.a ? tgsFmtDur(r.a.duration, true) : ''}</td>
                <td class="hide-sm">${r.a ? dt(r.a.last) : ''}</td></tr>`).join('')
                : '<tr><td colspan="5" class="tgs-empty">No talkgroup found.</td></tr>';
            const more = document.getElementById('tgDirMore');
            more.style.display = rows.length > tgd.limit ? '' : 'none';
            more.querySelector('button').textContent = `Show all ${rows.length.toLocaleString(N8Kit.locale())}`;
            const L = d.list || {};
            document.getElementById('tgDirSource').innerHTML = L.enabled
                ? `List of the N8schicht: ${(L.count || 0).toLocaleString(N8Kit.locale())} names${L.updated ? ', updated ' + dt(L.updated) : ''} · <a href="https://github.com/dhartmann1979/n8schicht/blob/main/talkgroup_ids.json" target="_blank" rel="noopener" style="color:var(--accent)">talkgroup_ids.json</a>`
                : 'Talkgroup list switched off (admin area → Settings → Talkgroups &amp; statistics)';
        }
        (() => {
            let t = null;
            document.getElementById('tgDirSearch').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { tgd.limit = 150; renderTgDir(); }, 120); });
            document.getElementById('tgDirMore').querySelector('button').addEventListener('click', () => { tgd.limit = 1e9; renderTgDir(); });
            document.getElementById('tgDirFilter').addEventListener('click', ev => {
                const b = ev.target.closest('button'); if (!b) return;
                document.querySelectorAll('#tgDirFilter button').forEach(x => x.classList.toggle('active', x === b));
                tgd.filter = b.dataset.v; tgd.limit = 150; renderTgDir();
            });
        })();

        // ================= OpenBridge tab =================
        // Data: GET /api/openbridge?range=… (trunk info + SQLite traffic in both directions).
        // RX = received from the far end, TX = sent to the far end. Colours from the validated
        // categorical palette (slots 1 and 2, the adjacent pair passes the CVD check).
        const OBP_RX = '#3987e5', OBP_TX = '#d95926';
        const obp = { range: 'today', metric: 'duration', data: null, trunk: '', visible: false, timer: null,
                      tgQ: '', tgF: 'all', tgLimit: 120 };
        const obpDemo = () => new URLSearchParams(location.search).has('demo');

        function obpOpen(name) { if (name) obp.trunk = name; showTab('obp', true); window.scrollTo({ top: 0, behavior: 'smooth' }); }
        document.getElementById('statObpCard').addEventListener('click', () => obpOpen());

        async function loadObpToday() {
            if (!obpList().length) return;
            try {
                if (obpDemo()) state.obpToday = demoObpToday();
                else {
                    const r = await fetch('/api/openbridge?brief=1', { credentials: 'same-origin' });
                    if (!r.ok) return;
                    const d = await r.json();
                    state.obpToday = d.stats ? Object.fromEntries(d.trunks.map(t => [t.connection_name, t.today])) : null;
                }
                updateOpenbridges(state.openbridges);
            } catch (e) { /* not critical */ }
        }
        function obpScheduleRefresh() {
            clearTimeout(obp.timer);
            obp.timer = setTimeout(() => { loadObpToday(); if (obp.visible) loadObp(); }, 2500);
        }
        setInterval(() => { loadObpToday(); if (obp.visible) loadObp(); }, 60000);

        async function loadObp() {
            try {
                if (obpDemo()) obp.data = demoObp(obp.range);
                else {
                    const r = await fetch(`/api/openbridge?range=${obp.range}`, { credentials: 'same-origin' });
                    if (!r.ok) return;
                    obp.data = await r.json();
                }
                if (obp.data.stats) state.obpToday = Object.fromEntries(obp.data.trunks.map(t => [t.connection_name, t.today]));
                renderObp();
            } catch (e) { console.warn('OpenBridge:', e); }
        }

        function obpProto(o) {
            if (!o.enhanced_obp && !(o.tx_version > 1)) return 'Classic OBP · HMAC';
            const v = o.tx_version > 1 ? `DMRE v${o.tx_version}` : 'DMRD';
            return `FreeDMR ${v}${o.enhanced_obp ? ' · enhanced' : ''}`;
        }

        function obpSeg(id, items, cur) {
            return `<div class="tgs-seg" id="${id}" role="tablist">` + items.map(([v, l]) =>
                `<button data-v="${escapeHtml(v)}" class="${v === cur ? 'active' : ''}">${l}</button>`).join('') + `</div>`;
        }

        function renderObp() {
            const d = obp.data; if (!d) return;
            const body = document.getElementById('obpBody');
            const trunks = d.trunks || [];
            document.getElementById('obpHeadCount').textContent = trunks.length > 1 ? trunks.length : '';
            if (!trunks.length) { body.innerHTML = '<div class="card"><div class="tgs-empty">No OpenBridge trunk configured.</div></div>'; return; }
            if (!trunks.some(t => t.connection_name === obp.trunk)) obp.trunk = trunks[0].connection_name;
            const sel = document.getElementById('obpTrunkSel');
            sel.style.display = trunks.length > 1 ? '' : 'none';
            sel.innerHTML = trunks.map(t => `<button data-v="${escapeHtml(t.connection_name)}" class="${t.connection_name === obp.trunk ? 'active' : ''}">`
                + `${t.status === 'connected' ? '🟢' : '🔴'} ${escapeHtml(t.connection_name)}</button>`).join('');
            const t = trunks.find(x => x.connection_name === obp.trunk);
            // live info (status, uptime) comes from the WebSocket state when available
            const live = obpList().find(o => o.connection_name === t.connection_name) || {};
            const o = { ...t, ...live };
            const lk = obpLink(o), up = lk.up;
            const n = v => Number(v || 0).toLocaleString(N8Kit.locale());
            const dt = ts => ts ? new Date(ts * 1000).toLocaleString(N8Kit.locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '–';
            const ago = ts => { if (!ts) return '–'; const s = Date.now() / 1000 - ts; return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : dt(ts); };
            const tgCount = t.talkgroup_count ?? (t.talkgroups || []).length;

            const active = (state.streams || []).filter(s => s.connection_type === 'openbridge' && s.connection_name === o.connection_name
                && (s.status === 'active' || s.status === 'hang_time'));

            let html = `<div class="card obp-hero">
                <div><h3>↔️ ${escapeHtml(o.connection_name)} <span class="obp-state ${escapeHtml(lk.cls)}" title="${escapeHtml(lk.hint)}"><i></i>${escapeHtml(lk.label)}</span></h3>
                    ${o.description ? `<div class="desc">${escapeHtml(o.description)}</div>` : ''}</div>
                <div></div>
                <div class="obp-facts">
                    <div class="obp-fact wide"><div class="k">Far end</div><div class="v">${o.remote_address ? `${escapeHtml(o.remote_address)}<small>:${o.remote_port || '–'}</small>` : fmtAddr()}</div></div>
                    <div class="obp-fact"><div class="k">Local port</div><div class="v">${o.local_port ? 'UDP ' + o.local_port : fmtAddr()}</div></div>
                    <div class="obp-fact"><div class="k">Network ID</div><div class="v">${o.network_id ?? '–'}</div></div>
                    <div class="obp-fact"><div class="k">Up since</div><div class="v" data-obp-up="${up && o.connected_at ? o.connected_at : ''}">${up && o.connected_at ? formatDuration(Date.now() / 1000 - o.connected_at) : '–'}</div></div>
                    <div class="obp-fact"><div class="k">Last traffic</div><div class="v">${ago(o.last_activity)}</div></div>
                    <div class="obp-fact"><div class="k">Talkgroups</div><div class="v">${o.all_talkgroups ? `All <small>no filter · TS${o.default_slot || 2}</small>` : `${n(tgCount)} <small>${obpTsSplit(t.ts1, t.ts2)}</small>`}</div></div>
                    <div class="obp-fact"><div class="k">Protocol</div><div class="v" style="font-size:13px">${escapeHtml(obpProto(o))}
                        ${o.enhanced_obp ? `<br><small>keep-alive <span data-obp-ka="${o.last_keepalive || ''}">${o.last_keepalive ? ago(o.last_keepalive) : '<span style="color:var(--amber)">none yet</span>'}</span></small>` : ''}</div></div>
                </div>
                <div class="obp-live obp-streams">${active.length ? active.map(obpStreamPill).join('') : '<span class="obp-stream-pill idle">— no call on the trunk right now —</span>'}</div>
            </div>`;

            const S = t.summary;
            if (d.stats && S) {
                const T = S.totals, rxD = T.rx.duration, txD = T.tx.duration, all = rxD + txD;
                html += `<div class="card obp-card">
                    <div class="tgs-toolbar">
                        ${obpSeg('obpRange', [['today', 'Today'], ['24h', '24 h'], ['7d', '7 days'], ['30d', '30 days']], obp.range)}
                        ${obpSeg('obpMetric', [['duration', '⏱️ Airtime'], ['calls', '📞 Calls']], obp.metric)}
                    </div>
                    <div class="tgs-kpis">
                        <div class="tgs-kpi"><div class="k">⬇️ Received</div><div class="v">${n(T.rx.calls)}</div><div class="obp-kpi-sub">${tgsFmtDur(rxD, true)} · ${n(T.rx.users)} speakers</div></div>
                        <div class="tgs-kpi"><div class="k">⬆️ Sent</div><div class="v">${n(T.tx.calls)}</div><div class="obp-kpi-sub">${tgsFmtDur(txD, true)} · ${n(T.tx.users)} speakers</div></div>
                        <div class="tgs-kpi"><div class="k">⏱️ Airtime</div><div class="v">${tgsFmtDur(all, true)}</div>
                            <div class="obp-tgbar" title="Received / sent">${all ? `<div style="width:${rxD / all * 100}%;background:${OBP_RX}"></div><div style="flex:1;background:${OBP_TX}"></div>` : ''}</div></div>
                        <div class="tgs-kpi"><div class="k">📡 Active TGs</div><div class="v">${n(S.active_talkgroups)}</div><div class="obp-kpi-sub">${o.all_talkgroups ? 'no talkgroup filter' : `of ${n(tgCount)} on the trunk`}</div></div>
                    </div>
                    <div class="tgs-grid">
                        <div class="tgs-panel"><h3><span>Top talkgroups</span><small>${obp.metric === 'calls' ? 'by calls' : 'by airtime'}</small></h3><div class="tgs-chart" id="obpBars"></div></div>
                        <div class="tgs-panel"><h3><span>Traffic</span><small>${S.bucket === 'hour' ? 'per hour' : 'per day'}</small></h3>
                            <div class="tgs-legend"><span><i style="background:${OBP_RX}"></i>⬇️ Received (above)</span><span><i style="background:${OBP_TX}"></i>⬆️ Sent (below)</span></div>
                            <div class="tgs-chart" id="obpTime"></div></div>
                    </div>
                    <h3 class="obp-sub-h">Latest calls on the trunk</h3>
                    <div class="tgs-table-wrap" style="margin-top:6px">
                        <table class="tgs-table"><thead><tr><th>Time</th><th></th><th>Station</th><th>Talkgroup</th><th class="hide-sm">TS</th><th class="num">Duration</th></tr></thead>
                        <tbody>${S.recent.length ? S.recent.map(r => `<tr>
                            <td>${new Date(r.ts * 1000).toLocaleString(N8Kit.locale(), obp.range === 'today' || obp.range === '24h' ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</td>
                            <td><span class="obp-dir ${r.dir}">${r.dir === 'rx' ? '⬇ RX' : '⬆ TX'}</span></td>
                            <td>${idLink(r.src_id, `<b>${escapeHtml(r.callsign || String(r.src_id || ''))}</b> <span class="hide-sm" style="color:var(--text-dim)">${r.callsign ? escapeHtml(r.src_id || '') : ''}</span>`)}</td>
                            <td class="obp-tgcell"><b>${r.tg}</b> <span>${escapeHtml(r.name || '')}</span></td>
                            <td class="hide-sm">${r.slot ? 'TS' + r.slot : ''}</td>
                            <td class="num">${tgsFmtDur(r.duration, true)}</td></tr>`).join('')
                            : '<tr><td colspan="6" class="tgs-empty">No calls on the trunk in this period yet.</td></tr>'}</tbody></table>
                    </div>
                </div>`;
            } else if (!d.stats) {
                html += `<div class="card obp-card"><div class="tgs-empty">Traffic statistics are only shown after login.</div></div>`;
            }

            html += `<div class="card obp-card">
                <h3 class="obp-sub-h" style="margin-top:0">Talkgroups on the trunk <span style="color:var(--accent)" id="obpTgCount"></span></h3>
                ${o.all_talkgroups ? `<p class="obp-nofilter">🌐 <b>No filter:</b> every talkgroup runs over this trunk on TS${o.default_slot || 2}, except the local ones (1–79, 4000, 5000, 9990–9999).${tgCount ? ' Talkgroups with their own timeslot:' : ''}</p>` : ''}
                <div class="obp-tools" ${o.all_talkgroups && !tgCount ? 'hidden' : ''}>
                    <input type="text" id="obpTgSearch" class="tgdir-search" placeholder="🔎 Number or name, e.g. 262 or Bayern" autocomplete="off" value="${escapeHtml(obp.tgQ)}">
                    ${obpSeg('obpTgFilter', [['all', 'All'], ['active', '📡 Active'], ['1', 'TS1'], ['2', 'TS2']], obp.tgF)}
                </div>
                <div class="obp-tglist" id="obpTgList"></div>
                <div class="tgs-more" id="obpTgMore" style="display:none"><button type="button"></button></div>
                <div class="tgdir-note" style="margin-top:10px;color:var(--text-dim);font-size:12px">Only talkgroups in this list pass the trunk (both directions); everything else is dropped. Set in the admin area → Patterns, links &amp; trunks → <code>openbridge_connections</code>.</div>
            </div>`;
            body.innerHTML = html;

            if (d.stats && S) { renderObpBars(S); renderObpTime(S); }
            renderObpTgs();
            obpBind();
        }

        function obpBind() {
            const seg = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', ev => { const b = ev.target.closest('button'); if (b) fn(b.dataset.v); }); };
            seg('obpRange', v => { obp.range = v; loadObp(); });
            seg('obpMetric', v => { obp.metric = v; renderObp(); });
            seg('obpTgFilter', v => { obp.tgF = v; obp.tgLimit = 120; document.querySelectorAll('#obpTgFilter button').forEach(x => x.classList.toggle('active', x.dataset.v === v)); renderObpTgs(); });
            let tm = null;
            document.getElementById('obpTgSearch').addEventListener('input', ev => { clearTimeout(tm); tm = setTimeout(() => { obp.tgQ = ev.target.value; obp.tgLimit = 120; renderObpTgs(); }, 120); });
            document.querySelector('#obpTgMore button').addEventListener('click', () => { obp.tgLimit = 1e9; renderObpTgs(); });
        }
        document.getElementById('obpTrunkSel').addEventListener('click', ev => { const b = ev.target.closest('button'); if (b) { obp.trunk = b.dataset.v; renderObp(); } });

        function renderObpTgs() {
            const t = (obp.data.trunks || []).find(x => x.connection_name === obp.trunk); if (!t) return;
            const hot = new Set(((t.summary || {}).top || []).map(r => r.tg));
            const q = obp.tgQ.trim().toLowerCase();
            let rows = t.talkgroups || [];
            if (t.all_talkgroups && !rows.length) { document.getElementById('obpTgList').innerHTML = ''; document.getElementById('obpTgMore').style.display = 'none'; document.getElementById('obpTgCount').textContent = ''; return; }
            if (obp.tgF === '1' || obp.tgF === '2') rows = rows.filter(r => String(r[1]) === obp.tgF);
            if (obp.tgF === 'active') rows = rows.filter(r => hot.has(r[0]));
            if (q) rows = rows.filter(r => String(r[0]).startsWith(q) || (r[2] || '').toLowerCase().includes(q));
            document.getElementById('obpTgCount').textContent = rows.length.toLocaleString(N8Kit.locale());
            const el = document.getElementById('obpTgList');
            el.innerHTML = rows.length ? rows.slice(0, obp.tgLimit).map(([tg, ts, name]) =>
                `<div class="obp-tg${hot.has(tg) ? ' hot' : ''}" title="${escapeHtml(tg + (name ? ' – ' + name : ''))}"><b>${tg}</b><span class="n">${escapeHtml(name || '')}</span><span class="ts">TS${ts}</span></div>`).join('')
                : '<div class="tgs-empty" style="grid-column:1/-1">No talkgroup found.</div>';
            const more = document.getElementById('obpTgMore');
            more.style.display = rows.length > obp.tgLimit ? '' : 'none';
            more.querySelector('button').textContent = `Show all ${rows.length.toLocaleString(N8Kit.locale())}`;
        }

        // Horizontal bars, RX and TX side by side in one bar (2px gap)
        function renderObpBars(S) {
            const el = document.getElementById('obpBars');
            const m = obp.metric, k = m === 'calls' ? '' : '_duration';
            const val = r => r['rx' + k] + r['tx' + k];
            const rows = [...S.top].sort((a, b) => val(b) - val(a)).slice(0, 10).filter(r => val(r) > 0);
            if (!rows.length) return tgsEmpty(el);
            const fmt = v => m === 'calls' ? Math.round(v).toLocaleString(N8Kit.locale()) : tgsFmtDur(v, true);
            const W = Math.max(280, el.clientWidth || 420), rowH = 30, barH = 14;
            const labelW = Math.min(150, Math.max(92, W * 0.32)), valW = 64, plotW = W - labelW - valW;
            const max = Math.max(...rows.map(val)) || 1, H = rows.length * rowH;
            let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Top talkgroups on the trunk">`;
            rows.forEach((r, i) => {
                const y = i * rowH + (rowH - barH) / 2, yc = i * rowH + rowH / 2 + 1;
                const wr = (r['rx' + k] / max) * plotW, wt = (r['tx' + k] / max) * plotW;
                const room = Math.floor((labelW - 16 - String(r.tg).length * 8.4) / 7.2);
                const name = r.name && room >= 3 ? escapeHtml(r.name.length > room ? r.name.slice(0, room - 1) + '…' : r.name) : '';
                svg += `<g class="obp-hit" data-i="${i}"><rect x="0" y="${i * rowH}" width="${W}" height="${rowH}" fill="transparent"/>`
                    + `<text x="0" y="${yc}" dominant-baseline="middle" font-size="12.5" font-weight="700" fill="#f5f7fb">${r.tg}`
                    + (name ? `<tspan font-weight="500" fill="rgba(235,240,250,0.62)" dx="6">${name}</tspan>` : '') + `</text>`;
                let x = labelW;
                const seg = (w, c, last) => { if (w <= 0) return ''; w = Math.max(3, w); const rr = last ? Math.min(4, w / 2) : 0;
                    const p = `<path d="M${x},${y} h${w - rr} a${rr},${rr} 0 0 1 ${rr},${rr} v${barH - 2 * rr} a${rr},${rr} 0 0 1 -${rr},${rr} h-${w - rr} z" fill="${c}"/>`; x += w + 2; return p; };
                svg += seg(wr, OBP_RX, wt <= 0) + seg(wt, OBP_TX, true);
                svg += `<text x="${x + 6}" y="${yc}" dominant-baseline="middle" font-size="12" fill="rgba(235,240,250,0.8)">${fmt(val(r))}</text></g>`;
            });
            el.innerHTML = svg + '</svg>';
            el.querySelectorAll('.obp-hit').forEach(g => {
                const r = rows[+g.dataset.i];
                g.addEventListener('mousemove', ev => tgsTip(ev, `<b>TG ${r.tg}${r.name ? ' ' + escapeHtml(r.name) : ''}</b>`
                    + tgsRow(OBP_RX, '⬇ Received', `${r.rx} · ${tgsFmtDur(r.rx_duration, true)}`)
                    + tgsRow(OBP_TX, '⬆ Sent', `${r.tx} · ${tgsFmtDur(r.tx_duration, true)}`)));
                g.addEventListener('mouseleave', tgsHide);
            });
        }

        // Mirrored columns: received above the baseline, sent below
        function renderObpTime(S) {
            const el = document.getElementById('obpTime');
            const m = obp.metric, rx = S.series.rx[m], tx = S.series.tx[m], n = S.buckets.length;
            if (!rx.some(v => v) && !tx.some(v => v)) return tgsEmpty(el);
            const fmt = v => m === 'calls' ? Math.round(v).toLocaleString(N8Kit.locale()) : tgsFmtDur(v, true);
            const yMax = tgsNiceMax(Math.max(...rx, ...tx) || 1, m);
            const W = Math.max(300, el.clientWidth || 600), H = 230, L = 44, R = 6, Tp = 6, B = 22;
            const ph = (H - Tp - B), half = (ph - 2) / 2, base = Tp + half + 1;
            const pw = W - L - R, cw = pw / n, bw = Math.max(3, Math.min(22, cw * 0.66));
            const sc = v => (v / yMax) * half;
            const lab = { range: S.range, buckets: S.buckets, bucket: S.bucket };
            let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Traffic on the trunk">`;
            [[1, ''], [0.5, '']].forEach(([f]) => {
                [base - half * f, base + half * f].forEach(yy => { svg += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="rgba(255,255,255,0.07)"/>`; });
                svg += `<text x="${L - 6}" y="${base - half * f}" text-anchor="end" dominant-baseline="middle" font-size="10.5" fill="rgba(235,240,250,0.55)">${fmt(yMax * f)}</text>`
                     + `<text x="${L - 6}" y="${base + half * f}" text-anchor="end" dominant-baseline="middle" font-size="10.5" fill="rgba(235,240,250,0.55)">${fmt(yMax * f)}</text>`;
            });
            svg += `<line x1="${L}" x2="${W - R}" y1="${base}" y2="${base}" stroke="rgba(255,255,255,0.22)"/>`;
            const every = n <= 8 ? 1 : n <= 24 ? 3 : 5;
            for (let i = 0; i < n; i++) {
                const cx = L + cw * i + cw / 2, xx = cx - bw / 2;
                if (i % every === 0 || (n > 24 && i === n - 1))
                    svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle" font-size="10.5" fill="rgba(235,240,250,0.55)">${tgsBucketLabel(lab, i)}</text>`;
                const hu = rx[i] ? Math.max(1.5, sc(rx[i])) : 0, hd = tx[i] ? Math.max(1.5, sc(tx[i])) : 0;
                if (hu) { const r = Math.min(4, bw / 2, hu); svg += `<path class="obp-col c${i}" d="M${xx},${base - 1} v-${hu - r} a${r},${r} 0 0 1 ${r},-${r} h${bw - 2 * r} a${r},${r} 0 0 1 ${r},${r} v${hu - r} z" fill="${OBP_RX}"/>`; }
                if (hd) { const r = Math.min(4, bw / 2, hd); svg += `<path class="obp-col c${i}" d="M${xx},${base + 1} v${hd - r} a${r},${r} 0 0 0 ${r},${r} h${bw - 2 * r} a${r},${r} 0 0 0 ${r},-${r} v-${hd - r} z" fill="${OBP_TX}"/>`; }
                svg += `<rect class="obp-hitcol" data-i="${i}" x="${L + cw * i}" y="${Tp}" width="${cw}" height="${ph}" fill="transparent"/>`;
            }
            el.innerHTML = svg + '</svg>';
            const cols = el.querySelectorAll('.obp-col');
            el.querySelectorAll('.obp-hitcol').forEach(h => {
                const i = +h.dataset.i;
                h.addEventListener('mousemove', ev => {
                    cols.forEach(c => c.style.opacity = c.classList.contains('c' + i) ? '1' : '0.35');
                    tgsTip(ev, `<b>${tgsBucketLabel(lab, i, true)}</b>` + tgsRow(OBP_RX, '⬇ Received', fmt(rx[i])) + tgsRow(OBP_TX, '⬆ Sent', fmt(tx[i])));
                });
                h.addEventListener('mouseleave', () => { cols.forEach(c => c.style.opacity = ''); tgsHide(); });
            });
        }
        window.addEventListener('resize', () => { if (obp.visible && obp.data) { clearTimeout(obp.rt); obp.rt = setTimeout(renderObp, 150); } });
        setInterval(() => { if (!obp.visible) return; const el = document.querySelector('[data-obp-up]'); if (el && el.dataset.obpUp) el.textContent = formatDuration(Date.now() / 1000 - Number(el.dataset.obpUp));
            const ka = document.querySelector('[data-obp-ka]');
            if (ka && ka.dataset.obpKa) { const s = Math.max(0, Math.round(Date.now() / 1000 - Number(ka.dataset.obpKa))); ka.textContent = s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`; } }, 1000);

        // ================= Talkgroup statistics =================
        // Data: GET /api/stats/talkgroups?range=today|24h|7d|30d (one row per group call in SQLite).
        // Colours: validated categorical palette for the dark surface (dataviz check: all pass);
        // a talkgroup keeps its colour while it stays in the top 5, everything else is "other" grey.
        const TGS_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181'];
        const TGS_OTHER = '#6b7385';
        const tgs = { range: 'today', metric: 'duration', data: null, slots: {}, showAll: false, timer: null, visible: false };

        function tgsFmtDur(s, short) {
            s = Math.round(s || 0);
            if (s < 60) return `${s} s`;
            const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
            if (h) return short ? `${h} h${m ? ' ' + m + ' m' : ''}` : `${h} h ${m} m`;
            return short || !sec ? `${m} m` : `${m} m ${sec} s`;
        }
        function tgsFmt(v) { return tgs.metric === 'calls' ? Math.round(v).toLocaleString(N8Kit.locale()) : tgsFmtDur(v, true); }
        function tgsLabel(t) { return t.tg == null ? t.name : `TG ${t.tg}`; }

        function tgsAssignColors(series) {
            const keep = {}, used = new Set();
            series.forEach(s => { if (s.tg != null && tgs.slots[s.tg] != null && !used.has(tgs.slots[s.tg])) { keep[s.tg] = tgs.slots[s.tg]; used.add(keep[s.tg]); } });
            series.forEach(s => {
                if (s.tg == null || keep[s.tg] != null) return;
                const free = TGS_COLORS.findIndex((_, i) => !used.has(i));
                keep[s.tg] = free; used.add(free);
            });
            tgs.slots = keep;
        }
        function tgsColor(tg) { return tg != null && tgs.slots[tg] != null ? TGS_COLORS[tgs.slots[tg]] : TGS_OTHER; }

        function tgsAllowed() {
            const c = (state.config && state.config.tg_stats) || { enabled: true, public: true };
            return !!c.enabled && (c.public || !!state.me || new URLSearchParams(location.search).has('demo'));
        }
        // ---- Main tabs (Live / Statistics); the tab is kept in the URL (#stats) ----
        function currentTab() {
            if (location.hash === '#stats' && tgsAllowed()) return 'stats';
            if (location.hash === '#config' && cfAllowed()) return 'config';
            if (location.hash === '#talkgroups') return 'tgdir';
            if (location.hash === '#openbridge' && obpList().length) return 'obp';
            if (location.hash === '#aprs' && aprsAllowed()) return 'aprs';
            return 'live';
        }
        function showTab(tab, push) {
            if (tab === 'stats' && !tgsAllowed()) tab = 'live';
            if (tab === 'config' && !cfAllowed()) tab = 'live';
            if (tab === 'obp' && !obpList().length) tab = 'live';
            if (tab === 'aprs' && !aprsAllowed()) tab = 'live';
            const adm = !!document.getElementById('adminModal');     // Adminbereich offen: „Admin“ bleibt hervorgehoben
            document.querySelectorAll('#mainTabs button').forEach(b => {
                b.classList.toggle('active', adm ? b.id === 'mainTabAdmin' : b.dataset.tab === tab);
                b.setAttribute('aria-selected', !adm && b.dataset.tab === tab ? 'true' : 'false');
            });
            document.getElementById('tabLive').style.display = tab === 'live' ? '' : 'none';
            document.body.classList.toggle('lv-on', tab === 'live' && !adm);
            if (tab === 'live' && typeof N8Live !== 'undefined') setTimeout(() => N8Live.layout(), 0);
            document.getElementById('tabStats').style.display = tab === 'stats' ? '' : 'none';
            document.getElementById('tabConfig').style.display = tab === 'config' ? '' : 'none';
            document.getElementById('tabTgDir').style.display = tab === 'tgdir' ? '' : 'none';
            document.getElementById('tabObp').style.display = tab === 'obp' ? '' : 'none';
            document.getElementById('tabAprs').style.display = tab === 'aprs' ? '' : 'none';
            if (tab === 'aprs') { const fr = document.getElementById('aprsFrame'); if (!fr.src) fr.src = '/aprs?embed=1'; }
            tgs.visible = tab === 'stats';
            const obpWas = obp.visible;
            obp.visible = tab === 'obp';
            if (push) history.replaceState(null, '', tab === 'live' ? location.pathname + location.search : '#' + ({ tgdir: 'talkgroups', obp: 'openbridge' }[tab] || tab));
            if (obp.visible && !obpWas) { if (obp.data) renderObp(); loadObp(); }
            if (tab === 'config') loadConnect();
            if (tab === 'tgdir') loadTgDir();
            if (tgs.visible) { if (tgs.data) renderTgStats(); loadTgStats(); }   // widths are known only when shown
            else tgsHide();
        }
        document.getElementById('mainTabs').addEventListener('click', ev => {
            const b = ev.target.closest('button[data-tab]');
            if (b) { const am = document.getElementById('adminModal'); if (am) am._close(); showTab(b.dataset.tab, true); }
        });
        window.addEventListener('hashchange', () => showTab(currentTab(), false));

        function tgsUpdateVisibility() {
            const show = tgsAllowed();
            document.getElementById('mainTabStats').style.display = show ? '' : 'none';
            document.getElementById('mainTabConfig').style.display = cfAllowed() ? '' : 'none';
            document.getElementById('mainTabAprs').style.display = aprsAllowed() ? '' : 'none';
            updateAprsStatus();
            showTab(currentTab(), false);
            if (show && !tgs.data && !tgs.visible) loadTgStats();   // fills the count on the tab
        }
        function scheduleTgRefresh(delay) {
            if (!tgs.visible) return;
            clearTimeout(tgs.timer);
            tgs.timer = setTimeout(loadTgStats, delay == null ? 4000 : delay);
        }

        async function loadTgStats() {
            if (!tgsAllowed()) return;
            try {
                if (new URLSearchParams(location.search).has('demo')) {
                    tgs.data = demoTgStats(tgs.range);
                } else {
                    const r = await fetch(`/api/stats/talkgroups?range=${tgs.range}`, { credentials: 'same-origin' });
                    if (!r.ok) { if (r.status === 401 || r.status === 404) { document.getElementById('mainTabStats').style.display = 'none'; showTab('live', true); } return; }
                    tgs.data = await r.json();
                }
                renderTgStats();
            } catch (e) { console.warn('Talkgroup statistics:', e); }
        }

        function renderTgStats() {
            const d = tgs.data;
            if (!d) return;
            tgsAssignColors(d.series || []);
            const T = d.totals || {};
            document.getElementById('tgsKTgs').textContent = (T.talkgroups || 0).toLocaleString(N8Kit.locale());
            document.getElementById('tgsKCalls').textContent = (T.calls || 0).toLocaleString(N8Kit.locale());
            document.getElementById('tgsKDur').textContent = tgsFmtDur(T.duration || 0, true);
            document.getElementById('tgsKUsers').textContent = (T.users || 0).toLocaleString(N8Kit.locale());
            document.getElementById('tgStatsCount').textContent = T.talkgroups ? `${T.talkgroups}` : '';
            renderTgBars(d);
            renderTgTime(d);
            renderTgTable(d);
            renderTaTable(d);
            renderTgOrigin(d);
        }

        // Talker Alias ranking: the names the radios send, counted separately from IDs/callsigns
        function renderTaTable(d) {
            const tb = document.getElementById('taTable'), more = document.getElementById('taMore');
            if (!tb || !d) return;
            const rows = d.talker_aliases || [];
            document.getElementById('taNote').textContent = rows.length ? `${rows.length} names sent by the radios` : 'names sent by the radios';
            if (!rows.length) { tb.innerHTML = '<tr><td colspan="6" class="tgs-empty">No Talker Alias received in this period.</td></tr>'; more.style.display = 'none'; return; }
            const list = tgs.taAll ? rows : rows.slice(0, 10);
            tb.innerHTML = list.map(r => {
                const ids = (r.ids || []).map((id, i) => idLink(id, `${escapeHtml(String(id))}${r.callsigns && r.callsigns[i] ? `&nbsp;<span style="color:var(--text-dim)">${escapeHtml(r.callsigns[i])}</span>` : ''}`)).join(', ');
                const last = r.last ? new Date(r.last * 1000).toLocaleString(N8Kit.locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '–';
                return `<tr><td><b>${escapeHtml(r.alias)}</b> <span class="ta-tag">TA</span></td><td class="num">${r.calls.toLocaleString(N8Kit.locale())}</td>`
                    + `<td class="num">${tgsFmtDur(r.duration, true)}</td><td class="hide-sm">${ids || '–'}</td>`
                    + `<td class="hide-sm">${(r.talkgroups || []).map(t => `TG${t}`).join(', ')}</td><td class="hide-sm">${last}</td></tr>`;
            }).join('');
            more.style.display = rows.length > 10 ? '' : 'none';
            more.querySelector('button').textContent = tgs.taAll ? 'Show top 10' : `Show all ${rows.length} names`;
        }

        // Origin of the calls: local repeaters/hotspots, OpenBridge trunks, outbound links
        const ORIGIN_DEF = [['repeater', '📡 Local (repeaters & hotspots)', '#3987e5'], ['openbridge', '↔️ OpenBridge', '#d55181'], ['outbound', '🔗 Outbound links', '#c98500']];
        function renderTgOrigin(d) {
            const O = d.origins || {}, m = tgs.metric;
            const tot = ORIGIN_DEF.reduce((a, [k]) => a + ((O[k] || {})[m] || 0), 0);
            document.getElementById('tgsOriginNote').textContent = m === 'calls' ? 'by calls' : 'by airtime';
            document.getElementById('tgsOriginBar').innerHTML = tot ? ORIGIN_DEF.filter(([k]) => (O[k] || {})[m])
                .map(([k, l, c]) => `<div title="${l}" style="width:${O[k][m] / tot * 100}%;background:${c}"></div>`).join('') : '';
            document.getElementById('tgsOriginLegend').innerHTML = ORIGIN_DEF.filter(([k]) => k !== 'outbound' || (O[k] || {}).calls)
                .map(([k, l, c]) => { const v = (O[k] || {})[m] || 0;
                    return `<span><i style="background:${c}"></i>${l} <b>${tot ? Math.round(v / tot * 100) : 0} %</b> · ${tgsFmt(v)}</span>`; }).join('');
        }

        function tgsEmpty(el) {
            el.innerHTML = '<div class="tgs-empty">No group calls in this period yet.</div>';
        }

        // Horizontal bars: top 10 talkgroups by the chosen measure
        function renderTgBars(d) {
            const el = document.getElementById('tgsBars');
            const m = tgs.metric;
            const rows = [...(d.talkgroups || [])].sort((a, b) => b[m] - a[m] || b.duration - a.duration).slice(0, 10);
            document.getElementById('tgsTopNote').textContent = m === 'calls' ? 'by calls' : 'by airtime';
            if (!rows.length) return tgsEmpty(el);
            const W = Math.max(280, el.clientWidth || 420), rowH = 30, barH = 14;
            const labelW = Math.min(150, Math.max(92, W * 0.32)), valW = 64;
            const max = Math.max(...rows.map(r => r[m])) || 1;
            const plotW = W - labelW - valW;
            const H = rows.length * rowH;
            let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Top talkgroups">`;
            rows.forEach((r, i) => {
                const y = i * rowH + (rowH - barH) / 2;
                const w = Math.max(3, (r[m] / max) * plotW);
                const rr = Math.min(4, w / 2);
                const x0 = labelW;
                // fit the name into the label column (≈7 px per character at 12.5 px)
                const room = Math.floor((labelW - 16 - String(r.tg).length * 8.4) / 7.2);
                const name = r.name && room >= 3 ? escapeHtml(r.name.length > room ? r.name.slice(0, room - 1) + '…' : r.name) : '';
                svg += `<g class="tgs-hit" data-i="${i}">`
                    + `<rect x="0" y="${i * rowH}" width="${W}" height="${rowH}" fill="transparent"/>`
                    + `<text x="0" y="${i * rowH + rowH / 2 + 1}" dominant-baseline="middle" font-size="12.5" font-weight="700" fill="#f5f7fb">${r.tg}`
                    + (name ? `<tspan font-weight="500" fill="rgba(235,240,250,0.62)" dx="6">${name}</tspan>` : '') + `</text>`
                    + `<path d="M${x0},${y} h${w - rr} a${rr},${rr} 0 0 1 ${rr},${rr} v${barH - 2 * rr} a${rr},${rr} 0 0 1 -${rr},${rr} h-${w - rr} z" fill="${tgsColor(r.tg)}"/>`
                    + `<text x="${x0 + w + 8}" y="${i * rowH + rowH / 2 + 1}" dominant-baseline="middle" font-size="12" fill="rgba(235,240,250,0.8)">${tgsFmt(r[m])}</text>`
                    + `</g>`;
            });
            svg += '</svg>';
            el.innerHTML = svg;
            el.querySelectorAll('.tgs-hit').forEach(g => {
                const r = rows[+g.dataset.i];
                g.addEventListener('mousemove', ev => tgsTip(ev, `<b>TG ${r.tg}${r.name ? ' · ' + escapeHtml(r.name) : ''}</b>`
                    + tgsRow(null, 'Airtime', tgsFmtDur(r.duration)) + tgsRow(null, 'Calls', r.calls.toLocaleString(N8Kit.locale()))
                    + tgsRow(null, 'Speakers', r.users) + tgsRow(null, 'Share', Math.round(r.share * 100) + ' %')));
                g.addEventListener('mouseleave', tgsHide);
            });
        }

        function tgsBucketLabel(d, i, long) {
            const t = new Date(d.buckets[i] * 1000);
            if (d.bucket === 'hour') {
                const h = String(t.getHours()).padStart(2, '0');
                return long ? `${t.toLocaleDateString(N8Kit.locale(), { weekday: 'short', day: '2-digit', month: '2-digit' })} ${h}:00–${String((t.getHours() + 1) % 24).padStart(2, '0')}:00` : h;
            }
            return long ? t.toLocaleDateString(N8Kit.locale(), { weekday: 'long', day: '2-digit', month: '2-digit' })
                        : t.toLocaleDateString(N8Kit.locale(), { day: '2-digit', month: '2-digit' }).replace(/\.$/, '');
        }

        function tgsNiceMax(v, metric) {
            if ((metric || tgs.metric) === 'duration') {   // seconds: steps of whole minutes / hours
                const steps = [60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 18000, 36000, 72000];
                for (const s of steps) if (s * 4 >= v) return s * 4;
                return Math.ceil(v / 4 / 3600) * 3600 * 4;
            }
            const p = Math.pow(10, Math.floor(Math.log10(Math.max(1, v / 4))));
            for (const k of [1, 2, 2.5, 5, 10]) if (k * p * 4 >= v) return Math.max(4, k * p * 4);
            return v;
        }

        // Stacked columns over time: top 5 talkgroups + "other"
        function renderTgTime(d) {
            const el = document.getElementById('tgsTime');
            const legend = document.getElementById('tgsLegend');
            const m = tgs.metric, series = d.series || [], n = (d.buckets || []).length;
            document.getElementById('tgsTimeNote').textContent = d.bucket === 'hour' ? 'per hour' : 'per day';
            if (!series.length) { legend.innerHTML = ''; return tgsEmpty(el); }
            legend.innerHTML = series.map(s => `<span><i style="background:${tgsColor(s.tg)}"></i>${escapeHtml(s.tg == null ? s.name : 'TG ' + s.tg + (s.name ? ' ' + s.name : ''))}</span>`).join('');
            const totals = Array.from({ length: n }, (_, i) => series.reduce((a, s) => a + (s[m][i] || 0), 0));
            const yMax = tgsNiceMax(Math.max(...totals) || 1);
            const W = Math.max(300, el.clientWidth || 600), H = 210, L = 44, R = 6, Tp = 6, B = 22;
            const pw = W - L - R, ph = H - Tp - B, cw = pw / n, bw = Math.max(3, Math.min(26, cw * 0.68));
            const y = v => Tp + ph - (v / yMax) * ph;
            let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Activity over time">`;
            for (let k = 0; k <= 4; k++) {
                const v = yMax * k / 4, yy = y(v);
                svg += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="rgba(255,255,255,${k ? 0.07 : 0.18})" stroke-width="1"/>`
                     + `<text x="${L - 6}" y="${yy}" text-anchor="end" dominant-baseline="middle" font-size="10.5" fill="rgba(235,240,250,0.55)">${k ? tgsFmt(v) : '0'}</text>`;
            }
            const every = n <= 8 ? 1 : n <= 24 ? 3 : 5;
            for (let i = 0; i < n; i++) {
                const cx = L + cw * i + cw / 2;
                if (i % every === 0 || (n > 24 && i === n - 1))
                    svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle" font-size="10.5" fill="rgba(235,240,250,0.55)">${tgsBucketLabel(d, i)}</text>`;
                let acc = 0;
                const segs = series.map(s => ({ s, v: s[m][i] || 0 })).filter(x => x.v > 0);
                segs.forEach((x, j) => {
                    const y1 = y(acc), y2 = y(acc + x.v);
                    acc += x.v;
                    const top = j === segs.length - 1;
                    let h = y1 - y2 - (top ? 0 : 2);   // 2px surface gap between stacked segments
                    if (h < 1) h = 1;
                    const xx = cx - bw / 2, yy = y1 - h;
                    const r = top ? Math.min(4, bw / 2, h) : 0;
                    svg += `<path class="tgs-col c${i}" d="M${xx},${y1} v-${h - r} a${r},${r} 0 0 1 ${r},-${r} h${bw - 2 * r} a${r},${r} 0 0 1 ${r},${r} v${h - r} z" fill="${tgsColor(x.s.tg)}"/>`;
                });
                svg += `<rect class="tgs-hitcol" data-i="${i}" x="${L + cw * i}" y="${Tp}" width="${cw}" height="${ph}" fill="transparent"/>`;
            }
            svg += '</svg>';
            el.innerHTML = svg;
            const cols = el.querySelectorAll('.tgs-col');
            el.querySelectorAll('.tgs-hitcol').forEach(h => {
                const i = +h.dataset.i;
                h.addEventListener('mousemove', ev => {
                    cols.forEach(c => c.style.opacity = c.classList.contains('c' + i) ? '1' : '0.35');
                    let html = `<b>${tgsBucketLabel(d, i, true)}</b>`;
                    series.forEach(s => { if (s[m][i]) html += tgsRow(tgsColor(s.tg), tgsLabel(s), tgsFmt(s[m][i])); });
                    html += totals[i] ? tgsRow(null, 'Total', tgsFmt(totals[i])) : '<div class="row"><span>no calls</span></div>';
                    tgsTip(ev, html);
                });
                h.addEventListener('mouseleave', () => { cols.forEach(c => c.style.opacity = ''); tgsHide(); });
            });
        }

        function renderTgTable(d) {
            const rows = d.talkgroups || [];
            const tb = document.getElementById('tgsTable');
            const more = document.getElementById('tgsMore');
            if (!rows.length) { tb.innerHTML = '<tr><td colspan="7" class="tgs-empty">No group calls in this period yet.</td></tr>'; more.style.display = 'none'; return; }
            const list = tgs.showAll ? rows : rows.slice(0, 10);
            const maxShare = Math.max(...rows.map(r => r.share)) || 1;
            tb.innerHTML = list.map(r => {
                const tt = r.top_talker;
                const talker = tt ? `${tt.alias ? `${escapeHtml(tt.alias)} <span class="ta-tag">TA</span>` : escapeHtml(tt.callsign || String(tt.id))} <span style="color:var(--text-dim)">· ${tgsFmtDur(tt.duration, true)}</span>` : '–';
                const last = r.last ? new Date(r.last * 1000).toLocaleString(N8Kit.locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '–';
                const ob = r.obp_share >= 0.05 ? `<span class="obp-badge" title="Share of the airtime that came in over OpenBridge">↔ ${Math.round(r.obp_share * 100)} %</span>` : '';
                return `<tr><td><span class="tgs-tg"><i style="background:${tgsColor(r.tg)}"></i>${r.tg}</span>${r.name ? ` <span style="color:var(--text-dim)">${escapeHtml(r.name)}</span>` : ''}${ob}</td>`
                    + `<td class="num">${r.calls.toLocaleString(N8Kit.locale())}</td><td class="num">${tgsFmtDur(r.duration, true)}</td>`
                    + `<td class="hide-sm"><span class="tgs-share"><span class="bar"><div style="width:${(r.share / maxShare) * 100}%"></div></span>${Math.round(r.share * 100)} %</span></td>`
                    + `<td class="num hide-sm">${r.users}</td><td class="hide-sm">${talker}</td><td class="hide-sm">${last}</td></tr>`;
            }).join('');
            more.style.display = rows.length > 10 ? '' : 'none';
            more.querySelector('button').textContent = tgs.showAll ? 'Show top 10' : `Show all ${rows.length} talkgroups`;
        }

        function tgsRow(color, label, value) {
            return `<div class="row"><span>${color ? `<i style="background:${color}"></i>` : ''}${escapeHtml(String(label))}</span><span>${value}</span></div>`;
        }
        function tgsTip(ev, html) {
            const tip = document.getElementById('tgsTip');
            tip.innerHTML = html; tip.style.display = 'block';
            const w = tip.offsetWidth, h = tip.offsetHeight;
            let x = ev.clientX + 14, yy = ev.clientY + 14;
            if (x + w > innerWidth - 8) x = ev.clientX - w - 14;
            if (yy + h > innerHeight - 8) yy = ev.clientY - h - 14;
            tip.style.left = Math.max(8, x) + 'px'; tip.style.top = Math.max(8, yy) + 'px';
        }
        function tgsHide() { document.getElementById('tgsTip').style.display = 'none'; }

        function tgsBindSeg(id, key) {
            document.getElementById(id).addEventListener('click', ev => {
                const b = ev.target.closest('button'); if (!b) return;
                document.querySelectorAll(`#${id} button`).forEach(x => x.classList.toggle('active', x === b));
                tgs[key] = b.dataset.v;
                if (key === 'range') loadTgStats(); else renderTgStats();
            });
        }
        tgsBindSeg('tgsRange', 'range');
        tgsBindSeg('tgsMetric', 'metric');
        let tgsResizeT = null;
        window.addEventListener('resize', () => { clearTimeout(tgsResizeT); tgsResizeT = setTimeout(() => { if (tgs.data) renderTgStats(); }, 150); });
        setInterval(() => scheduleTgRefresh(0), 60000);

        // ---- OpenBridge demo data ----
        function demoObpTgs() {
            const keys = Object.keys(state.tgNames || {}).map(Number).filter(t => t >= 90 && t !== 4000 && t !== 5000 && !(t >= 9990 && t <= 9999));
            const list = keys.length ? keys : [91, 92, 93, 98, 110, 113, 123, 129, 133, 202, 204, 206, 208, 214, 222, 226, 228, 230, 232, 234, 235, 238, 240, 242, 244, 250, 255, 260, 262, 263, 264, 265, 2624, 26200, 26201, 26202, 26203, 26204, 26205, 26206, 26207, 26208, 26209, 26250, 26251, 26252, 26253, 26254];
            return Object.fromEntries(list.map(t => [String(t), 2]));
        }
        function demoObpToday() { return { 'OBP-Funkerportal': { rx: 142, tx: 87, rx_duration: 3260, tx_duration: 1920 } }; }
        function demoObp(range) {
            const base = demoTgStats(range), n = base.buckets.length, hourly = base.bucket === 'hour';
            let seed = range.length * 31 + 7;
            const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            const tot = base.series.reduce((a, s) => a.map((v, i) => v + s.calls[i]), new Array(n).fill(0));
            const rxC = tot.map(v => Math.round(v * 0.42 * (0.7 + 0.5 * rnd()))), txC = tot.map(v => Math.round(v * 0.26 * (0.6 + 0.6 * rnd())));
            const rxD = rxC.map(c => Math.round(c * (16 + 10 * rnd()))), txD = txC.map(c => Math.round(c * (14 + 10 * rnd())));
            const sum = a => a.reduce((x, y) => x + y, 0);
            const top = [[262, .34, .3], [2624, .2, .26], [91, .14, .1], [265, .1, .12], [263, .06, .05], [92, .05, .04], [26250, .04, .06], [98, .03, .02]]
                .map(([tg, fr, ft]) => ({ tg, name: tgName(tg), rx: Math.round(sum(rxC) * fr), tx: Math.round(sum(txC) * ft),
                    rx_duration: Math.round(sum(rxD) * fr), tx_duration: Math.round(sum(txD) * ft), last: Date.now() / 1000 - 60 }));
            const calls = ['DL1ABC', 'DO5ALF', 'DB0NAC', 'DK2XYZ', 'DG9NAU', 'DO1KLM', 'DL7BER', 'DM3HH', 'DO7TOM', 'DL4FUN'];
            const recent = Array.from({ length: 12 }, (_, i) => { const tg = top[i % top.length].tg;
                return { ts: Date.now() / 1000 - 40 - i * 197, dir: i % 3 === 1 ? 'tx' : 'rx', tg, name: tgName(tg), slot: 2,
                         src_id: 2621000 + i * 37, callsign: calls[i % calls.length], duration: 6 + Math.round(rnd() * 40) }; });
            const live = obpList()[0] || {};
            const tgsMap = live.talkgroups || demoObpTgs();
            const tgArr = Object.keys(tgsMap).map(Number).sort((a, b) => a - b).map(t => [t, Number(tgsMap[t]), tgName(t)]);
            return { stats: true, range, trunks: [{ connection_name: 'OBP-Funkerportal', network_id: 2624,
                ...(new URLSearchParams(location.search).has('admin') ? { remote_address: 'freedmr.funkerportal.de', remote_port: 62046, local_port: 51084 } : {}),
                description: live.description, preserve_source_peer: false, status: 'connected', connected_at: live.connected_at, last_activity: live.last_activity,
                talkgroup_count: tgArr.length, ts1: tgArr.filter(r => r[1] === 1).length, ts2: tgArr.filter(r => r[1] === 2).length,
                today: demoObpToday()['OBP-Funkerportal'], talkgroups: tgArr,
                summary: { range, bucket: base.bucket, buckets: base.buckets, data_calls: 3, active_talkgroups: hourly ? 23 : 64,
                    totals: { rx: { calls: sum(rxC), duration: sum(rxD), users: hourly ? 31 : 118 }, tx: { calls: sum(txC), duration: sum(txD), users: hourly ? 14 : 52 } },
                    series: { rx: { calls: rxC, duration: rxD }, tx: { calls: txC, duration: txD } }, top, recent } }] };
        }

        // Demo data for ?demo (screenshots without a server)
        function demoTgStats(range) {
            const now = new Date();
            const hourly = range === 'today' || range === '24h';
            const n = hourly ? 24 : (range === '7d' ? 7 : 30);
            const buckets = [];
            for (let i = 0; i < n; i++) {
                const t = new Date(now);
                if (range === 'today') t.setHours(i, 0, 0, 0);
                else if (range === '24h') { t.setMinutes(0, 0, 0); t.setHours(t.getHours() - (n - 1 - i)); }
                else { t.setHours(0, 0, 0, 0); t.setDate(t.getDate() - (n - 1 - i)); }
                buckets.push(t.getTime() / 1000);
            }
            const tgDefs = [[262, 1.0], [265, 0.8], [2624, 0.45], [26501, 0.32], [91, 0.25], [920, 0.12], [263, 0.08], [9, 0.05]].map(([tg, w]) => [tg, tgName(tg) || (tg === 26501 ? 'N8schicht Gäste' : ''), w]);
            let seed = range.length * 97 + 11;
            const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            const curH = now.getHours();
            const shape = i => {
                if (!hourly) return 0.7 + 0.6 * rnd();
                const h = range === 'today' ? i : new Date(buckets[i] * 1000).getHours();
                if (range === 'today' && i > curH) return 0;
                return [0.5, 0.35, 0.2, 0.1, 0.08, 0.15, 0.35, 0.6, 0.7, 0.65, 0.6, 0.55, 0.6, 0.55, 0.5, 0.6, 0.75, 0.9, 1.0, 1.0, 0.95, 0.85, 0.75, 0.6][h];
            };
            const scale = hourly ? 30 : 260;
            const tgsRows = tgDefs.map(([tg, name, w]) => {
                const calls = buckets.map((_, i) => Math.round(shape(i) * w * scale * (0.6 + 0.8 * rnd())));
                const duration = calls.map(c => Math.round(c * (14 + 18 * rnd())));
                return { tg, name, calls, duration };
            });
            const sum = a => a.reduce((x, y) => x + y, 0);
            const talkers = ['DO5ALF', 'DL1ABC', 'DB0NAC', 'DK2XYZ', 'DG9NAU', 'DO1KLM', 'DL7BER', 'DM3HH'];
            const table = tgsRows.map((r, k) => ({ tg: r.tg, name: r.name, calls: sum(r.calls), duration: sum(r.duration),
                users: Math.max(2, Math.round(sum(r.calls) / (hourly ? 6 : 40))), last: now.getTime() / 1000 - k * 170 - 20, share: 0,
                top_talker: { id: 2620000 + k, callsign: talkers[k], duration: Math.round(sum(r.duration) * 0.18) } }))
                .filter(t => t.calls > 0).sort((a, b) => b.duration - a.duration);
            const total = sum(table.map(t => t.duration));
            table.forEach(t => t.share = t.duration / total);
            const order = table.map(t => t.tg);
            const byTg = Object.fromEntries(tgsRows.map(r => [r.tg, r]));
            const series = order.slice(0, 5).map(tg => ({ tg, name: byTg[tg].name, calls: byTg[tg].calls, duration: byTg[tg].duration }));
            const rest = order.slice(5).map(tg => byTg[tg]);
            series.push({ tg: null, name: `${rest.length} other`, calls: buckets.map((_, i) => sum(rest.map(r => r.calls[i]))), duration: buckets.map((_, i) => sum(rest.map(r => r.duration[i]))) });
            const obpShare = { 262: 0.38, 2624: 0.52, 91: 0.61, 265: 0.22, 263: 0.18 };
            table.forEach(t => t.obp_share = obpShare[t.tg] || 0);
            const origins = { repeater: { calls: Math.round(sum(table.map(t => t.calls)) * 0.58), duration: Math.round(total * 0.6) },
                              openbridge: { calls: Math.round(sum(table.map(t => t.calls)) * 0.42), duration: Math.round(total * 0.4) },
                              outbound: { calls: 0, duration: 0 } };
            const aliasNames = ['XL0DIG Nachtschicht', 'DL1ABC Hans', 'W0DEF Dave Topeka', 'DB0NAC Relais', 'DO5ALF Alfred'];
            table.forEach((t, k) => { if (k % 2 === 0 && t.top_talker) t.top_talker.alias = aliasNames[k % aliasNames.length]; });
            const talker_aliases = aliasNames.map((a, k) => ({ alias: a, calls: Math.round((hourly ? 40 : 260) / (k + 1)),
                duration: Math.round((hourly ? 900 : 6200) / (k + 1.3)), last: now.getTime() / 1000 - k * 410 - 30,
                ids: [2620000 + k], callsigns: [a.split(' ')[0]], talkgroups: [262, 91, 2624].slice(0, 1 + (k % 3)) }));
            return { range, bucket: hourly ? 'hour' : 'day', buckets, series, talkgroups: table, origins, talker_aliases,
                     totals: { calls: sum(table.map(t => t.calls)), duration: total, talkgroups: table.length, users: hourly ? 47 : 186 } };
        }

        // ================= Configuration tab (how to connect) =================
        const cf = { data: null, sw: 'pistar' };
        async function updateAprsStatus() {
            const el = document.getElementById('aprsStatus');
            const c = (state.config && state.config.aprs) || {};
            if (!el) return;
            if (!c.enabled) { el.hidden = true; return; }
            try {
                const r = await fetch('/api/aprs/status', { credentials: 'same-origin' });
                if (!r.ok) { el.hidden = true; return; }
                const st = await r.json();
                const up = st.uplink || {};
                const ok = up.state === 'connected' && up.verified, off = up.state === 'off';
                el.hidden = false;
                el.className = 'connection-status ss-aprs ' + (ok || off ? 'connected' : 'warning');
                const n = (st.counts && st.counts.active_1h) || 0;
                el.innerHTML = `<span class="hdr-lbl">APRS ${off ? 'local' : ok ? 'online' : 'connecting'} · ${n} stations</span><span class="hdr-sl">APRS</span>`;
                el.title = off ? 'APRS: map and DAPRS run locally (no uplink)' : ok ? 'APRS: connected to the APRS network' : 'APRS: uplink not connected';
            } catch (e) { el.hidden = true; }
        }
        setInterval(updateAprsStatus, 60000);
        function aprsAllowed() {
            const c = (state.config && state.config.aprs) || {};
            return !!c.tab;
        }
        function cfAllowed() {
            const c = (state.config && state.config.connect) || { enabled: true };
            return !!c.enabled;
        }
        async function loadConnect() {
            try {
                if (new URLSearchParams(location.search).has('demo')) cf.data = demoConnect();
                else {
                    const r = await fetch('/api/connect', { credentials: 'same-origin' });
                    if (!r.ok) return;
                    cf.data = await r.json();
                }
                renderConnect();
            } catch (e) { console.warn('Configuration tab:', e); }
        }
        function cfCopyBtn(text) {
            return `<button type="button" class="cf-copy" data-copy="${escapeHtml(String(text))}" title="Copy">⧉ Copy</button>`;
        }
        async function cfCopy(btn) { await copyText(btn.dataset.copy, btn); }
        function cfChips(list, names, cls) {
            if (list == null) return `<span class="cf-chip any">all talkgroups</span>`;
            if (!list.length) return `<span class="cf-chip any">none</span>`;
            return list.map(t => `<span class="cf-chip ${cls || ''}">${t}${names[t] ? `<small>${escapeHtml(names[t])}</small>` : ''}</span>`).join('');
        }
        function cfOptions(d) {
            const l = x => x == null ? '*' : x.join(',');
            return `TS1=${l(d.slot1)};TS2=${l(d.slot2)}`;
        }
        function cfLinkify(text) {
            return escapeHtml(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
        }
        function renderConnect() {
            const d = cf.data, el = document.getElementById('cfBody');
            if (!d || !el) return;
            const names = Object.assign({}, state.tgNames || {}, d.tg_names || {});
            const logo = d.logo || '/static/n8logos/hblink4.svg';
            const pw = d.password;
            const pwShown = pw != null && pw !== '';
            const pwOrAsk = pwShown ? pw : '(ask the sysop)';
            const pwForSnippet = d.freeradioid ? 'YOUR_FREERADIOID_PASSWORD' : (pwShown ? pw : 'PASSWORD');

            const login = d.freeradioid ? `
                <div class="cf-login">
                    <div class="cf-opt frid">
                        <h4>🛡️ FreeRadioID login <span style="font-size:12px;color:#8af5ab">· recommended</span></h4>
                        <p>Use your DMR ID and your <b>personal password from FreeRadioID.net</b>. You get full access to all talkgroups of this server.</p>
                        <div class="pw">🔑 your FreeRadioID password</div>
                        <p style="margin:8px 0 0">No password yet? Register your ID at <a href="https://freeradioid.net" target="_blank" rel="noopener">freeradioid.net</a>.</p>
                    </div>
                    <div class="cf-opt guest">
                        <h4>👤 Guest access</h4>
                        <p>Without a FreeRadioID password you connect as a guest: you hear everything, but you can only <b>transmit on the guest talkgroups</b>.</p>
                        <div class="pw">🔑 ${pwShown ? `<code>${escapeHtml(pw)}</code>${cfCopyBtn(pw)}` : '<span style="color:var(--text-dim)">ask the sysop</span>'}</div>
                    </div>
                </div>` : `
                <div class="cf-login">
                    <div class="cf-opt plain">
                        <h4>🔑 Password</h4>
                        <div class="pw">${pwShown ? `<code>${escapeHtml(pw)}</code>${cfCopyBtn(pw)}` : '<span style="color:var(--text-dim)">ask the sysop</span>'}</div>
                    </div>
                </div>`;

            const tgCard = `<div class="cf-tsgrid">
                <div class="cf-ts"><div class="h">Time slot 1 · TS1</div><div class="cf-chips">${cfChips(d.slot1, names)}</div></div>
                <div class="cf-ts"><div class="h">Time slot 2 · TS2</div><div class="cf-chips">${cfChips(d.slot2, names)}</div></div>
                ${d.freeradioid ? `<div class="cf-ts"><div class="h">👤 Guests may transmit on</div><div class="cf-chips">${cfChips(d.guest, names, 'guest')}</div></div>` : ''}
                </div>
                <p class="cf-hint">${d.trust
                    ? `Your device may choose its own talkgroups with the <b>Options</b> field, e.g. <code>${escapeHtml(cfOptions(d))}</code>.`
                    : 'The talkgroups are set by the server; an Options line in your hotspot is not needed.'}
                    ${d.unit_calls ? ' Private calls are enabled.' : ''}</p>`;

            const fields = `
                <div class="cf-row"><span class="l">DMR Master / Server</span><span class="v"><code>${escapeHtml(d.host)}</code>${cfCopyBtn(d.host)}</span></div>
                <div class="cf-row"><span class="l">Port (UDP)</span><span class="v"><code>${d.port}</code>${cfCopyBtn(d.port)}</span></div>
                <div class="cf-row"><span class="l">Password</span><span class="v">${d.freeradioid ? 'your FreeRadioID password' : (pwShown ? `<code>${escapeHtml(pw)}</code>` : 'ask the sysop')}</span></div>
                <div class="cf-row"><span class="l">Radio ID</span><span class="v">your DMR ID <span style="font-weight:500;color:var(--text-dim)">(hotspots + 2 digits, e.g. 262123401)</span></span></div>
                ${d.trust ? `<div class="cf-row"><span class="l">Options (optional)</span><span class="v"><code>${escapeHtml(cfOptions(d))}</code>${cfCopyBtn(cfOptions(d))}</span></div>` : ''}`;

            const hostsLine = `N8schicht\t${d.host}\t${pwForSnippet}\t${d.port}`;
            const mmdvm = `[DMR Network]\nEnable=1\nType=Direct\nRemoteAddress=${d.host}\nRemotePort=${d.port}\nLocalPort=62032\nPassword=${pwForSnippet}\nJitter=360\nSlot1=1\nSlot2=1\n${d.trust ? `Options=${cfOptions(d)}\n` : ''}`;
            const setup = {
                pistar: `<p class="cf-hint" style="margin-top:6px">Pi-Star / WPSD: add this line to <code>/root/DMR_Hosts.txt</code> (tab separated: name, address, password, port), then choose <b>N8schicht</b> as <b>DMR Master</b> in the DMR configuration.</p>
                         <div class="cf-code"><pre>${escapeHtml(hostsLine)}</pre>${cfCopyBtn(hostsLine)}</div>`,
                mmdvm: `<p class="cf-hint" style="margin-top:6px">MMDVMHost without DMRGateway: section <code>[DMR Network]</code> in <code>MMDVM.ini</code>.</p>
                        <div class="cf-code"><pre>${escapeHtml(mmdvm)}</pre>${cfCopyBtn(mmdvm)}</div>`,
            };

            el.innerHTML = `
                <div class="cf-hero">
                    <img src="${escapeHtml(logo)}" alt="">
                    <div>
                        <h2>${escapeHtml(d.title)}</h2>
                        <p>${escapeHtml(d.description || '')}${d.description ? ' · ' : ''}Connect your hotspot or repeater in three steps.</p>
                        <div class="cf-steps"><span>① Server &amp; port</span><span>② ${d.freeradioid ? 'FreeRadioID password' : 'Password'}</span><span>③ Talkgroups</span></div>
                    </div>
                </div>
                <div class="cf-grid">
                    <div class="cf-card">
                        <h3>📡 ① Server</h3>
                        ${fields}
                    </div>
                    <div class="cf-card">
                        <h3>🔐 ② Login</h3>
                        ${login}
                    </div>
                    <div class="cf-card wide">
                        <h3>🗂️ ③ Talkgroups</h3>
                        ${tgCard}
                    </div>
                    <div class="cf-card wide">
                        <h3>🧰 Ready-made settings</h3>
                        <div class="cf-sw" id="cfSw"><button data-v="pistar">Pi-Star / WPSD</button><button data-v="mmdvm">MMDVMHost</button></div>
                        <div id="cfSetup"></div>
                        ${d.freeradioid ? `<p class="cf-hint">Replace <code>YOUR_FREERADIOID_PASSWORD</code> with your FreeRadioID password${pwShown ? `, or use <code>${escapeHtml(pw)}</code> for guest access` : ''}.</p>` : ''}
                    </div>
                    ${d.daprs ? cfDaprsCard(d.daprs) : ''}
                    ${d.note ? `<div class="cf-card wide"><h3>📌 Note from the sysop</h3><div class="cf-note">${cfLinkify(d.note)}</div></div>` : ''}
                </div>`;
            const showSetup = () => {
                document.querySelectorAll('#cfSw button').forEach(b => b.classList.toggle('active', b.dataset.v === cf.sw));
                document.getElementById('cfSetup').innerHTML = setup[cf.sw];
            };
            document.getElementById('cfSw').addEventListener('click', ev => {
                const b = ev.target.closest('button'); if (!b) return; cf.sw = b.dataset.v; showSetup();
            });
            showSetup();
        }
        // ---- 📍 APRS: how to send your position (DAPRS), built from the DAPRS settings ----
        function cfDaprsCard(a) {
            const ids = Array.isArray(a.data_ids) && a.data_ids.length ? a.data_ids : null;
            const mainId = ids ? ids[0] : 900999;
            const idText = ids ? ids.map(i => `<code>${i}</code>`).join(' or ') : `any ID – we suggest <code>900999</code>`;
            const call = a.ssid ? `YOURCALL-${a.ssid}` : 'YOURCALL';
            const methods = [];
            if (a.embedded) methods.push(`
                <div class="cf-opt plain">
                    <h4>🎙️ A · GPS during voice calls</h4>
                    <p>Radios with built-in GPS that send their position <b>with every call</b> (embedded GPS, e.g. Motorola, Hytera and other ETSI radios):
                       switch GPS on in the radio and allow it to send its position. Nothing else to set – just talk on any talkgroup.</p>
                </div>`);
            if (a.data) methods.push(`
                <div class="cf-opt plain">
                    <h4>📨 ${a.embedded ? 'B' : 'A'} · GPS report as data call</h4>
                    <p>For radios with a GPS/APRS report function (often called <b>“Digital APRS”</b> or <b>GPS report</b>, e.g. AnyTone, TYT/Retevis, MD-380 GPS firmware, Motorola LRRP).
                       Set it up on the channel of your hotspot/repeater:</p>
                    <div class="cf-row"><span class="l">Destination ID</span><span class="v">${ids ? `<code>${mainId}</code>${cfCopyBtn(mainId)}` : `<code>900999</code>${cfCopyBtn(900999)}`}</span></div>
                    ${ids && ids.length === 1 ? '' : `<div class="cf-row"><span class="l">Accepted destinations</span><span class="v" style="font-weight:600;font-size:13px">${idText}</span></div>`}
                    <div class="cf-row"><span class="l">Call type</span><span class="v" style="font-size:13px">Private call</span></div>
                    <div class="cf-row"><span class="l">Format</span><span class="v" style="font-size:13px">NMEA (or Motorola LRRP) · unconfirmed · rate ½</span></div>
                    <div class="cf-row"><span class="l">Interval</span><span class="v" style="font-size:13px">every ${Math.max(60, a.interval)} s or more</span></div>
                </div>`);
            return `<div class="cf-card wide">
                <h3>📍 APRS – show your position on the map (DAPRS)</h3>
                <p class="cf-hint" style="margin:0 0 10px">This server turns GPS positions from DMR radios into APRS positions. Your callsign comes from the DMR ID list
                   (FreeRadioID.net / radioid.net) – on the map you appear as <code>${escapeHtml(call)}</code> with symbol <code>${escapeHtml(a.symbol)}</code>.</p>
                <div class="cf-login cf-daprs">${methods.join('')}</div>
                <div class="cf-tsgrid" style="margin-top:12px">
                    <div class="cf-ts"><div class="h">🗺️ Where you appear</div><div style="font-size:13px">
                        <a href="${escapeHtml(a.map_url)}" target="_blank" rel="noopener">${escapeHtml(a.map_url.replace(/^https?:\/\//, '').replace(/\/$/, '') || 'APRS map')}</a>
                        ${a.uplink ? ` and on <b>${escapeHtml(a.network)}</b> (at most every ${a.interval} s)` : ''}</div></div>
                    <div class="cf-ts"><div class="h">🛡️ Who goes ${a.uplink ? 'to ' + escapeHtml(a.network) : 'on the map'}</div><div style="font-size:13px">
                        ${a.uplink && a.guests_local ? 'Stations with their FreeRadioID login. Guests appear on the local map only.' : 'Every station on this server with a known callsign.'}</div></div>
                    <div class="cf-ts"><div class="h">🧰 Hotspot</div><div style="font-size:13px">Pi-Star / WPSD / MMDVMHost pass GPS data on by themselves.
                        With DMRGateway and several networks, the destination ${a.data ? `<code>${ids ? mainId : 900999}</code>` : ''} must be routed to this server.</div></div>
                </div>
                <p class="cf-hint">Want another SSID, symbol or comment for your ID? Ask the sysop.</p>
            </div>`;
        }
        document.addEventListener('click', ev => { const b = ev.target.closest('.cf-copy'); if (b) cfCopy(b); });

        function demoConnect() {
            return { title: 'DMR Die N8schicht', description: 'N8schicht DMR Network', logo: '', host: 'dmr.die-n8schicht.de', port: 62031,
                     freeradioid: true, password: 'passw0rd', slot1: [262, 2624], slot2: [265, 91], guest: [26501, 26502, 26503],
                     trust: true, unit_calls: false,
                     tg_names: Object.assign({}, state.tgNames, { 26501: 'N8schicht Gäste', 26502: 'N8schicht Gäste 2', 26503: 'N8schicht Gäste 3' }),
                     note: 'Bitte Rufzeichen nennen und Pausen lassen.\nFragen an sysop@die-n8schicht.de · Infos: https://dmr.die-n8schicht.de' };
        }

        // ---------- Footer: version and date ----------
        function fmtDay(iso) {
            const d = iso ? new Date(iso) : null;
            return d && !isNaN(d) ? d.toLocaleDateString(N8Kit.locale(), { day: '2-digit', month: 'short', year: 'numeric' }) : '';
        }
        async function loadVersion() {
            document.getElementById('footerYear').textContent = new Date().getFullYear();
            try {
                const v = await fetch('/api/version', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : null);
                if (!v) return;
                state.build = v;
                const fv = document.getElementById('footerVersion');
                fv.textContent = `HBlink4-FreeRadioID v${v.version || '?'}${v.commit ? ' (' + v.commit + ')' : ''}`;
                fv.title = `Installed version${v.base ? ' · based on HBlink4 ' + v.base : ''}`;
                document.getElementById('footerDate').textContent = fmtDay(v.date);
                if (v.date) document.getElementById('footerYear').textContent = new Date(v.date).getFullYear();
            } catch (e) {}
        }

        // ---------- Update notice for admins ----------
        // Release notes from CHANGELOG.md (a small, safe Markdown subset: ###, -, **, `)
        function mdLite(text) {
            const inline = t => escapeHtml(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
            let html = '', inList = false;
            for (const raw of String(text || '').split('\n')) {
                const line = raw.trimEnd();
                const li = line.match(/^\s*[-*]\s+(.*)$/);
                if (li) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${inline(li[1])}</li>`; continue; }
                if (inList) { html += '</ul>'; inList = false; }
                const h = line.match(/^#{3,4}\s+(.*)$/);
                if (h) html += `<h4>${inline(h[1])}</h4>`;
                else if (line.trim()) html += `<p>${inline(line)}</p>`;
            }
            return html + (inList ? '</ul>' : '');
        }
        function releaseNotesHtml(notes, cls = 'upd-notes') {
            if (!Array.isArray(notes) || !notes.length) return '';
            return `<div class="${cls}">` + notes.map(n => `<div class="rn"><div class="rn-head">v${escapeHtml(n.version)}${n.date ? ` <span class="muted">· ${escapeHtml(n.date)}</span>` : ''}</div>${mdLite(n.body)}</div>`).join('') + '</div>';
        }

        // ---------- Updates: banner, dialog and progress from the N8 Kit (same in all N8schicht pages) ----------
        function kitUpdateState(u) {
            if (!u) return null;
            const cur = u.local ? `v${u.local.version || '?'} · ${u.local.short || '?'}` : '?';
            const lat = u.latest ? (u.remote_version ? `v${u.remote_version} · ${u.latest.short}` : u.latest.short) : '';
            const notes = releaseNotesHtml(u.release_notes) || ((u.commits || []).length ? '<ul>' + u.commits.slice(0, 8).map(c => `<li><code>${escapeHtml(c.short)}</code> ${escapeHtml(c.message)}</li>`).join('') + '</ul>' : '');
            return { available: !!(u.available && u.latest), current: cur, latest: lat, notes, checked: u.checked_at || u.checked,
                     can_install: !!u.can_install, result: u.result || null, error: u.error,
                     schedule: u.enabled === false ? 'aus' : 'stündlich zur vollen Stunde',
                     reason: u.can_install ? '' : `Install on the server: <code>cd ${escapeHtml(u.path || '/opt/HBlink4')} &amp;&amp; ${u.owner && u.owner !== 'root' ? 'sudo -u ' + escapeHtml(u.owner) + ' ' : ''}git pull &amp;&amp; sudo systemctl restart hblink4 hblink4-dash</code>` };
        }
        async function checkUpdate(force = false) {
            const el = document.getElementById('updateBanner');
            if (!isAdmin()) { el.hidden = true; return null; }
            let u;
            try { u = await api('GET', '/api/admin/update' + (force ? '?force=1' : '')); } catch (e) { return null; }
            state.update = u;
            N8Kit.update.banner(el, kitUpdateState(u), { app: 'hb4', onInstall: () => openUpdateDialog(), onDetails: () => openAdmin('sys-update') });
            return u;
        }
        // The server asks GitHub every full hour; the page picks the cached answer up every 10 minutes
        setInterval(() => { if (isAdmin()) checkUpdate(); }, 10 * 60 * 1000);

        // ---------- Update now ----------
        const RESTART_INFO = {
            sudo: '🔄 Afterwards both services restart via <code>systemctl</code> (sudo rule found).',
            service: '🔄 Afterwards HBlink4 and the dashboard end themselves and systemd starts them again (<code>Restart=always</code>). No sudo needed.',
            manual: '⚠️ The dashboard does not run as a systemd service – restart it by hand afterwards.',
        };
        function openUpdateDialog() {
            const u = state.update; if (!u || !u.latest) return;
            const how = u.sudo_restart ? 'sudo' : (u.systemd ? 'service' : 'manual');
            const k = kitUpdateState(u);
            const target = u.latest.short;
            N8Kit.update.run({
                from: k.current, to: k.latest, password: false,
                text: `${k.notes}<div class="upd-facts"><div>📦 From: <code>${escapeHtml(u.origin || 'origin')}</code> (branch <code>${escapeHtml(u.branch || 'main')}</code>)</div><div>${RESTART_INFO[how]}</div></div>`,
                install: async () => {
                    const r = await api('POST', '/api/admin/update/install', { expected: u.latest.commit, restart: how !== 'manual' });
                    state.auditDirty = true;
                    document.getElementById('updateBanner').hidden = true;
                    if (r.requirements_changed) return { restart: false, message: 'New Python packages are needed – not restarted. On the server: venv/bin/pip install -r requirements.txt -r requirements-dashboard.txt, then sudo systemctl restart hblink4 hblink4-dash.' };
                    if (r.restart === 'manual' || r.restart === 'none') return { restart: false, message: 'Installed. Please restart HBlink4 and the dashboard by hand.' };
                    return r;
                },
                version: async () => {
                    const v = await fetch('/api/version', { cache: 'no-store', credentials: 'same-origin' }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); });
                    return `${v.version ? 'v' + v.version + ' · ' : ''}${v.commit || ''}`;
                },
            });
            void target;
        }
        // Initialize dashboard
        loadVersion();
        initCollapsibles();
        loadConfig();
        if (new URLSearchParams(location.search).has('demo')) {
            loadMe();
            loadDemo();
            loadObpToday();
        } else {
            loadMe().then(() => {
                if (!state.publicDashboard && !state.me) {
                    openLogin(true);       // private dashboard: login first
                } else {
                    connectWebSocket();
                }
            });
        }


        // ------------------------------------------------------------ 🛡️ 1.29: frühere Inline-Ausdrücke als Funktionen
        // (Content-Security-Policy ohne 'unsafe-inline' – Verteiler in static/act.js)
        function lhToggleAll() { state.lhShowAll = !state.lhShowAll; renderLastHeard(); }
        function tgsToggleAll() { tgs.showAll = !tgs.showAll; renderTgStats(); }
        function taToggleAll() { tgs.taAll = !tgs.taAll; renderTaTable(tgs.data); }
        function modalToRepeater(el, id) { modalRemove(el); showRepeaterDetails(id); }
        function rangeOut(el) { el.nextElementSibling.textContent = el.value; }
        function colorPicked(el) { const t = el.nextElementSibling; t.value = el.value; t.dispatchEvent(new Event('input', { bubbles: true })); }
        function colorTyped(el) { if (/^#[0-9a-f]{6}$/i.test(el.value)) el.previousElementSibling.value = el.value; }
        function colorReset(el) { const t = el.previousElementSibling; t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); }
        function setAdvToggled(open) { setUi.advanced = open; }
        function imgPickUrl(el) {
            const pick = el.closest('.img-pick'), h = pick.querySelector('input[type=hidden]');
            h.value = el.value.trim();
            pick.querySelector('img').src = h.value || '/static/n8logos/hblink4.svg';
            h.dispatchEvent(new Event('input', { bubbles: true }));
        }
        function lnSetUrl(i, el) { lnSet(i, 'url', el.value); lnWeb(el); }
        function impSet(key, value) { imp[key] = value; }
        function obeSelect(i) { obe.idx = i; obeRender(); }
        function obeNewTrunk() { obe.trunks.push(obeBlank()); obe.idx = obe.trunks.length - 1; obeRender(); obeDirty(); }
        function obeTransit(on) { obe.transit = on; obeRender(); obeDirty(); }
        function obeJsonToggled(open) { obe.jsonOpen = open; }
        function obeTgSearch(q) { obe.q = q; obe.limit = 150; obeTgRender(); }
        function obeTgShow(v) { obe.show = v; obe.limit = 150; obeTgRender(); }
        function obeNewTsSet(v) { obe.newTs = +v; }
        function obeTgAll() { obe.limit = 1e9; obeTgRender(); }
        function obeStanzaCopy(btn) { copyText(document.getElementById('obeStanza').value, btn); }
        function obpOpenCard(el) { obpOpen(el.closest('.conn-card').dataset.obp); }
