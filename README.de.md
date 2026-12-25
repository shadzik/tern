<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Tern" height="80">
  </picture>
</p>

# Tern: ein selbst gehosteter MCP-Server für Marketing

[English](README.md) | **Deutsch**

Tern ist ein selbst gehosteter Ersatz für den gehosteten MCP-Connector von Otto. Es verbindet Claude mit:

- **Sozialen Netzwerken:** Instagram, Facebook-Seiten, Threads, TikTok, X, YouTube, LinkedIn und dem Google Unternehmensprofil
- **Zahlen:** Google Analytics, Search Console, Tag Manager und Google Sheets
- **Werbung:** Meta, Google, LinkedIn, X und ChatGPT
- **Websites und Shops:** WordPress, Shopify, GitHub und Vercel
- **Recherche:** Webseiten, Ladezeiten, Metas Werbebibliothek und Reddit
- **Bilder:** mit KI erstellt von OpenAI, wenn du das möchtest

Du verbindest nur, was du nutzt. Tern besteht aus zwei Teilen:

- **`server/`**: ein MCP-Server mit einer kleinen Web-App (TypeScript, Node 22.13+). Er liest deine Beiträge, Zahlen, Kommentare und Rezensionen, beantwortet und verbirgt Kommentare, veröffentlicht Beiträge, Fotos und Videos, verwaltet eine Medienbibliothek und plant Beiträge, die ein Workspace-Inhaber im Browser freigibt. Außerdem liest er die Zahlen deiner Website und die Ergebnisse deiner Anzeigen, bereitet Anzeigen vor, die zunächst ausgeschaltet sind, und entwirft Beiträge und Produkte für deine Website. Er nutzt nur offizielle APIs, mit Entwickler-Apps und Schlüsseln, die dir gehören.
- **`plugin/`**: ein Claude-Code-Plugin mit 39 Marketing-Skills (Wochenrückblick, Reel-Diagnose, Caption-Texter, Karussell-Designer, LinkedIn-Beiträge, Kampagnenpläne, wonach Leute suchen und mehr). 38 davon stammen aus den MIT-lizenzierten Otto Content Skills und sind auf die Tools von Tern umgestellt. `reel-editor` ist eine Eigenentwicklung von Tern: Der Skill schneidet deine gefilmten Clips zu einem fertigen Reel.

Ottos Server ist nicht quelloffen, daher ist Tern eine eigenständige Neuimplementierung und keine Kopie. Die Namen und Argumente der Tools folgen dem, was Ottos Skills erwarten. Die `otto_*`-Tools heißen hier `tern_*`, und Name und Logo von Otto werden nicht verwendet (siehe `plugin/NOTICE`).

```
KI-Client (Claude Code, claude.ai, ...)  ───────MCP über HTTPS + OAuth 2.1───────▶  Tern-Server  ──offizielle APIs──▶  soziale Netzwerke, Google, Werbung,
                                                                                      │  SQLite (Tokens verschlüsselt)     Websites und Shops
Browser des Workspace-Inhabers  ──anmelden, Konten verbinden, Beiträge freigeben──▶  ┘  Mediendateien auf der Festplatte
```

## Was du brauchst

1. **Einen Server mit öffentlicher HTTPS-Adresse**, zum Beispiel einen kleinen VPS hinter Caddy oder einen Cloudflare Tunnel. Drei Dinge hängen davon ab:
   - **Veröffentlichen.** Instagram, Facebook und Threads laden jedes Foto und Video von einer URL herunter, das Google Unternehmensprofil und bei Fotos auch TikTok ebenso. Die Medien müssen also aus dem Internet erreichbar sein.
   - **Der OAuth-Issuer.** Das MCP-SDK lehnt einen `http://`-Issuer überall außer auf `localhost` ab.
   - **Benutzerdefinierte Connectors in claude.ai**, die eine öffentliche HTTPS-URL brauchen.

   Nur zum Lesen reicht `http://localhost` mit Claude Code auf demselben Rechner.
2. **Für Instagram ein professionelles Konto** (Business oder Creator), das mit einer Facebook-Seite verknüpft ist. Wer es verbindet, muss diese Seite verwalten können.
3. **Eine Entwickler-App oder einen Schlüssel** für jedes Netzwerk und jeden Dienst, den du nutzen willst, siehe unten.

Menü- und Schaltflächennamen der Netzwerke und von Claude stehen in dieser Anleitung auf Englisch, so wie sie in den englischsprachigen Portalen und in Claude heißen. Die Web-App von Tern gibt es auf Deutsch, Englisch und Polnisch; hier stehen die deutschen Namen.

## 1. Die Entwickler-Apps anlegen

Tern spricht mit den Netzwerken über Apps, die dir gehören. Für Instagram legst du eine Meta-App an; dieselbe App gilt auch für Facebook-Seiten. Sie kann auch Meta Ads abdecken, und eine Google-App reicht für alles von Google. Threads hat eigene Schlüssel, und TikTok, X und LinkedIn brauchen eigene Apps. Alles ist optional, und ein Netzwerk ohne Schlüssel taucht in Tern nirgends auf. ChatGPT Ads, WordPress, Shopify, GitHub und Vercel brauchen hier keine App: Dort fügst du im Browser einen Schlüssel ein.

**[Verbindungen einrichten](docs/connections.de.md)** beschreibt für jedes Netzwerk die Schritte, die Redirect-Adresse, die du eintragen musst, und was das Netzwerk berechnet oder begrenzt.

