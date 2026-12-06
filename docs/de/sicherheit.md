<!-- n8logo -->
<p align="center"><img src="../images/n8logos/hblink4-logo.png" alt="HBlink4 DMR" width="340"></p>
<!-- /n8logo -->

# 🔐 Sicherheit & N8 Kit

[← Übersicht](../../readme.md)

Diese Seite beschreibt, wie das Dashboard sich schützt, was du als Betreiber noch tun kannst (Reverse-Proxy), und das **N8 Kit** – die gemeinsamen Bausteine, die HBlink4-FreeRadioID, adn-frn-server, N8-HotSpot und N8 Crosslink gleich aussehen und sich gleich verhalten lassen.

## Was das Dashboard selbst tut

### Keine offene API-Beschreibung

FastAPI legt normalerweise unter `/docs`, `/redoc` und `/openapi.json` eine vollständige Beschreibung aller Routen an – mit allen Admin-Endpunkten und ihren Datenformaten. Das ist **abgeschaltet**; die drei Adressen antworten mit 404.

Zum Entwickeln lässt sie sich einschalten, nur mit einer Umgebungsvariablen beim Start:

```bash
N8_API_DOCS=1 ./venv/bin/python dashboard/server.py
```

### Sicherheits-Header bei jeder Antwort

| Header | Wert | Wofür |
|---|---|---|
| `Content-Security-Policy` | `default-src 'self'`; Skripte, Styles, Schriften nur vom eigenen Server; Bilder auch `https:` (Kartenkacheln, Avatare); Verbindungen nur zum eigenen Server (`ws:`/`wss:` für Live-Daten); `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'self'` | fremde Skripte, Plugins, `<base>`-Tricks, fremde Formularziele und Einbetten in fremde Seiten werden vom Browser blockiert |
| `Strict-Transport-Security` | `max-age=31536000` | nur wenn die Seite über **HTTPS** kommt (direkt oder über einen Proxy mit `X-Forwarded-Proto: https`); verhindert SSL-Stripping |
| `Permissions-Policy` | Kamera, Mikrofon, Zahlung, USB, Seriell, Sensoren aus; Standort nur für die eigene Seite | Seiten können diese Geräte nicht ansprechen |
| `X-Content-Type-Options` | `nosniff` | Dateien werden nur als das ausgeführt, was sie sind |
| `X-Frame-Options` | `SAMEORIGIN` | kein Einbetten in fremde Seiten (Clickjacking) |
| `Referrer-Policy` | `same-origin` | Adressen des Dashboards gehen nicht an fremde Seiten |
| `Cross-Origin-Opener-Policy` / `-Resource-Policy` | `same-origin` / `same-site` | Fenster und Dateien sind von fremden Seiten getrennt |

Der Header `server: uvicorn` wird **nicht** mehr gesendet.

**Seit 1.29 ohne `'unsafe-inline'` für Skripte:** `script-src 'self'` – der Browser führt nur Skripte aus, die als Datei vom
Dashboard kommen. Dashboard und APRS-Karte haben keine Inline-Skripte und keine Inline-Handler (`onclick`, `onchange`,
`onsubmit` …) mehr: Die Skripte stehen in `static/dashboard.js`, `static/aprs.js` und den kleinen `*-boot.js`; das Markup nennt
die Funktion in `data-click` / `data-change` / `data-input` / `data-submit` mit den Argumenten als JSON in `data-args`, ein
Verteiler in `static/act.js` ruft sie auf. Gelangt jemals HTML in die Seite (Talker Alias, Rufzeichen, Stationsname), läuft
darin enthaltener Code nicht – eine zweite Schutzschicht neben dem Escapen (nächster Abschnitt). `n8_security.py` bleibt die
gemeinsame Datei aller N8-Systeme; das Dashboard verschärft die Regel in `server.py` (`csp=CSP`). Styles dürfen weiter inline sein.

### 🔌 Live-Verbindung nur von der eigenen Seite (seit 1.29)

