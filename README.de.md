# Tern: ein selbst gehosteter MCP-Server für Instagram-Marketing

[English](README.md) | **Deutsch**

Tern ist ein selbst gehosteter Ersatz für den gehosteten MCP-Connector von Otto, beschränkt auf Instagram. Es besteht aus zwei Teilen:

- **`server/`**: ein MCP-Server mit einer kleinen Web-App (TypeScript, Node 22.13+). Er liest deine Instagram-Beiträge, Insights und Kommentare, beantwortet und verbirgt Kommentare, veröffentlicht Bilder, Karussells und Reels, verwaltet eine Medienbibliothek und plant Beiträge, die ein Workspace-Inhaber im Browser freigibt. Mit der Instagram Graph API spricht er über Facebook Login.
- **`plugin/`**: ein Claude-Code-Plugin mit 36 Marketing-Skills (Wochenrückblick, Reel-Diagnose, Caption-Texter, Karussell-Designer, Posting-Plan und mehr). Sie stammen aus den MIT-lizenzierten Otto Content Skills und sind auf die Tools von Tern umgestellt.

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

Menü- und Schaltflächennamen stehen in dieser Anleitung auf Englisch, so wie sie im englischsprachigen Meta-Dashboard, in Claude und in der Web-App von Tern heißen. Die Web-App von Tern gibt es nur auf Englisch.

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

Trag in `.env` die Werte für `PUBLIC_BASE_URL`, `META_APP_ID` und `META_APP_SECRET` ein. Hinter einem Reverse Proxy setzt du zusätzlich `TRUST_PROXY=loopback` (oder die Adresse des Proxys). Lege dann deinen Login und einen Workspace an:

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

Öffne `https://DEIN-HOST`, melde dich an und klicke auf der Workspace-Seite auf **Connect Instagram**. Facebook fragt, welche Seiten und Instagram-Konten freigegeben werden sollen; lass alle Berechtigungen eingeschaltet. Danach listet die Workspace-Seite die Konten auf. Tokens werden verschlüsselt gespeichert. Tern verwendet das Seiten-Token, das nicht abläuft, solange du den Zugriff nicht widerrufst oder dein Facebook-Passwort änderst. Lehnt Meta später ein Token ab, markiert Tern die Verbindung, und die Tools antworten mit `reconnect_required` und dem Link, über den du sie wiederherstellst.

## 4. Claude verbinden

**Claude Code: nur der MCP-Server**

```bash
claude mcp add --transport http tern https://DEIN-HOST/mcp
```

Führe dann in Claude Code `/mcp` aus und wähle **Authenticate**. Ein Browserfenster öffnet sich: Melde dich bei Tern an, wähle den Workspace und klicke auf **Allow**.

**Claude Code: mit den Skills (Plugin)**

```bash
export TERN_MCP_URL=https://DEIN-HOST/mcp     # vor dem Start von Claude Code; Standard ist http://localhost:8787/mcp
```

In Claude Code:

```
/plugin marketplace add /pfad/zu/instagram-otto
/plugin install tern@tern
```

**claude.ai**: Settings → Connectors → Add custom connector → `https://DEIN-HOST/mcp`.

Eine verbundene App kannst du jederzeit auf der Workspace-Seite unter **Connect an AI client** widerrufen.

## Tools

| Tool | Was es tut |
|---|---|
| `tern_list_workspaces`, `tern_list_connections`, `tern_connect_link`, `tern_health` | Workspaces, Verbindungsstatus, Verbindungslink, Health-Check |
| `meta_page_list` | Facebook-Seiten mit den IDs ihrer Instagram-Konten |
| `meta_ig_list_media` | Beiträge mit Caption, Typ, Permalink, Zählern, Reel-Länge (`durationSec`) und Medienlinks |
| `meta_ig_media_insights` | Metriken pro Beitrag (bis zu 25 Beiträge). Nicht unterstützte Metriken werden pro Beitrag übersprungen; eine ungültige ID lässt nicht den ganzen Batch scheitern |
| `meta_ig_account_insights` | Tägliche oder Gesamtmetriken des Kontos. Zeiträume über 30 Tage werden automatisch aufgeteilt; das Enddatum ist exklusiv |
| `meta_ig_list_comments` | Kommentare mit Antworten |
| `meta_ig_business_discovery` | Öffentliche Kennzahlen und neueste Beiträge eines anderen Business- oder Creator-Kontos |
| `meta_ig_reply_comment`, `meta_ig_set_comment_hidden` | Öffentlich antworten oder verbergen; braucht `confirm: true` |
| `meta_ig_publish_image`, `meta_ig_publish_carousel`, `meta_ig_publish_reel` | Sofort veröffentlichen; braucht `confirm: true`; gibt den Permalink zurück |
| `tern_publish_status` | Status eines Veröffentlichungsauftrags abfragen, der noch in Verarbeitung war |
| `media_create_upload`, `media_complete`, `media_list`, `media_get` | Medienbibliothek. Direkter oder mehrteiliger Upload (multipart); PNG und WebP werden zu JPEG |
| `channel_submit_plan` | Einen Beitrag planen; ein Inhaber gibt ihn unter `approveUrl` frei (oder der Workspace gibt automatisch frei) |
| `tern_schedule_list`, `tern_schedule_move`, `tern_schedule_cancel` | Auflisten, verschieben und stornieren. Ein geplanter Beitrag ändert sich erst, wenn ein Inhaber im Browser bestätigt |

