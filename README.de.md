<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Tern" height="80">
  </picture>
</p>

# Tern: ein selbst gehosteter MCP-Server für Instagram-Marketing

[English](README.md) | **Deutsch**

Tern ist ein selbst gehosteter Ersatz für den gehosteten MCP-Connector von Otto, beschränkt auf Instagram. Es besteht aus zwei Teilen:

- **`server/`**: ein MCP-Server mit einer kleinen Web-App (TypeScript, Node 22.13+). Er liest deine Instagram-Beiträge, Insights und Kommentare, beantwortet und verbirgt Kommentare, veröffentlicht Bilder, Karussells und Reels, verwaltet eine Medienbibliothek und plant Beiträge, die ein Workspace-Inhaber im Browser freigibt. Mit der Instagram Graph API spricht er über Facebook Login.
- **`plugin/`**: ein Claude-Code-Plugin mit 37 Marketing-Skills (Wochenrückblick, Reel-Diagnose, Caption-Texter, Karussell-Designer, Posting-Plan und mehr). 36 davon stammen aus den MIT-lizenzierten Otto Content Skills und sind auf die Tools von Tern umgestellt. `reel-editor` ist eine Eigenentwicklung von Tern: Der Skill schneidet deine gefilmten Clips zu einem fertigen Reel.

Ottos Server ist nicht quelloffen, daher ist Tern eine eigenständige Neuimplementierung und keine Kopie. Die Namen und Argumente der Tools folgen dem, was Ottos Skills erwarten. Die `otto_*`-Tools heißen hier `tern_*`, und Name und Logo von Otto werden nicht verwendet (siehe `plugin/NOTICE`).

```
KI-Client (Claude Code, claude.ai, ...)  ────────MCP über HTTPS + OAuth 2.1────────▶  Tern-Server  ──Graph API v27.0──▶  Instagram
                                                                                        │  SQLite (Tokens verschlüsselt)
Browser des Workspace-Inhabers  ──anmelden, Instagram verbinden, Beiträge freigeben──▶  ┘  Mediendateien auf der Festplatte
```

## Was du brauchst

1. **Einen Server mit öffentlicher HTTPS-Adresse**, zum Beispiel einen kleinen VPS hinter Caddy oder einen Cloudflare Tunnel. Drei Dinge hängen davon ab:
   - **Veröffentlichen.** Instagram lädt jedes Bild und Video von einer URL herunter, die du angibst. Die Medien müssen also aus dem Internet erreichbar sein.
   - **Der OAuth-Issuer.** Das MCP-SDK lehnt einen `http://`-Issuer überall außer auf `localhost` ab.
   - **Benutzerdefinierte Connectors in claude.ai**, die eine öffentliche HTTPS-URL brauchen.

   Nur zum Lesen reicht `http://localhost` mit Claude Code auf demselben Rechner.
2. **Ein professionelles Instagram-Konto** (Business oder Creator), das mit einer Facebook-Seite verknüpft ist. Wer es verbindet, muss diese Seite verwalten können.
3. **Eine Meta-App**, siehe unten.

Menü- und Schaltflächennamen von Meta und Claude stehen in dieser Anleitung auf Englisch, so wie sie im englischsprachigen Meta-Dashboard und in Claude heißen. Die Web-App von Tern gibt es auf Deutsch, Englisch und Polnisch; hier stehen die deutschen Namen.

## 1. Die Meta-App anlegen

Metas Anleitung: <https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login>.