Die Live-Verbindung (`/ws`) und die Live-Daten der APRS-Karte (`/api/aprs/ws`) prüfen den `Origin` des Browsers: er muss zum
aufgerufenen Rechnernamen passen. Eine **fremde Webseite wird abgewiesen** (WebSocket-Close `4403`) – Schutz gegen Cross-Site
WebSocket Hijacking. Wird die **öffentliche Ansicht abgeschaltet**, trennt das Dashboard sofort alle Live-Verbindungen ohne
Anmeldung (`4401`).

Jede Live-Meldung wird **einmal** in JSON verwandelt (und einmal für alle Nicht-Admins um IP-Adressen gekürzt) und **parallel**
an alle Browser geschickt. Wer 5 Sekunden lang nichts abnimmt (hängendes Handy, schlechtes WLAN), wird getrennt und verbindet
sich von selbst neu – statt alle anderen aufzuhalten.

### 📰 Portal-Feed

`POST /api/n8/feed` nimmt höchstens **256 KB** an und entschlüsselt die Anfragen **nacheinander** – jede kostet ein scrypt mit
16 MB Speicher, auch eine mit falschem Schlüssel. Viele gleichzeitige Anfragen können das Dashboard so nicht lahmlegen.

### Daten aus dem Funkverkehr

Rufzeichen, Standort, Beschreibung, Software und Paketname schickt jedes Gerät beim Anmelden selbst (RPTC) – das sind fremde Eingaben. Dazu kommen Talker Alias, APRS-Kommentare und Namen aus Rufzeichenlisten.

- **Beim Empfang** entfernt HBlink4 aus den RPTC-Textfeldern alle HTML-Zeichen `< > " ' `` ` und Steuerzeichen (`&` nur außerhalb der URL). Die Länge der Felder bleibt gleich.
- **Beim Anzeigen** geht jedes dynamische Feld durch `escapeHtml` (bzw. `esc` auf der APRS-Karte) oder wird als `textContent` gesetzt. Geprüft wurden alle Render-Funktionen: Last Heard, ON AIR, Repeater-/Hotspot-Karten, Slots, OpenBridge, Outbound, Ereignisliste, Statistik, Talker Alias, Configuration-Tab, APRS-Karte. 1.5.0 hat dabei ungeescapte Stellen geschlossen (Rufzeichen und Standort der Repeater-Karte, Rufzeichen im Slot, Ereignisliste, Status und Namen der Outbound-Links, OpenBridge-Status, Tooltips übersetzter TGs).
- Hochgeladene Bilder werden am Inhalt erkannt; SVG mit Skript wird abgelehnt.

### Backups (Admin → 💾 Backup)

Backup, Wiederherstellung und AutoBackup ([Backup](backup.md), [AutoBackup](autobackup.md)) sind dem **Superadmin** vorbehalten und laufen ganz über den eigenen Server – die Content-Security-Policy bleibt unverändert. Wiederherstellungsschlüssel und Zugangsdaten werden nur über HTTPS oder einen lokalen SSH-Tunnel angenommen. Update und Backup/Wiederherstellung schließen sich gegenseitig aus; der Zustand des Update-Guards (`update.pending`, `update.result`) kommt nie ins Archiv, damit ein Klon keine fremde Update-Prüfung übernimmt.

### Anmeldung

Sitzungs-Cookie `HttpOnly`, `SameSite=Strict`, über HTTPS `Secure`; jede schreibende Anfrage braucht den Header `X-Dashboard` (CSRF-Schutz); fünf Fehlversuche sperren 15 Minuten. IP-Adressen sehen nur Admins.

<p align="center"><img src="../images/anmeldung.png" alt="Anmeldefenster" width="45%"> <img src="../images/benutzermenue.png" alt="Benutzermenü" width="45%"></p>