## 2. Den Server starten

```bash
cd server
npm ci
cp .env.example .env
npm run cli -- gen-key        # die Ausgabe in .env bei ENCRYPTION_KEY eintragen
```

Trag in `.env` den Wert für `PUBLIC_BASE_URL` und die Schlüssel deiner Apps ein. Hinter einem Reverse Proxy setzt du zusätzlich `TRUST_PROXY=loopback` (oder die Adresse des Proxys); für Apache siehe [Betrieb hinter Apache](#betrieb-hinter-apache). Lege dann deinen Login und einen Workspace an:

```bash
npm run cli -- user:add --email you@example.com --name "Dein Name"     # gibt einmalig ein generiertes Passwort aus
npm run cli -- workspace:add --name "Meine Marke" --owner you@example.com
npm run cli -- workspace:member --workspace ws_... --email teammate@example.com --role member   # optional
```

Bauen und starten:

```bash
npm run build && npm start
```

Wenn jemand sein Passwort vergisst, legt `npm run cli -- user:password --email ...` ein neues fest. Mit einem Mailserver in `.env` (`SMTP_HOST` und die Zeilen darunter) geht das auch ohne dich: Auf der Anmeldeseite steht dann der Link „Passwort vergessen?“. Teste die Einstellungen mit `npm run cli -- mail:test --to you@example.com`. In beiden Fällen wird die Person mit dem neuen Passwort überall abgemeldet, und KI-Apps wie Claude müssen neu verbunden werden.

Wer ein Konto hat, kann auf der Website weitere Workspaces anlegen, zum Beispiel einen pro Marke oder Kunde: „Neuer Workspace“ steht auf der Kontoseite, auf der Seite jedes Workspace und in der Liste aller Workspaces. Inhaber benennen einen Workspace auf seiner eigenen Seite um und löschen ihn dort. Vor dem Löschen fragt Tern noch einmal nach dem Passwort. Der Workspace verschwindet dann für alle, mit seinen Beiträgen, Dateien und Anmeldungen; den anderen Mitgliedern sagt Tern per E-Mail Bescheid. KI-Apps, die in diesem Workspace verbunden wurden, müssen neu verbunden werden.

Mit einem Mailserver können Inhaber außerdem Personen in ihren Workspace einladen: Öffne die Workspace-Seite und klicke unter „Mitglieder“ auf „Einladen und verwalten“. Die Person bekommt eine E-Mail mit einem Link, legt dort ein Passwort fest und ist dabei; wer schon ein Konto hat, meldet sich an und stimmt zu. Der Link gilt 7 Tage und nur für die eingeladene Adresse. Auf derselben Seite ändern Inhaber Rollen und entfernen Personen, und jeder kann dort einen Workspace verlassen. Ein Workspace behält immer mindestens einen Inhaber. Wird jemand entfernt, bleiben seine Beiträge, Dateien und Anmeldungen bei Netzwerken; wer selbst geht, nimmt seine Anmeldungen mit. Ohne Mailserver nimmst du `workspace:member` wie oben gezeigt.

Auf der Seite eines Beitrags geben Inhaber ihn frei oder lehnen ihn ab, und „Bearbeiten“ ändert seine Texte, seine Einstellungen (zum Beispiel, wer ein YouTube-Video sieht) und seine Zeit. Mitglieder können einen Beitrag bearbeiten, solange ihn niemand freigegeben hat. Einen geplanten Beitrag können nur Inhaber ändern oder absagen; was sie speichern, geht zu seiner Zeit ohne weitere Freigabe raus. Das Konto, die Bilder und die Videos eines Beitrags bleiben, wie sie sind: Für andere bittest du Claude um einen neuen Beitrag.

„Kalender“ auf der Seite eines Workspace zeigt einen Monat auf einen Blick: was auf Freigabe wartet, was geplant ist, was erschienen ist und was fehlgeschlagen ist. Jeder Beitrag steht an seinem Tag in der Zeitzone, in der er geplant wurde, und ein Klick öffnet ihn.

Mit einem Mailserver schreibt Tern auch E-Mails über das, was passiert, während niemand hinsieht. Inhaber erfahren von Beiträgen und Änderungen, die auf ihre Freigabe warten, von Beiträgen, die nicht erschienen sind, und von Anmeldungen bei Netzwerken, die nicht mehr funktionieren oder innerhalb einer Woche ablaufen. Wer einen Beitrag geplant hat, erfährt, wenn er abgelehnt wurde oder nicht erschienen ist. Was innerhalb weniger Minuten passiert, kommt in einer E-Mail, in der Sprache, die die Person zuletzt auf der Website benutzt hat. Auf der Kontoseite wählt jeder aus, welche dieser E-Mails er möchte.

Einmal in der Woche, am Mittwoch um sieben Uhr in der Zeitzone eures neuesten geplanten Beitrags (UTC, falls es noch keinen gibt), bekommen außerdem alle in einem Workspace einen Bericht: was jedes Konto von Montag bis Sonntag erreicht hat, wie das im Vergleich zur Woche davor ist, welcher Beitrag am häufigsten angesehen wurde und wie viele Beiträge für die nächsten sieben Tage geplant sind. Er kommt am Mittwoch, weil Instagram und YouTube zwei bis drei Tage für ihre Zahlen brauchen. YouTube und Google können noch länger brauchen; dann geht es um die letzten sieben Tage, die sie schon gezählt haben, und das steht auch dabei. X fehlt, weil es für jede Zahl Geld verlangt. Für persönliche LinkedIn-Profile gibt es keine Zahlen. Wenn nichts passiert ist und nichts geplant ist, kommt keine E-Mail. Ein Button auf der Seite des Workspace schickt den neuesten Bericht sofort, und ein Link in jeder E-Mail schaltet ihn aus. Tern löscht die Zahlen wieder, sobald die E-Mails verschickt sind.

„Konto“ oben auf der Seite öffnet das eigene Konto. Dort kann jede Person:

- **Passkeys hinzufügen** und sich mit Gesicht, Fingerabdruck oder der PIN eines Geräts anmelden statt mit dem Passwort. Das Passwort gilt weiterhin. Browser bieten Passkeys nur an, wenn `PUBLIC_BASE_URL` mit `https://` beginnt und eine Domain hat, oder wenn es `localhost` ist. Ein Passkey gehört zu dieser Domain: Nach dem Umzug auf eine andere legen alle einen neuen an. `npm run cli -- user:passkeys-off --email ...` entfernt alle Passkeys eines Kontos.
- **Die Zwei-Faktor-Anmeldung einschalten.** Nach dem Passwort fragt Tern dann zusätzlich nach einem Code aus einer Authenticator-App, zum Beispiel 1Password, Google Authenticator oder der App „Passwörter“ auf dem iPhone. Dazu gibt es zehn Ersatzcodes für den Tag, an dem das Handy fehlt. Hat jemand beides nicht, vergewissere dich, dass wirklich diese Person fragt, und nimm dann `npm run cli -- user:two-factor-off --email ...`.
- **Ihre Daten herunterladen**, als ZIP-Datei: alles aus den Workspaces, die ihr gehören, und aus den übrigen das, was sie selbst hinzugefügt hat. Passwörter und Zugangsschlüssel sind nie dabei.
- **Ihr Konto löschen.** Tern zeigt vorher, was verschwindet und was bleibt. Workspaces, die sonst niemand nutzt, werden mit allem darin gelöscht. Nutzen andere einen Workspace, der keinen weiteren Inhaber hat, übergibt die Person ihn oder löscht ihn für alle. Ihre Anmeldungen bei Netzwerken und Diensten werden überall entfernt. Bereits veröffentlichte Beiträge bleiben in den Netzwerken.

Herunterladen und löschen kannst du auch für jemanden übernehmen, mit `npm run cli -- user:export --email ... --to export.zip` und `npm run cli -- user:delete --email ...`. Der zweite Befehl zeigt nur, was gelöscht würde, bis du `--yes` anhängst. In Sicherungskopien sind gelöschte Konten und Workspaces weiterhin enthalten, bis auch diese Kopien gelöscht sind. Das Aktivitätsprotokoll hält zu jeder Anmeldung die IP-Adresse fest; nach 90 Tagen entfernt Tern sie.

`npm run dev` startet den Server mit Live-Reload. Betreibe nur eine Instanz: Der Scheduler läuft im selben Prozess, und die Datenbank ist SQLite.

### Aktualisieren

Im Ordner `server`:

```bash
npm run cli -- backup            # braucht BACKUP_DIR, siehe unten
git pull
npm ci && npm run build
sudo systemctl restart tern      # oder beenden und npm start noch einmal ausführen
```

Tern bringt seine Datenbank beim Start selbst auf den neuen Stand. Wenn der Build scheitert, starte nicht neu: Die laufende Version arbeitet weiter.

### Sicherungskopien

Trage in `.env` bei `BACKUP_DIR` einen Ordner außerhalb von `DATA_DIR` ein, am besten auf einer anderen Festplatte. Tern kopiert die Datenbank dann einmal am Tag im laufenden Betrieb dorthin, prüft die Kopie und legt jedes Bild und Video einmal ab. Kopien, die älter sind als `BACKUP_KEEP_DAYS` (ohne Angabe 14 Tage), werden gelöscht, aber erst, wenn eine neue geklappt hat. `npm run cli -- backup` legt sofort eine an, zum Beispiel vor einem Update.

Bewahre den `ENCRYPTION_KEY` zusätzlich woanders auf, etwa in einem Passwortmanager. Er ist nicht in den Kopien, und ohne ihn kann niemand die Anmeldungen darin benutzen, auch du nicht. Eine Festplatte im selben Gerät hilft nicht, wenn das Gerät verloren geht. Kopiere den Ordner also auch an einen anderen Ort, zum Beispiel mit `rsync` oder `restic`.

Um zu einer Kopie zurückzukehren, beende Tern und führe aus:

```bash
npm run cli -- backup:list
npm run cli -- backup:restore --from /mnt/backup/tern/tern-2026-12-23T03-00-00Z.db
```

Das zeigt nur, was in der Kopie ist. Mit `--yes` wird sie benutzt. Tern verschiebt die jetzigen Daten in einen Ordner daneben und löscht sie nicht. Dann sorgt es dafür, dass wegen der Zeit dazwischen nichts schiefgeht:

- Beiträge, die vielleicht schon erschienen sind, warten, bis ein Inhaber sie sich angesehen hat.
- Konten und Workspaces, die nach der Kopie gelöscht wurden, werden noch einmal gelöscht.
- Alle müssen sich neu anmelden.

Alles andere ist wieder so wie zum Zeitpunkt der Kopie. Das gilt auch für Passwörter, verbundene KI-Apps und Beiträge, die seitdem abgesagt oder verschoben wurden. Manche Netzwerke wie X tauschen ihre Anmeldungen ständig aus, deshalb müssen einzelne Konten vielleicht neu verbunden werden.

### Alte Dateien löschen

Bilder und Videos bleiben in der Medienbibliothek, bis ein Inhaber sie löscht. Wird die Festplatte voll, kann Tern das übernehmen: Mit `KEEP_PUBLISHED_FILES_DAYS=30` in `.env` löscht es eine Datei 30 Tage, nachdem der letzte Beitrag damit erschienen ist. Der Beitrag bleibt im Netzwerk und sein Text in Tern. Die kürzeste Zeit sind 3 Tage, weil manche Netzwerke eine Datei erst bis zu zwei Tage später abholen.

Diese Dateien bleiben:

- Dateien, mit denen noch kein Beitrag erschienen ist
- Dateien, die ein Beitrag noch braucht, weil er auf die Freigabe oder auf seine Zeit wartet
- Dateien eines Beitrags, der in den letzten 30 Tagen fehlgeschlagen ist oder abgesagt wurde, weil es vielleicht jemand noch einmal versucht
- Dateien, die ein Inhaber auf der Seite **Dateien** mit **Ausgewählte Dateien behalten** markiert hat

Die Seite „Dateien“ zeigt bei jeder Datei den Tag an, und auch Claude kennt ihn. Wer eine Datei wieder verwendet, auch in einer Anzeige, lässt ihre Tage neu beginnen. Wenn du das einschaltest oder die Zeit verkürzt, beginnen die Tage aller Dateien in diesem Moment. So verliert niemand etwas, ohne es vorher sehen zu können. Nimmst du die Zeile wieder heraus, löscht Tern nichts mehr von selbst. In den Sicherungskopien bleiben gelöschte Dateien, bis diese Kopien zu alt sind.

## 3. Deine Konten verbinden

Die Web-App von Tern richtet sich nach der Sprache des Browsers; über die Links unten auf jeder Seite stellst du sie um. Claude antwortet unabhängig davon in der Sprache, in der du schreibst.

Öffne `https://DEIN-HOST`, melde dich an und verbinde auf der Workspace-Seite jedes Netzwerk und jeden Dienst. Das Netzwerk fragt, was du freigeben willst; lass alle Berechtigungen eingeschaltet. Bei WordPress, Shopify, GitHub, Vercel und ChatGPT Ads fragt Tern stattdessen nach einem Schlüssel und probiert ihn aus, bevor es ihn speichert. Danach listet die Workspace-Seite die Konten auf. Tokens werden verschlüsselt gespeichert, und Tern erneuert sie selbst. Ausnahmen sind LinkedIn und Meta Ads: Dort endet die Anmeldung nach etwa 60 Tagen, und die Workspace-Seite zeigt, wann. Lehnt ein Netzwerk eine Anmeldung später ab, markiert Tern die Verbindung, und die Tools antworten mit `reconnect_required` und dem Link, über den du sie wiederherstellst.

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

Claude Code lädt Bilder und Videos selbst von deinem Computer hoch. Die Claude-App kann das nicht: Lade sie auf der Workspace-Seite unter **Dateien** hoch und sag Claude, welche es nehmen soll.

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

Lass `TRUST_PROXY` nicht weg. Ohne diese Einstellung scheint jede Anfrage von der Adresse von Apache zu kommen, und alle teilen sich die Ratenlimits, die Tern pro Adresse führt: 10 fehlgeschlagene Anmeldeversuche pro 15 Minuten, 10 Anfragen für ein neues Passwort pro Stunde und 500 KI-Apps, die sich pro Stunde registrieren. Ein paar falsche Passwörter würden dann das ganze Team aussperren. Läuft Apache auf einem anderen Rechner, setze `HOST` auf eine Adresse, die Apache erreichen kann, beschränke den Port per Firewall so, dass sich nur Apache verbinden kann, und setze `TRUST_PROXY` auf die IP-Adresse von Apache.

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
- **413 Request Entity Too Large beim Hochladen:** Etwas vor Tern begrenzt die Größe von Anfragen, meist ModSecurity (die Einstellungen `SecRequestBodyLimit` und `SecRequestBodyNoFilesLimit`). Claude Code sendet bis zu 32 MB in einer Anfrage und teilt größere Dateien in Teile zu 16 MB auf. Auf der Website kommen alle Dateien eines Uploads in einer einzigen Anfrage von bis zu 1 GB an; erlaube das also für den Tern-Host. Ohne ModSecurity lässt Apache das schon zu.
- **502 Proxy Error bei einem langsamen Tool-Aufruf**, mit `The timeout specified has expired` im Fehlerlog von Apache: Tern hat länger gebraucht als `ProxyTimeout`. Erhöhe den Wert und halte ihn über `PUBLISH_WAIT_SECONDS`.

## Tools

Claude sieht nur die Tools, die es nutzen kann. Ist nur die Meta-App eingerichtet, sind es 45; ist alles verbunden, 241. Die Tools für Zahlen, Werbung und Websites erscheinen, sobald ein Workspace den Dienst verbunden hat.

| Tool | Was es tut |
|---|---|
| `tern_list_workspaces`, `tern_list_connections`, `tern_connect_link`, `tern_health` | Workspaces, Verbindungsstatus, Verbindungslink, Health-Check |
| `meta_page_list` | Facebook-Seiten mit den IDs ihrer Instagram-Konten |
| **Instagram** | |
| `meta_ig_list_media` | Beiträge mit Caption, Typ, Permalink, Zählern, Reel-Länge (`durationSec`) und Medienlinks |
| `meta_ig_list_stories` | Die Stories, die gerade zu sehen sind. Instagram nennt ihre Zahlen nur 24 Stunden lang; Tern bewahrt die der Stories auf, die es selbst veröffentlicht hat |
| `meta_ig_media_insights` | Metriken pro Beitrag (bis zu 25 Beiträge). Nicht unterstützte Metriken werden pro Beitrag übersprungen; eine ungültige ID lässt nicht den ganzen Batch scheitern |
| `meta_ig_account_insights` | Tägliche oder Gesamtmetriken des Kontos. Zeiträume über 30 Tage werden automatisch aufgeteilt; das Enddatum ist exklusiv |
| `meta_ig_list_comments` | Kommentare mit Antworten (bis zu 200 pro Kommentar) |
| `meta_ig_business_discovery` | Öffentliche Kennzahlen und neueste Beiträge eines anderen Business- oder Creator-Kontos |
| `meta_ig_reply_comment`, `meta_ig_set_comment_hidden`, `meta_ig_delete_comment` | Öffentlich antworten, verbergen oder löschen; braucht `confirm: true` |
| `meta_ig_publish_image`, `meta_ig_publish_carousel`, `meta_ig_publish_reel` | Sofort veröffentlichen; braucht `confirm: true` und einen Inhaber des Workspace (Mitglieder nur bei automatischer Freigabe); gibt den Permalink zurück |
| `meta_ig_publish_story` | Bis zu 10 Bilder oder Videos der Reihe nach als Stories veröffentlichen. Sticker, Links und Musik gibt es nur in der App |
| `meta_ig_delete_media` | Einen Beitrag löschen; nur mit `INSTAGRAM_DELETE_POSTS=true` |
| **Facebook-Seiten** | |
| `meta_page_posts`, `meta_page_post_insights`, `meta_page_insights` | Beiträge, Zahlen pro Beitrag, tägliche Zahlen der Seite |
| `meta_page_list_comments`, `meta_page_reply_comment`, `meta_page_set_comment_hidden`, `meta_page_delete_comment` | Kommentare lesen, beantworten, verbergen und löschen |
| `meta_page_create_post`, `meta_page_publish_video`, `meta_page_publish_story` | Text, einen Link, Fotos, ein Reel, ein Video oder Stories veröffentlichen |
| `meta_page_update_post`, `meta_page_delete_post` | Den Text eines Beitrags ändern oder den Beitrag löschen |
| **Threads** | |
| `threads_list_accounts`, `threads_list_posts`, `threads_post_insights`, `threads_account_insights` | Follower, Beiträge, Zahlen pro Beitrag und des ganzen Kontos |
| `threads_list_replies`, `threads_reply_post`, `threads_set_reply_hidden` | Antworten auf deine Beiträge lesen, beantworten und verbergen |
| `threads_create_post`, `threads_delete_post` | Text, eine Linkkarte oder bis zu 20 Fotos und Videos veröffentlichen; einen Beitrag löschen |
| **TikTok** | |
| `tiktok_list_accounts`, `tiktok_list_posts` | Follower, öffentliche Beiträge mit ihren Zahlen |
| `tiktok_posting_options`, `tiktok_send_draft` | Was das Konto gerade veröffentlichen darf; ein Video oder Fotos als Entwurf an die TikTok-App schicken. Beiträge plant `channel_submit_plan` |
| **X** | |
| `x_list_accounts`, `x_list_posts`, `x_list_mentions`, `x_list_replies` | Follower, Beiträge mit ihren Zahlen, Erwähnungen, Antworten der letzten 7 Tage |
| `x_reply_post`, `x_set_reply_hidden`, `x_create_post` | Erwähnungen beantworten, Antworten verbergen, Text, Fotos oder ein Video veröffentlichen |
| **YouTube** | |
| `youtube_list_channels`, `youtube_list_recent_videos`, `youtube_top_videos` | Kanäle, Uploads, meistgesehene Videos |
| `youtube_channel_analytics`, `youtube_daily_overview`, `youtube_traffic_sources`, `youtube_demographics`, `youtube_geo_countries`, `youtube_devices`, `youtube_playback_locations`, `youtube_subscriber_status` | Berichte aus YouTube Analytics |
| `youtube_list_comments`, `youtube_reply_comment`, `youtube_set_comment_hidden` | Kommentare lesen, beantworten und verbergen |
| `youtube_upload_video` | Ein Video oder Short hochladen |
| **LinkedIn** | |
| `linkedin_page_list`, `linkedin_page_posts`, `linkedin_page_insights` | Unternehmensseiten, ihre Beiträge, tägliche Zahlen |
| `linkedin_page_list_comments`, `linkedin_page_reply_comment` | Kommentare lesen und beantworten |
| `linkedin_page_create_post`, `linkedin_profile_create_post` | Auf einer Unternehmensseite oder einem persönlichen Profil veröffentlichen |
| `linkedin_page_delete_post` | Einen Beitrag der Seite löschen |
| **Google Unternehmensprofil** | |
| `gbp_list_locations`, `gbp_location_details`, `gbp_daily_metrics`, `gbp_search_keywords`, `gbp_list_local_posts` | Standorte, Angaben im Profil, tägliche Zahlen, Suchanfragen, die das Profil gezeigt haben, Beiträge |
| `gbp_list_reviews`, `gbp_reply_review`, `gbp_delete_review_reply` | Rezensionen lesen und beantworten, eine Antwort zurücknehmen |
| `gbp_create_local_post`, `gbp_update_local_post`, `gbp_delete_local_post` | Einen Beitrag, eine Veranstaltung oder ein Angebot veröffentlichen, ändern und löschen |
| **Zahlen** | |
| `ga4_*` (16) | Google Analytics: beliebige Berichte, fertige für Traffic-Quellen, Landingpages, Ereignisse, Orte, Geräte und den Shop-Trichter sowie die Einrichtung der Property. Kann Schlüsselereignisse und benutzerdefinierte Dimensionen anlegen |
| `gsc_*` (9) | Search Console: wonach Leute suchen, ob Google eine Seite kennt, Sitemaps |
| `gtm_*` (2) | Tag Manager: veröffentlichte Tags, Trigger und Variablen. Nur lesen |
| `sheets_*` (3) | Google Sheets: Tabellenblätter, Werte, Zeilen unter einer Tabelle anfügen |
| **Werbung** | |
| `meta_list_*`, `meta_*_insights`, `meta_create_*`, `meta_update_*`, `meta_ads_search_targeting` (17) | Meta Ads: Konten, Kampagnen, Anzeigengruppen, Anzeigen und Creatives mit ihren Ergebnissen; anlegen und ändern |
| `ad_library_*` (3) | Öffentliche Anzeigen anderer Unternehmen in Metas Werbebibliothek |
| `google_ads_*` (15) | Google Ads: Ergebnisse, beliebige GAQL-Berichte, Suchkampagnen mit Keywords und responsiven Anzeigen |
| `linkedin_ads_*` (9) | LinkedIn Ads: Ergebnisse, Kampagnen und Anzeigengruppen mit ihrer Zielgruppe |
| `x_ads_*` (13) | X Ads: Ergebnisse, Reichweite, Kampagnen und Anzeigengruppen |
| `chatgpt_ads_*` (19) | ChatGPT Ads: Ergebnisse, Kampagnen, Anzeigengruppen und Anzeigen |
| **Websites und Shops** | |
| `wordpress_*` (18) | Beiträge, Seiten, Medien, Kategorien, Schlagwörter, Kommentare und Revisionen. Neue Texte sind Entwürfe |
| `shopify_*` (11) | Bestellungen mit den Besuchen, die zu ihnen führten, Produkte, Bestand, Kunden. Neue Produkte sind Entwürfe |
| `github_*` (4), `vercel_*` (4) | Dateien lesen und Änderungen als Pull Request vorschlagen; Deployments verfolgen und wiederholen |
| **Recherche** | |
| `voc_fetch_url`, `voc_search_reddit`, `pagespeed_analyze` | Der Text einer Webseite, Beiträge auf Reddit, wie schnell eine Seite lädt |
| **Für alle sozialen Netzwerke** | |
| `tern_publish_status` | Status eines Veröffentlichungsauftrags abfragen, der noch in Verarbeitung war |
| `media_create_upload`, `media_complete`, `media_list`, `media_get`, `media_delete` | Medienbibliothek. Direkter oder mehrteiliger Upload (multipart); PNG und WebP werden zu JPEG. Claude kann sich die Bilder ansehen. Dateien bleiben, bis ein Inhaber sie löscht, hier oder auf der Website unter „Dateien“, oder einige Tage nach dem letzten Beitrag, wenn der Server [so eingerichtet ist](#alte-dateien-löschen) |
| `media_create_image` | Lässt OpenAI ein Bild nach einer Beschreibung erstellen, auch nach Bildern aus der Bibliothek, und legt es in die Bibliothek. Nur mit einem [Schlüssel von OpenAI](docs/connections.de.md#bilder-mit-ki) |
| `channel_submit_plan` | Einen Beitrag planen; ein Inhaber gibt ihn unter `approveUrl` frei (oder der Workspace gibt automatisch frei). Per URL angegebene Bilder werden in die Medienbibliothek kopiert |
| `tern_schedule_list`, `tern_schedule_move`, `tern_schedule_cancel` | Auflisten, verschieben und stornieren. Ein geplanter Beitrag ändert sich erst, wenn ein Inhaber im Browser bestätigt |

## Sicherheitsmodell

- **Zwei Sicherungen bei öffentlichen Aktionen.** Jeder öffentliche Schreibvorgang (antworten, verbergen, veröffentlichen, löschen) braucht `confirm: true` im Tool-Aufruf. Geplante Beiträge warten zusätzlich darauf, dass ein **Inhaber** des Workspace (Rolle `owner`) sie in der Web-App freigibt, außer du schaltest die automatische Freigabe ein. Ohne automatische Freigabe können Mitglieder (Rolle `member`) Entwürfe erstellen und planen, aber nicht freigeben oder direkt veröffentlichen.
- **Anzeigen starten nie aus Versehen.** Tern legt Kampagnen, Anzeigengruppen und Anzeigen ausgeschaltet an, und nur für Inhaber des Workspace, auch bei automatischer Freigabe. Einschalten, Budgets ändern und Löschen braucht zusätzlich `confirm: true`. Ausschalten können Inhaber jederzeit ohne.
- **Websites bekommen Entwürfe.** Neue Beiträge, Seiten und Produkte sind Entwürfe. Um einen zu veröffentlichen oder etwas Veröffentlichtes zu ändern, braucht es einen Inhaber und `confirm: true`. Änderungen an einem Repository werden zu Pull Requests, die Tern nie zusammenführt.
- **KI-Bilder sind gekennzeichnet.** Tern merkt sich, welche Bilder es mit KI erstellen ließ, und zeigt das dem Inhaber, der einen Beitrag damit freigibt. Auf Instagram, Threads, TikTok und X setzt es die KI-Kennzeichnung des Netzwerks, außer du entscheidest dich dagegen. Die übrigen Netzwerke haben keine Kennzeichnung, die Tern setzen kann. Claude soll es dort in den Text schreiben, wenn das Bild als Foto durchgehen könnte.
- **Löschen können nur Inhaber.** Einen veröffentlichten Beitrag können nur Inhaber löschen, und Claude muss ihn vorher zeigen.
- **Inhaber geben frei, was sie sehen.** Wird ein Beitrag verschoben oder bearbeitet, während ein Inhaber seine Seite geöffnet hat, lehnt Tern die Freigabe ab und bittet darum, ihn noch einmal anzusehen. Per URL angegebene Bilder werden beim Planen kopiert und können sich nach der Freigabe nicht mehr ändern.
- **MCP-Authentifizierung.** OAuth 2.1 mit PKCE, Dynamic Client Registration und Tokens, die an die Ressource `/mcp` dieses Servers gebunden sind. Eine verbundene App kann nur den bei der Anmeldung gewählten Workspace nutzen, außer man erlaubt ihr alle eigenen. Refresh-Tokens rotieren; wird ein altes erneut verwendet, wird die gesamte Berechtigung widerrufen. Eine App, die sich registriert, der aber niemand zustimmt, wird nach 30 Tagen vergessen. Entfernt man jemanden aus einem Workspace oder ändert dessen Passwort, werden die zugehörigen Tokens widerrufen.
- **Tokens.** Mit AES-256-GCM verschlüsselt und nie protokolliert. Aufrufe an Meta enthalten `appsecret_proof`. Jede ID, die in die Adresse eines API-Aufrufs eingesetzt wird, prüft Tern vorher.
- **Medienlinks.** Upload- und Download-Links sind mit HMAC signiert und laufen ab. Download-Links für die Netzwerke gelten 24 Stunden, Links zum Ansehen 1 Stunde.
- **Web-App.** CSRF-Tokens plus Origin-Prüfung, HttpOnly-Cookies mit `SameSite=Lax` und eine CSP, die das Einbetten in Frames verhindert. Fehlgeschlagene Anmeldungen sind auf 10 pro Adresse und 20 pro Konto in 15 Minuten begrenzt.
- **Passkeys.** Tern speichert nur den öffentlichen Teil, mit dem sonst niemand etwas anfangen kann. Es prüft die Website, die Signatur und ob das Gerät seinen Besitzer erkannt hat, und nimmt jede Antwort nur einmal an. Deshalb braucht ein Passkey keinen zusätzlichen Code. Um einen hinzuzufügen, braucht man das Passwort und, wenn die Zwei-Faktor-Anmeldung an ist, einen Code; die Person bekommt eine E-Mail. Wird einer entfernt, werden die Browser abgemeldet, die ihn benutzt haben. Ein neues Passwort entfernt keine Passkeys. Die Anmeldeseite und die Seite, die einen Passkey erstellt, laden ein kleines Skript von Tern selbst, weil Browser Passkeys nur an Skripte herausgeben; andere hat die Web-App nicht.
- **Zwei-Faktor-Anmeldung.** Freiwillig für jede Person. Jeder Code gilt nur einmal. Nach 5 falschen in 15 Minuten oder 20 am Tag nimmt Tern keine weiteren an und warnt die Person per E-Mail. Ein Link für ein neues Passwort umgeht den Code nicht. Der Schlüssel für die App ist verschlüsselt, Ersatzcodes werden nur als Signaturen gespeichert. Verbundene KI-Apps werden nicht nach einem Code gefragt; ihnen hat jemand zugestimmt, der angemeldet war.
- **Datenordner.** `DATA_DIR` enthält die Datenbank und alle Medien. Tern sorgt bei jedem Start dafür, dass nur der Systembenutzer, unter dem es läuft, den Ordner öffnen kann.
- **Keine doppelten Beiträge.** Läuft ein Veröffentlichungsaufruf in einen Timeout, fragt Tern beim Netzwerk nach, ob der Beitrag erschienen ist, wo das möglich ist. Sonst sagt es, dass der Beitrag vielleicht schon online ist. Von selbst sendet es ihn nie noch einmal. Eine Veröffentlichung, die durch einen Neustart unterbrochen wird, gilt als fehlgeschlagen und wird nie automatisch wiederholt.
- **Keine verspäteten Beiträge.** Kann Tern einen Beitrag nicht innerhalb einer Stunde nach seinem Termin starten, etwa weil der Server aus war, wartet er wieder auf Freigabe, statt verspätet zu erscheinen.

## Tests

```bash
(cd server && npm test)
node --test plugin/tests/reel.test.mjs     # der Skill reel-editor; aus dem Repo-Ordner, auf einem Mac mit ffmpeg
```

Es gibt 671 Tests: Unit-Tests, einen Regressionstest für jeden nach einem Code-Review behobenen Fehler, Tests der Webseiten in allen drei Sprachen und End-to-End-Suiten, die den echten Server gegen Nachbildungen aller Netzwerke und Dienste laufen lassen. Die Nachbildungen lehnen ab, was die echten Netzwerke laut Dokumentation ablehnen. Die von Instagram erzwingt `appsecret_proof`, lehnt reine Reel-Metriken bei Feed-Beiträgen ab, erzwingt das 30-Tage-Fenster für Insights und die 100-Follower-Regel, lädt Medien-URLs beim Erstellen der Container herunter und führt Reels von IN_PROGRESS zu FINISHED. Die End-to-End-Suiten decken den OAuth-Ablauf ab (einschließlich wiederverwendeter Codes und Refresh-Tokens), außerdem das Verbinden jedes Netzwerks und Dienstes, jedes Lese-Tool, wer Anzeigen, Websites und veröffentlichte Beiträge ändern darf, Uploads (einschließlich multipart und PNG→JPEG), das Veröffentlichen in jedem Format, den Fall einer ungewissen Veröffentlichung, Freigaben mit CSRF, den Scheduler und das erneute Verbinden nach einem ungültig gewordenen Token.

## Auf Tern aufbauen

Ein anderes Projekt kann eigene Seiten, Tabellen und Regeln hinzufügen, ohne Terns Code zu ändern. Wie das geht, zeigt [Building on Tern](docs/extensions.md) (auf Englisch) mit einem vollständigen Beispiel.

## Logo

Tern hat zwei Zeichen. Der Haken, eine herabstoßende Seeschwalbe, die zugleich ein Häkchen ist, steht für die App. Der Gleitflug, eine Seeschwalbe von der Seite, steht für Berichte und Bilder. Beide liegen in `assets/`; Dateien mit der Endung `-dark` sind für dunkle Hintergründe. Gezeichnet werden sie in `server/src/web/brand.ts`. Führe nach einer Änderung in `server/` den Befehl `npm run assets` aus: Er aktualisiert die Dateien und die Berichte.

## Bekannte Einschränkungen

- **Noch nicht mit den echten Netzwerken getestet.** Dafür braucht es deine Entwickler-Apps. Der Code folgt der Dokumentation der Netzwerke, Stand Dezember 2026. Für eine erste Prüfung im Live-Betrieb, je Netzwerk: `tern_list_connections`, dann ein Lesezugriff, dann eine Veröffentlichung auf einem Testkonto.
- **Nur Facebook Login.** Das Instagram-Konto muss mit einer Facebook-Seite verknüpft sein. Instagram Login (ohne Seite) ist nicht implementiert; dort fehlen außerdem Business Discovery und `media_product_type`.
- **Stories haben keine Sticker.** Weder Instagram noch Facebook lässt andere Programme Umfragen, Links, Musik oder Erwähnungen in eine Story einfügen. Veröffentliche so ein Bild in der App.
- **Nicht unterstützt:** DMs, Hashtag-Suche, Beitragsketten und Umfragen auf X und Threads und Kommentare auf TikTok, die TikTok keiner App gibt. Bei LinkedIn und X Ads fügst du die Anzeigen selbst in deren Werbeanzeigenmanagern hinzu.
- **Reddit und die Werbebibliothek** hängen davon ab, dass Reddit deine App freigibt und Meta deine Identität bestätigt. Die Skills kommen damit zurecht, wenn sie fehlen.
- **Grenzen der Netzwerke:** keine Zahlen pro Beitrag bei LinkedIn und im Google Unternehmensprofil, keine lesbaren Daten aus persönlichen LinkedIn-Profilen, und Antworten auf X nur an Personen, die dich erwähnt oder zitiert haben.
- **`follower_count`.** Ottos Skills verwenden diese Kontometrik, sie taucht aber nicht mehr in Metas Metriktabelle auf. Tern reicht sie trotzdem weiter und führt sie unter `errors` auf, wenn Meta sie ablehnt.
- **Einheit von `ig_reels_avg_watch_time`.** Metas Referenz nennt keine Einheit. Tern gibt Millisekunden aus, wie Otto es bei echten Konten beobachtet hat.

## Lizenz

- **Alles außerhalb von `plugin/`** steht unter der [Functional Source License](LICENSE.md) (FSL-1.1-MIT). Du darfst Tern für jeden Zweck nutzen, ändern und weitergeben, außer um damit zu konkurrieren: Niemand sonst darf es als kommerzielles Produkt oder kommerziellen Dienst anbieten, der Tern ersetzt oder im Wesentlichen dasselbe tut. Jede Version gibt es zwei Jahre nach ihrer Veröffentlichung zusätzlich unter der MIT-Lizenz.
- **`plugin/`** steht unter der [MIT-Lizenz](plugin/LICENSE). Welche Skills von Otto übernommen und angepasst wurden, steht in [NOTICE](plugin/NOTICE).
- **Ältere Versionen** bis einschließlich Commit `904c717` wurden unter der MIT-Lizenz veröffentlicht und bleiben darunter.