## Sicherheitsmodell

- **Zwei Sicherungen bei öffentlichen Aktionen.** Jeder öffentliche Schreibvorgang (antworten, verbergen, veröffentlichen) braucht `confirm: true` im Tool-Aufruf. Geplante Beiträge warten zusätzlich darauf, dass ein **Inhaber** des Workspace (Rolle `owner`) sie in der Web-App freigibt, außer du schaltest die automatische Freigabe ein. Mitglieder (Rolle `member`) können Entwürfe erstellen und planen, aber nicht freigeben.
- **MCP-Authentifizierung.** OAuth 2.1 mit PKCE, Dynamic Client Registration und Tokens, die an die Ressource `/mcp` dieses Servers gebunden sind. Refresh-Tokens rotieren; wird ein altes erneut verwendet, wird die gesamte Berechtigung widerrufen. Entfernt man jemanden aus einem Workspace oder ändert dessen Passwort, werden die zugehörigen Tokens widerrufen.
- **Meta-Tokens.** Mit AES-256-GCM verschlüsselt, nie protokolliert und mit `appsecret_proof` gesendet. Jede ID, die in einen Graph-API-Pfad eingesetzt wird, muss numerisch sein.
- **Medienlinks.** Upload- und Download-Links sind mit HMAC signiert und laufen ab. Download-Links für Meta gelten 24 Stunden, Links zum Ansehen 1 Stunde.
- **Web-App.** CSRF-Tokens plus Origin-Prüfung, HttpOnly-Cookies mit `SameSite=Lax` und eine CSP, die das Einbetten in Frames verhindert. Anmeldeversuche sind begrenzt (Rate Limiting).
- **Keine doppelten Beiträge.** Läuft ein Veröffentlichungsaufruf in einen Timeout, fragt Tern bei Instagram nach, ob der Beitrag erschienen ist, bevor es einen Fehler meldet. Eine Veröffentlichung, die durch einen Neustart unterbrochen wird, gilt als fehlgeschlagen und wird nie automatisch wiederholt.

## Tests

```bash
cd server && npm test
```

Es gibt 51 Tests: Unit-Tests und eine End-to-End-Suite, die den echten Server gegen eine nachgebildete Graph API laufen lässt. Die Nachbildung erzwingt `appsecret_proof`, lehnt reine Reel-Metriken bei Feed-Beiträgen ab, erzwingt das 30-Tage-Fenster für Insights und die 100-Follower-Regel, lädt Medien-URLs beim Erstellen der Container herunter und führt Reels von IN_PROGRESS zu FINISHED. Die Suite deckt den OAuth-Ablauf ab (einschließlich wiederverwendeter Codes und Refresh-Tokens), außerdem das Verbinden von Instagram, jedes Lese-Tool, Uploads (einschließlich multipart und PNG→JPEG), das Veröffentlichen in allen drei Formaten, den Fall einer ungewissen Veröffentlichung, Freigaben mit CSRF, den Scheduler und das erneute Verbinden nach einem ungültig gewordenen Token.

## Bekannte Einschränkungen

- **Noch nicht mit der echten Graph API getestet.** Dafür braucht es deine Meta-App. Der Code folgt Metas Dokumentation zu v27.0. Für eine erste Prüfung im Live-Betrieb: `tern_health`, dann ein Lesezugriff, dann eine Veröffentlichung auf einem Testkonto.
- **Nur Facebook Login.** Das Instagram-Konto muss mit einer Facebook-Seite verknüpft sein. Instagram Login (ohne Seite) ist nicht implementiert; dort fehlen außerdem Business Discovery und `media_product_type`.
- **Nicht unterstützt:** Stories, DMs und Hashtag-Suche. Facebook-Seiten, LinkedIn, YouTube, GA4, Search Console, Business Profile und Werbeanzeigen bleiben anderen Connectors überlassen; die Skills kommen damit zurecht, wenn sie fehlen.
- **`follower_count`.** Ottos Skills verwenden diese Kontometrik, sie taucht aber nicht mehr in Metas Metriktabelle auf. Tern reicht sie trotzdem weiter und führt sie unter `errors` auf, wenn Meta sie ablehnt.
- **Einheit von `ig_reels_avg_watch_time`.** Metas Referenz nennt keine Einheit. Tern gibt Millisekunden aus, wie Otto es bei echten Konten beobachtet hat.