Das **Anmeldefenster** ist in allen N8-Systemen gleich: Logo und Titel des Systems, Benutzername und Passwort mit 👁 zum Anzeigen, Hinweis bei
eingeschalteter Feststelltaste, Schalter „Angemeldet bleiben“, Sprachmenü und ein Hinweis, ob die Verbindung verschlüsselt ist. Ein falsches
Passwort oder eine Sperre wird direkt im Fenster gemeldet. Angemeldet zeigt die Kopfleiste **Avatar + Name ▾** – das Menü darunter enthält
Rolle, Konto bzw. Passwort, den Adminbereich und **Abmelden**.




### 🆘 Notzugang vom Portal

Ein Admin-Zugang für den Notfall, festgelegt im N8-Portal und verschlüsselt mit dem Portal-Feed verteilt (nur der Hash): siehe [Notzugang](notzugang.md).

### Schutz vor Flooding und Brute-Force (N8 Guard)

Seit dem Sicherheits-Update im November 2026 läuft in allen N8-Systemen derselbe Wächter **N8 Guard** vor dem Dashboard:

| Was | Grenze je IP-Adresse | Antwort bei Überschreitung |
|---|---|---|
| API-Aufrufe (`/api/…`) | 1200 pro Minute (kurze Spitzen erlaubt) | `429 Too Many Requests` mit `Retry-After` |
| Seitenaufrufe | 600 pro Minute | `429` |
| Anmelde-Versuche (POST an Login/Setup) | 30 pro Minute | `429` |
| WebSocket-Verbindungen | 60 neue pro Minute, höchstens 24 gleichzeitig | Verbindung wird abgelehnt |
| Größe einer Anfrage | 4 MB (seit 1.29; nur *Sicherung prüfen/hochladen* bis 256 MB) – auch ohne Längenangabe gezählt | `413 Payload Too Large` |

Seit N8 Guard 1.2.1 gelten die Pfade mit größerer Grenze ohne Rücksicht auf Groß-/Kleinschreibung.

Dazu kommt die **Login-Sperre** des Dashboards: 5 Fehlversuche von derselben IP (auch mit wechselnden Benutzernamen) innerhalb von
15 Minuten sperren für 15 Minuten (`429`, mit Hinweis in der Anmeldemaske). Eine erfolgreiche Anmeldung setzt den Zähler zurück.
Die Sperre gilt auch für Anmeldungen, deren Benutzername gar nicht existiert – von außen ist nicht zu erkennen, ob es ihn gibt.

Die IP-Adresse kommt immer aus der Verbindung selbst. Den Header `X-Forwarded-For` nimmt das Dashboard **nur vom eigenen Rechner**
(`127.0.0.1`, also vom Reverse-Proxy) an – ein Angreifer kann sich damit keine neue Adresse ausdenken, um die Sperren zu umgehen.
Statische Dateien (`/static/…`) und die Let's-Encrypt-Prüfung zählen nicht mit.

## 🔐 Verschlüsselte Verbindungen zwischen den N8-Systemen

Seit **1.24.0** spricht HBlink4-FreeRadioID mit den anderen N8-Systemen (N8-Portal `www.auf-der-nachtschicht.de`, adn-frn-server,
N8 Crosslink, N8 Hotspot …) **nur noch verschlüsselt**. Alle diese Verbindungen laufen über den gemeinsamen Baustein
**N8 Transport 1.0** (`dashboard/n8_transport.py`, gleich in allen Repositorys):

| Verbindung | Richtung | Schutz |
|---|---|---|
| 📰 Portal-Feed (Abruf des Widgets) | Portal → HBlink4 | HTTPS **und** Ende-zu-Ende mit dem Sync-Schlüssel (N8PF1: scrypt, SHAKE-256, HMAC-SHA-256, Schutz vor Wiederholung). Anfragen ohne HTTPS werden mit 403 abgelehnt. |
| ⚡ Portal-Feed (Push) | HBlink4 → Portal | HTTPS mit Zertifikatsprüfung **und** Ende-zu-Ende. Ein Push-Ziel mit `http://` wird nicht beliefert. |
| ⚖️ Impressum & Datenschutz | HBlink4 → Portal | HTTPS mit Zertifikatsprüfung, keine Weiterleitung auf `http://` |
| 📰 News-Ticker | HBlink4 → Portal | HTTPS mit Zertifikatsprüfung, keine Weiterleitung auf `http://` |
| 🔗 Links des N8-Netzes | Portal → HBlink4 | kommen in der verschlüsselten Feed-Anfrage mit |
| 🛡️ FreeRadioID-Login | DMR-Server → freeradioid.net | HTTPS mit Zertifikatsprüfung; eine `http://`-Adresse in `dmr.freeradioid.api_url` wird abgelehnt (Fehler im Log, Vorgabe-Adresse wird benutzt) |