1. Lege unter <https://developers.facebook.com/apps> eine **Business**-App an und füge das Produkt **Facebook Login for Business** hinzu.
2. Trage in den Einstellungen von Facebook Login unter **Valid OAuth Redirect URIs** diese Adresse ein: `https://DEIN-HOST/connect/meta/callback`. Sie muss genau zu `PUBLIC_BASE_URL` passen.
3. Tern fordert diese Berechtigungen an: `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management`. Wenn du stattdessen eine *Konfiguration* von Facebook Login for Business verwendest, trag ihre ID in `META_LOGIN_CONFIG_ID` ein und nimm dieselben Berechtigungen darin auf.
4. Solange die App im Modus **Development** ist, können sich nur Personen verbinden, die eine Rolle in der App haben (Admin, Developer oder Tester). Für deine eigenen Konten und die deines Teams reicht das; füge Teammitglieder unter **App roles** hinzu. App Review und Business Verification brauchst du nur, um Konten von Personen außerhalb der App zu verbinden.
5. Kopiere **App ID** und **App Secret** unter App settings > Basic.

## 2. Den Server starten

```bash
cd server
npm ci
cp .env.example .env
npm run cli -- gen-key        # die Ausgabe in .env bei ENCRYPTION_KEY eintragen
```

Trag in `.env` die Werte für `PUBLIC_BASE_URL`, `META_APP_ID` und `META_APP_SECRET` ein. Hinter einem Reverse Proxy setzt du zusätzlich `TRUST_PROXY=loopback` (oder die Adresse des Proxys); für Apache siehe [Betrieb hinter Apache](#betrieb-hinter-apache). Lege dann deinen Login und einen Workspace an:

```bash
npm run cli -- user:add --email you@example.com --name "Dein Name"     # gibt einmalig ein generiertes Passwort aus
npm run cli -- workspace:add --name "Meine Marke" --owner you@example.com
npm run cli -- workspace:member --workspace ws_... --email teammate@example.com --role member   # optional
```

Bauen und starten:

```bash
npm run build && npm start
```

`npm run dev` startet den Server mit Live-Reload. Betreibe nur eine Instanz: Der Scheduler läuft im selben Prozess, und die Datenbank ist SQLite. Sichere `DATA_DIR` und `ENCRYPTION_KEY` immer zusammen.

## 3. Instagram verbinden

Die Web-App von Tern richtet sich nach der Sprache des Browsers; über die Links unten auf jeder Seite stellst du sie um. Claude antwortet unabhängig davon in der Sprache, in der du schreibst.

Öffne `https://DEIN-HOST`, melde dich an und klicke auf der Workspace-Seite auf **Instagram verbinden**. Facebook fragt, welche Seiten und Instagram-Konten freigegeben werden sollen; lass alle Berechtigungen eingeschaltet. Danach listet die Workspace-Seite die Konten auf. Tokens werden verschlüsselt gespeichert. Tern verwendet das Seiten-Token, das nicht abläuft, solange du den Zugriff nicht widerrufst oder dein Facebook-Passwort änderst. Lehnt Meta später ein Token ab, markiert Tern die Verbindung, und die Tools antworten mit `reconnect_required` und dem Link, über den du sie wiederherstellst.

## 4. Claude verbinden

**Claude Code: nur der MCP-Server**

```bash
claude mcp add --transport http tern https://DEIN-HOST/mcp
```

Führe dann in Claude Code `/mcp` aus und wähle **Authenticate**. Ein Browserfenster öffnet sich: Melde dich bei Tern an, wähle den Workspace und klicke auf **Erlauben**. Die App kann dann nur diesen Workspace nutzen. Gehörst du zu mehreren, kannst du per Häkchen alle erlauben.

**Claude Code: mit den Skills (Plugin)**

```bash
export TERN_MCP_URL=https://DEIN-HOST/mcp     # vor dem Start von Claude Code; Standard ist http://localhost:8787/mcp
```

In Claude Code:

```
/plugin marketplace add /pfad/zu/tern
/plugin install tern@tern
```

Der Skill `reel-editor` funktioniert nur auf einem Mac, weil der Schnitt auf deinem Computer stattfindet. Er braucht Node 20+, [ffmpeg](https://ffmpeg.org) (`brew install ffmpeg`, für HDR-Clips ab Version 8) und die Befehlszeilentools von Apple (`xcode-select --install`). Für automatische Untertitel ist macOS 26 oder neuer nötig. Lege deine Clips in einen Ordner und bitte Claude Code: „Mach aus den Clips in reels/aufschlag/clips ein Reel.“

**claude.ai**: Settings → Connectors → Add custom connector → `https://DEIN-HOST/mcp`.

Eine verbundene App kannst du jederzeit auf der Workspace-Seite unter **KI-Client verbinden** widerrufen.

## Betrieb hinter Apache

So läuft Tern auf demselben Server wie Apache. Apache übernimmt HTTPS und reicht die Anfragen an Tern weiter, das nur auf `127.0.0.1:8787` lauscht.

Tern braucht einen eigenen Hostnamen, zum Beispiel `tern.example.com`. Unter einem Pfad wie `example.com/tern` neben einer anderen Website lässt es sich nicht betreiben, weil seine OAuth- und MCP-Adressen (`/.well-known/...`, `/authorize`, `/token`, `/mcp`) direkt auf oberster Ebene des Hosts liegen müssen. Richte den Namen im DNS auf deinen Server und stelle sicher, dass dein Zertifikat ihn abdeckt: Ein Wildcard-Zertifikat tut das, andernfalls brauchst du ein Zertifikat für den neuen Namen.

**1. Tern konfigurieren.** In `server/.env`:

```bash
PUBLIC_BASE_URL=https://tern.example.com   # die Adresse, die man im Browser öffnet, ohne Pfad
HOST=127.0.0.1                             # nur auf Loopback lauschen, damit Apache der einzige Zugang ist
PORT=8787
TRUST_PROXY=loopback                       # dem X-Forwarded-For-Header vertrauen, den Apache hinzufügt
```

Lass `TRUST_PROXY` nicht weg. Ohne diese Einstellung scheint jede Anfrage von der Adresse von Apache zu kommen, und alle teilen sich die Ratenlimits, die Tern pro Adresse führt: 10 fehlgeschlagene Anmeldeversuche pro 15 Minuten, 50 OAuth-Token-Anfragen pro 15 Minuten und 20 Client-Registrierungen pro Stunde. Ein paar falsche Passwörter würden dann das ganze Team aussperren. Läuft Apache auf einem anderen Rechner, setze `HOST` auf eine Adresse, die Apache erreichen kann, beschränke den Port per Firewall so, dass sich nur Apache verbinden kann, und setze `TRUST_PROXY` auf die IP-Adresse von Apache.

**2. Die Proxy-Module von Apache aktivieren.** Unter Debian und Ubuntu:

```bash
sudo a2enmod proxy proxy_http headers ssl
```

Unter RHEL, Fedora und verwandten Systemen sind diese Module standardmäßig geladen (`mod_ssl` kommt als eigenes Paket, das du schon hast, wenn Apache HTTPS ausliefert). Ist SELinux aktiv (enforcing), wie dort standardmäßig, erlaube Apache die Verbindung zu Tern:

```bash
sudo setsebool -P httpd_can_network_connect 1
```

**3. Einen virtuellen Host anlegen.** Speichere das Folgende als `/etc/apache2/sites-available/tern.conf` und führe `sudo a2ensite tern` aus (Debian, Ubuntu), oder speichere es als `/etc/httpd/conf.d/tern.conf` (RHEL, Fedora). Setze deinen Hostnamen und deine Zertifikatspfade ein und ergänze, was deine anderen HTTPS-Sites gemeinsam haben, etwa das `Include /etc/letsencrypt/options-ssl-apache.conf` von certbot.

```apache
<VirtualHost *:80>
    ServerName tern.example.com
    Redirect permanent / https://tern.example.com/
</VirtualHost>

<VirtualHost *:443>
    ServerName tern.example.com

    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/tern.example.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/tern.example.com/privkey.pem

    # Alles an Tern weiterreichen. Keine Passwortabfrage und keine IP-Allowlist davorschalten:
    # Meta lädt Medien von /m/... herunter, und KI-Clients melden sich über /.well-known/..., /authorize und /token an.
    ProxyPass        / http://127.0.0.1:8787/
    ProxyPassReverse / http://127.0.0.1:8787/
    ProxyPreserveHost On
    RequestHeader set X-Forwarded-Proto "https"

    # Tool-Aufrufe, die sofort veröffentlichen, warten bis zu PUBLISH_WAIT_SECONDS (Standard 50), bevor sie antworten.
    ProxyTimeout 120
</VirtualHost>
```

**4. Konfiguration prüfen und Apache neu laden.**

```bash
sudo apachectl configtest
sudo systemctl reload apache2      # unter RHEL und Fedora heißt der Dienst httpd
curl https://tern.example.com/healthz
```

Der letzte Befehl sollte `{"ok":true}` ausgeben.

**5. Tern dauerhaft laufen lassen**, mit systemd. Speichere das Folgende als `/etc/systemd/system/tern.service`:

```ini
[Unit]
Description=Tern MCP server
After=network-online.target
Wants=network-online.target

[Service]
User=tern
WorkingDirectory=/opt/tern/server
ExecStart=/usr/bin/node dist/src/index.js
Environment=NODE_ENV=production
Restart=on-failure
# Beim Beenden schließt Tern erst die Beiträge ab, die Instagram noch verarbeitet. Das kann 10 Minuten dauern.
TimeoutStopSec=11min

[Install]
WantedBy=multi-user.target
```

Setze `User` auf das Konto, dem der Ordner `server` gehört, `WorkingDirectory` auf diesen Ordner (Tern liest dort `.env` und legt dort `data/` ab) und `ExecStart` auf dein Node-Programm (`command -v node` zeigt den Pfad; Node 22.13 oder neuer). Danach:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tern
sudo journalctl -u tern -f         # Log mitverfolgen
```

**Wenn etwas nicht funktioniert**

- **503 Service Unavailable:** Apache erreicht Tern nicht. Prüfe auf dem Server `systemctl status tern` und `curl http://127.0.0.1:8787/healthz`. Unter RHEL und Fedora prüfe die SELinux-Einstellung aus Schritt 2.
- **„Cross-site sign-in blocked“ oder „Cross-site request blocked“:** `PUBLIC_BASE_URL` stimmt nicht mit der Adresse im Browser überein. Prüfe das `https://`, den Hostnamen und dass kein Port darin steht.
- **413 Request Entity Too Large beim Hochladen:** Etwas vor Tern begrenzt die Größe von Anfragen, meist ModSecurity (die Einstellungen `SecRequestBodyLimit` und `SecRequestBodyNoFilesLimit`). Tern sendet bis zu 32 MB in einer Upload-Anfrage und teilt größere Dateien in Teile zu 16 MB auf; erlaube für den Tern-Host also mindestens 32 MB.
- **502 Proxy Error bei einem langsamen Tool-Aufruf**, mit `The timeout specified has expired` im Fehlerlog von Apache: Tern hat länger gebraucht als `ProxyTimeout`. Erhöhe den Wert und halte ihn über `PUBLISH_WAIT_SECONDS`.

## Tools

| Tool | Was es tut |
|---|---|
| `tern_list_workspaces`, `tern_list_connections`, `tern_connect_link`, `tern_health` | Workspaces, Verbindungsstatus, Verbindungslink, Health-Check |
| `meta_page_list` | Facebook-Seiten mit den IDs ihrer Instagram-Konten |
| `meta_ig_list_media` | Beiträge mit Caption, Typ, Permalink, Zählern, Reel-Länge (`durationSec`) und Medienlinks |
| `meta_ig_media_insights` | Metriken pro Beitrag (bis zu 25 Beiträge). Nicht unterstützte Metriken werden pro Beitrag übersprungen; eine ungültige ID lässt nicht den ganzen Batch scheitern |
| `meta_ig_account_insights` | Tägliche oder Gesamtmetriken des Kontos. Zeiträume über 30 Tage werden automatisch aufgeteilt; das Enddatum ist exklusiv |
| `meta_ig_list_comments` | Kommentare mit Antworten (bis zu 200 pro Kommentar) |
| `meta_ig_business_discovery` | Öffentliche Kennzahlen und neueste Beiträge eines anderen Business- oder Creator-Kontos |
| `meta_ig_reply_comment`, `meta_ig_set_comment_hidden` | Öffentlich antworten oder verbergen; braucht `confirm: true` |
| `meta_ig_publish_image`, `meta_ig_publish_carousel`, `meta_ig_publish_reel` | Sofort veröffentlichen; braucht `confirm: true` und einen Inhaber des Workspace (Mitglieder nur bei automatischer Freigabe); gibt den Permalink zurück |
| `tern_publish_status` | Status eines Veröffentlichungsauftrags abfragen, der noch in Verarbeitung war |
| `media_create_upload`, `media_complete`, `media_list`, `media_get` | Medienbibliothek. Direkter oder mehrteiliger Upload (multipart); PNG und WebP werden zu JPEG |
| `channel_submit_plan` | Einen Beitrag planen; ein Inhaber gibt ihn unter `approveUrl` frei (oder der Workspace gibt automatisch frei). Per URL angegebene Bilder werden in die Medienbibliothek kopiert |
| `tern_schedule_list`, `tern_schedule_move`, `tern_schedule_cancel` | Auflisten, verschieben und stornieren. Ein geplanter Beitrag ändert sich erst, wenn ein Inhaber im Browser bestätigt |

## Sicherheitsmodell

- **Zwei Sicherungen bei öffentlichen Aktionen.** Jeder öffentliche Schreibvorgang (antworten, verbergen, veröffentlichen) braucht `confirm: true` im Tool-Aufruf. Geplante Beiträge warten zusätzlich darauf, dass ein **Inhaber** des Workspace (Rolle `owner`) sie in der Web-App freigibt, außer du schaltest die automatische Freigabe ein. Ohne automatische Freigabe können Mitglieder (Rolle `member`) Entwürfe erstellen und planen, aber nicht freigeben oder direkt veröffentlichen.
- **Inhaber geben frei, was sie sehen.** Wird ein Beitrag verschoben, während ein Inhaber seine Seite geöffnet hat, lehnt Tern die Freigabe ab und bittet darum, ihn noch einmal anzusehen. Per URL angegebene Bilder werden beim Planen kopiert und können sich nach der Freigabe nicht mehr ändern.
- **MCP-Authentifizierung.** OAuth 2.1 mit PKCE, Dynamic Client Registration und Tokens, die an die Ressource `/mcp` dieses Servers gebunden sind. Eine verbundene App kann nur den bei der Anmeldung gewählten Workspace nutzen, außer man erlaubt ihr alle eigenen. Refresh-Tokens rotieren; wird ein altes erneut verwendet, wird die gesamte Berechtigung widerrufen. Entfernt man jemanden aus einem Workspace oder ändert dessen Passwort, werden die zugehörigen Tokens widerrufen.
- **Meta-Tokens.** Mit AES-256-GCM verschlüsselt, nie protokolliert und mit `appsecret_proof` gesendet. Jede ID, die in einen Graph-API-Pfad eingesetzt wird, muss numerisch sein.
- **Medienlinks.** Upload- und Download-Links sind mit HMAC signiert und laufen ab. Download-Links für Meta gelten 24 Stunden, Links zum Ansehen 1 Stunde.
- **Web-App.** CSRF-Tokens plus Origin-Prüfung, HttpOnly-Cookies mit `SameSite=Lax` und eine CSP, die das Einbetten in Frames verhindert. Fehlgeschlagene Anmeldungen sind auf 10 pro Adresse und 20 pro Konto in 15 Minuten begrenzt.
- **Datenordner.** `DATA_DIR` enthält die Datenbank und alle Medien. Tern sorgt bei jedem Start dafür, dass nur der Systembenutzer, unter dem es läuft, den Ordner öffnen kann.
- **Keine doppelten Beiträge.** Läuft ein Veröffentlichungsaufruf in einen Timeout, fragt Tern bei Instagram nach, ob der Beitrag erschienen ist, bevor es einen Fehler meldet. Eine Veröffentlichung, die durch einen Neustart unterbrochen wird, gilt als fehlgeschlagen und wird nie automatisch wiederholt.
- **Keine verspäteten Beiträge.** Kann Tern einen Beitrag nicht innerhalb einer Stunde nach seinem Termin starten, etwa weil der Server aus war, wartet er wieder auf Freigabe, statt verspätet zu erscheinen.

## Tests

```bash
(cd server && npm test)
node --test plugin/tests/reel.test.mjs     # der Skill reel-editor; aus dem Repo-Ordner, auf einem Mac mit ffmpeg
```

Es gibt 95 Tests: Unit-Tests, einen Regressionstest für jeden nach einem Code-Review behobenen Fehler, Tests der Webseiten in allen drei Sprachen und eine End-to-End-Suite, die den echten Server gegen eine nachgebildete Graph API laufen lässt. Die Nachbildung erzwingt `appsecret_proof`, lehnt reine Reel-Metriken bei Feed-Beiträgen ab, erzwingt das 30-Tage-Fenster für Insights und die 100-Follower-Regel, lädt Medien-URLs beim Erstellen der Container herunter und führt Reels von IN_PROGRESS zu FINISHED. Die End-to-End-Suite deckt den OAuth-Ablauf ab (einschließlich wiederverwendeter Codes und Refresh-Tokens), außerdem das Verbinden von Instagram, jedes Lese-Tool, Uploads (einschließlich multipart und PNG→JPEG), das Veröffentlichen in allen drei Formaten, den Fall einer ungewissen Veröffentlichung, Freigaben mit CSRF, den Scheduler und das erneute Verbinden nach einem ungültig gewordenen Token.

## Logo

Tern hat zwei Zeichen. Der Haken, eine herabstoßende Seeschwalbe, die zugleich ein Häkchen ist, steht für die App. Der Gleitflug, eine Seeschwalbe von der Seite, steht für Berichte und Bilder. Beide liegen in `assets/`; Dateien mit der Endung `-dark` sind für dunkle Hintergründe. Gezeichnet werden sie in `server/src/web/brand.ts`. Führe nach einer Änderung in `server/` den Befehl `npm run assets` aus: Er aktualisiert die Dateien und die Berichte.

## Bekannte Einschränkungen

- **Noch nicht mit der echten Graph API getestet.** Dafür braucht es deine Meta-App. Der Code folgt Metas Dokumentation zu v27.0. Für eine erste Prüfung im Live-Betrieb: `tern_health`, dann ein Lesezugriff, dann eine Veröffentlichung auf einem Testkonto.
- **Nur Facebook Login.** Das Instagram-Konto muss mit einer Facebook-Seite verknüpft sein. Instagram Login (ohne Seite) ist nicht implementiert; dort fehlen außerdem Business Discovery und `media_product_type`.
- **Nicht unterstützt:** Stories, DMs und Hashtag-Suche. Facebook-Seiten, LinkedIn, YouTube, GA4, Search Console, Business Profile und Werbeanzeigen bleiben anderen Connectors überlassen; die Skills kommen damit zurecht, wenn sie fehlen.
- **`follower_count`.** Ottos Skills verwenden diese Kontometrik, sie taucht aber nicht mehr in Metas Metriktabelle auf. Tern reicht sie trotzdem weiter und führt sie unter `errors` auf, wenn Meta sie ablehnt.
- **Einheit von `ig_reels_avg_watch_time`.** Metas Referenz nennt keine Einheit. Tern gibt Millisekunden aus, wie Otto es bei echten Konten beobachtet hat.