Was N8 Transport prüft:

- **nur `https://`** – `http://` nur zu diesem Rechner (localhost, 127.0.0.1, ::1); beim Abruf durch das Portal auch zu Adressen im
  eigenen Netz (N8 Hotspot, N8 Gateway laufen nur im LAN).
- **Zertifikat** – Zertifikatskette (System-CAs) und Hostname werden geprüft, mindestens **TLS 1.2**.
- **keine Herabstufung** – eine Weiterleitung von `https://` auf `http://` wird abgelehnt.
- **eingehend** – eine Anfrage gilt als verschlüsselt, wenn sie über HTTPS kam (direkt oder über einen Reverse-Proxy, der
  `X-Forwarded-Proto: https` setzt) oder von diesem Rechner selbst.

Der Schalter **„Nur verschlüsselte N8-Verbindungen“** (Standard **an**) steht unter *🌐 Netz, Ports & Domains → 🔐 Verschlüsselung*
und unter *Einstellungen → Dashboard-Zugang*. Ausschalten ist nur ein **Notbehelf** für ein System ohne HTTPS – die Übersicht zeigt
dann gelb, welche Verbindung unverschlüsselt läuft. Impressum & Datenschutz und der FreeRadioID-Login bleiben auch dann bei HTTPS.

<p align="center"><img src="../images/admin-crypto.png" alt="🔐 Verschlüsselung" width="80%">
<img src="../images/admin-crypto-mobile.png" alt="🔐 Verschlüsselung auf dem Handy" width="18%"></p>

**Nicht verändert – bewusst:** HomeBrew (Repeater, Hotspots), OpenBridge (FreeDMR, Funkerportal, Kunze-Testserver) und APRS-IS kennen
keine Verschlüsselung; ihre Sprach- bzw. Positionsdaten sind laut Protokoll offen. Geschützt werden dort nur Anmeldung (SHA-256-Challenge,
FreeRadioID-Passwort, APRS-Passcode) und Signatur (OpenBridge: HMAC-SHA1 je Paket). Würde man das ändern, wären Repeater, Hotspots und
Fremdnetze nicht mehr verbunden. Die Verbindung **DMR-Server ↔ Dashboard** läuft standardmäßig über einen Unix-Socket und verlässt den
Rechner nicht; wer sie per TCP über das Netz führt, bekommt in der Übersicht einen Hinweis (dann nur im eigenen Netz oder über VPN).

## 🧹 Datenbank-Pflege einmal pro Woche (N8 DB-Wartung 1.1)

Jedes N8-System mit SQLite pflegt seine Datenbank **jede Woche automatisch** – in der Nacht von Samstag auf Sonntag um 04:00:

1. **Prüfen** (`PRAGMA quick_check`) – eine beschädigte Datenbank wird nie verkleinert, der Befund steht im Protokoll.
2. **Verkleinern** – beim ersten Mal ein vollständiges `VACUUM` (nur mit genug freiem Platz) und Umstellung auf `auto_vacuum = INCREMENTAL`,
   danach gibt `incremental_vacuum` jede Woche den freien Platz zurück.
3. **Optimieren** – `ANALYZE` und `PRAGMA optimize`.
4. **Aufräumen** – die `-wal`-Datei wird geleert (`wal_checkpoint(TRUNCATE)`).

War das Gerät zur geplanten Zeit aus, holt es die Pflege nach spätestens 8 Tagen nach. Das Ergebnis (Größe vorher/nachher, Dauer, Fehler)
steht in `dbmaint.json` im Datenordner und im Dienstprotokoll (`journalctl -u <Dienst> | grep "database maintenance"`).

HBlink4: gepflegt werden `dashboard.db` (Einstellungen, Konten, Icons) und `aprs.db`.

## Reverse-Proxy davor (empfohlen)

Das Dashboard kann HTTPS mit Let's Encrypt selbst. Läuft auf dem Server ohnehin ein Webserver, ist ein **Reverse-Proxy** davor die sauberste Lösung: Zertifikate, Header und Protokolle an einer Stelle. Das Dashboard lauscht dann nur lokal (Adminbereich → Settings → HTTPS & web: HTTPS **aus**, Listen address `127.0.0.1`).

**Caddy** (holt das Zertifikat selbst):

```caddy
dmr.example.org {
    encode zstd gzip
    header {
        Strict-Transport-Security "max-age=31536000"
        -Server
    }
    reverse_proxy 127.0.0.1:8080
}
```

**nginx**:

```nginx
server {
    listen 443 ssl http2;
    server_name dmr.example.org;
    ssl_certificate     /etc/letsencrypt/live/dmr.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dmr.example.org/privkey.pem;
    server_tokens off;
    add_header Strict-Transport-Security "max-age=31536000" always;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;          # Live-Daten (WebSocket)
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;      # damit das Dashboard HSTS setzt
        proxy_read_timeout 1h;
    }
}
server { listen 80; server_name dmr.example.org; return 301 https://$host$request_uri; }
```

Die übrigen Sicherheits-Header setzt das Dashboard selbst; der Proxy muss sie nur durchreichen (beide Beispiele tun das). Die DMR-Ports (UDP 62031, OpenBridge) und die APRS-Ports laufen **nicht** über den Proxy.

## N8 Kit

Gemeinsame Bausteine für **HBlink4-FreeRadioID, adn-frn-server, N8-HotSpot und N8 Crosslink**. Die Dateien sind in allen vier Repositories **identisch**; wer eine ändert, kopiert sie in die anderen.

| Datei | Inhalt |
|---|---|
| `dashboard/static/n8-kit.js` | Sprache DE/EN, Übersetzung, Sprachumschalter, Update-Hinweis, Updates-Kachel, Update-Fortschritt |
| `dashboard/static/n8-kit.css` | Aussehen dieser Bausteine, auf Basis der N8-Theme-2-Farben |
| `dashboard/n8_security.py` | Sicherheits-Header, API-Doku aus, kein `server`-Header |
| `scripts/n8-admin.sh` + `dashboard/n8_admin.py` | Update mit Prüfung und Zurücksetzen, Berechtigungsprüfer mit Korrektur, sudo-Freigaben, Dienste |
| `dashboard/static/i18n-dashboard.js` | die deutschen Texte dieses Dashboards (eigene Datei je Projekt) |

### Sprache – neun Sprachen

<p align="center"><img src="../images/sprachmenue.png" alt="Sprachmenü in der Kopfleiste" width="55%"></p>
<p align="center"><img src="../images/kopfleiste-franzoesisch.png" alt="Kopfleiste auf Französisch" width="95%"></p>

- Das Sprachmenü **🌐 DE ▾** steht in der Kopfleiste neben 🔗 Links und der Anmeldung, auch ohne Anmeldung – und unten im Anmeldefenster.
- **Neun Sprachen:** Deutsch, English, Français, Français (Belgique), Magyar, Svenska, Nederlands, Italiano, Español. Übersetzt mit den
  Fachbegriffen des Funkbetriebs (Rufzeichen → *indicatif / hívójel / anropssignal / roepnaam / nominativo / indicativo*, Talkgroup, Time Slot,
  Color Code bleiben wie im DMR-Alltag).
- **Beim ersten Besuch gilt die Sprache des Browsers**, wenn es eine der neun ist, sonst Deutsch. Die Wahl gilt **sofort**, ohne Neuladen, und
  wird im Cookie `n8_lang` gespeichert. Cookies gelten für alle Ports eines Servers – wer auf dmr.example.org Französisch wählt, sieht auch die anderen
  N8schicht-Oberflächen auf diesem Server auf Französisch.
- Datum, Uhrzeit und Zahlen folgen der Sprache (z. B. `26/11/2026` auf Französisch, `2026. 11. 26.` auf Ungarisch).
- Für einen Link in einer bestimmten Sprache: `?lang=fr` (bzw. `de`, `en`, `fr-BE`, `hu`, `sv`, `nl`, `it`, `es`) an die Adresse hängen.
- Übersetzt wird die fertige Seite: Texte und die Attribute `title`, `placeholder`, `aria-label`, `alt`. Neue Inhalte (Live-Daten, Fenster)
  werden übersetzt, sobald sie erscheinen; auch Rückfragen (`confirm`) folgen der Sprache. Rufzeichen, Talkgroup-Namen, Talker Alias und Code bleiben, wie sie sind.
- **Technik:** Deutsch und Englisch sind immer geladen. Jede weitere Sprache liegt in einer eigenen Datei `n8-i18n-<sprache>.js` (rund 80 KB)
  und wird nur geladen, wenn sie gewählt ist – beim ersten Aufruf noch vor dem Anzeigen der Seite, damit nichts auf Deutsch aufblitzt.
  Die weiteren Sprachen sind nach dem englischen Text geordnet; ein deutscher Text wird erst ins Englische und dann in die Zielsprache übersetzt.
  Fehlt eine Übersetzung, erscheint der englische Text (Français (Belgique) nutzt zuerst die belgischen Abweichungen, dann Französisch).
- Fehlt ein deutsches oder englisches Wort: in `dashboard/static/i18n-dashboard.js` eine Zeile 'English text': 'Deutscher Text', – ohne führende Emojis und ohne Satzzeichen am Ende,
  Zahlen über die `rules` am Ende der Datei.

### Updates – überall gleich

| | |
|---|---|
| Prüfen | jede volle Stunde, auch ohne Anmeldung; installiert wird nur auf Knopfdruck |
| Hinweis | unter der Statusleiste, nur für Admins: *Update verfügbar: alt → neu* · Was ist neu? · Jetzt aktualisieren · Details · Später (ein Tag) |
| Installieren | Fenster mit Neuerungen und (hier) Passwortabfrage, dann drei Schritte mit Fortschritt; die Seite lädt danach neu |
| Prüfung danach | die neue Version ruft ihre eigene Weboberfläche auf |
| Rollback | antwortet das Dashboard 90 s nach dem Update nicht, setzt `n8-admin.sh` auf den alten Stand zurück und startet erneut |
| Ergebnis | *Letztes Update* in Admin → System: erfolgreich oder zurückgenommen, mit Zeit |

---

Weiter: [🩺 Betrieb & Fehlersuche](betrieb.md)

<!-- n8family -->
---
<p align="center"><sub>Teil der <b>N8schicht</b>-Familie</sub><br>
<a href="https://github.com/dhartmann1979/adn-frn-server"><img src="../images/n8logos/frn-mini.svg" width="34" alt="ADN-FRN-Server" title="ADN-FRN-Server"></a> <a href="https://github.com/dhartmann1979/HBlink4-FreeRadioID"><img src="../images/n8logos/hblink4-mini.svg" width="34" alt="HBlink4 DMR" title="HBlink4 DMR"></a> <a href="https://github.com/dhartmann1979/N8Crosslink"><img src="../images/n8logos/crosslink-mini.svg" width="34" alt="N8 Crosslink" title="N8 Crosslink"></a> <a href="https://github.com/dhartmann1979/N8-HotSpot"><img src="../images/n8logos/hotspot-mini.svg" width="34" alt="N8 Hotspot" title="N8 Hotspot"></a> <a href="https://github.com/dhartmann1979/N8-Client"><img src="../images/n8logos/client-mini.svg" width="34" alt="N8 Client" title="N8 Client"></a>
</p>
<!-- /n8family -->
