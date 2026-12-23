# Verbindungen einrichten

[English](connections.md) | **Deutsch**

Tern spricht mit jedem Netzwerk über eine eigene App, die dir gehört. Deine Beiträge und Zahlen laufen also nie über einen fremden Dienst. Du legst jede App einmal im Entwicklerportal des Netzwerks an und trägst ihre Schlüssel in `server/.env` ein. Richte nur ein, was du brauchst: Ein Netzwerk ohne Schlüssel taucht in Tern nirgends auf.

| Verbindung | Schlüssel in `.env` | Redirect-Adresse, die in die App gehört |
|---|---|---|
| [Instagram und Facebook-Seiten](#instagram-und-facebook-seiten) | `META_APP_ID`, `META_APP_SECRET` | `https://DEIN-HOST/connect/meta/callback` |
| [X](#x) | `X_CLIENT_ID`, `X_CLIENT_SECRET` | `https://DEIN-HOST/connect/x/callback` |
| [YouTube](#youtube) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://DEIN-HOST/connect/google/callback` |
| [Google Unternehmensprofil](#google-unternehmensprofil) | dieselben, dazu `GOOGLE_BUSINESS_PROFILE=true` | dieselbe |
| [LinkedIn-Profil](#linkedin) | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `https://DEIN-HOST/connect/linkedin/callback` |
| [LinkedIn-Unternehmensseite](#linkedin) | `LINKEDIN_PAGES_CLIENT_ID`, `LINKEDIN_PAGES_CLIENT_SECRET` | dieselbe |

`https://DEIN-HOST` ist der Wert von `PUBLIC_BASE_URL`, und die Adresse muss genau dazu passen. Starte Tern nach einer Änderung an `.env` neu (`sudo systemctl restart tern`). Öffne dann die Workspace-Seite und klicke neben dem Netzwerk auf **Verbinden**. Konten verbinden können nur Inhaber des Workspace.

Die Namen in den Portalen stehen hier auf Englisch. Die Portale ändern ihre Menüs oft; wenn ein Name nicht passt, nimm den ähnlichsten.

## Instagram und Facebook-Seiten

Beide nutzen dieselbe Meta-App. Metas Anleitung: <https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login>.

1. Lege unter <https://developers.facebook.com/apps> eine **Business**-App an und füge das Produkt **Facebook Login for Business** hinzu.
2. Trage in den Einstellungen von Facebook Login unter **Valid OAuth Redirect URIs** die Adresse `https://DEIN-HOST/connect/meta/callback` ein.
3. Tern fordert diese Berechtigungen an:
   - für Instagram: `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management`
   - für Facebook-Seiten: `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement`, `read_insights`, `business_management`

   Wenn du eine *Konfiguration* von Facebook Login for Business verwendest, trag ihre ID in `META_LOGIN_CONFIG_ID` ein und nimm die Instagram-Berechtigungen darin auf. Lege für Facebook-Seiten eine zweite Konfiguration an und trag ihre ID in `META_PAGES_LOGIN_CONFIG_ID` ein. Weglassen kannst du sie nur, wenn die erste beide Listen enthält.
4. Kopiere **App ID** und **App Secret** unter App settings > Basic.

Personen mit einer Rolle in der App (**App roles**: Admin, Developer oder Tester) können sich ohne App Review verbinden. Für deine eigenen Konten und die deines Teams reicht das. App Review und Business Verification brauchst du nur, um Konten von Personen außerhalb der App zu verbinden.

**Prüfe, ob andere deine Beiträge sehen.** Manche Apps haben im Dashboard einen Schalter zwischen **Development** und **Live**. Was eine App im Modus Development veröffentlicht, zeigt Meta nur Personen mit einer Rolle in der App. Veröffentliche einen Testbeitrag auf Facebook und sieh ihn dir an, ohne angemeldet zu sein. Ist er nicht da, stell die App auf Live.

Gut zu wissen:

- Setze beim Verbinden von Facebook ein Häkchen bei jeder Seite, die Tern nutzen soll, und lass die Häkchen bei früher gewählten Seiten stehen. Für abgewählte Seiten entzieht Facebook den Zugriff.
- Insights für Seiten zeigt Facebook erst ab 100 „Gefällt mir“-Angaben.
- Meta lädt deine Fotos und Videos von deinem Server herunter. `PUBLIC_BASE_URL` (oder `MEDIA_PUBLIC_BASE_URL`) muss deshalb aus dem Internet erreichbar sein.

## X

**X verlangt Geld für seine API.** Du kaufst Guthaben in der Developer Console, und jeder Beitrag, den du sendest oder liest, kostet etwas. Stand Dezember 2026: 0,015 $ für einen Beitrag, 0,20 $ für einen Beitrag mit Link, 0,005 $ für jeden gelesenen Beitrag (0,001 $ für eigene). Setze in der Console ein Ausgabenlimit.

1. Lege unter <https://developer.x.com> ein Projekt und eine App an und kaufe Guthaben.
2. Wähle in den **User authentication settings** der App als Berechtigung **Read and write** und als Typ **Web App, Automated App or Bot**. Trag `https://DEIN-HOST/connect/x/callback` als Callback-Adresse und deine Website als Website-URL ein.
3. Kopiere **OAuth 2.0 Client ID** und **Client Secret** nach `X_CLIENT_ID` und `X_CLIENT_SECRET`. API Key und Bearer Token sind etwas anderes; Tern braucht sie nicht.

Gut zu wissen: X lässt Apps nur auf Beiträge antworten, deren Verfasser dein Konto erwähnt oder zitiert hat. Die Suche nach Antworten reicht 7 Tage zurück.

## YouTube

1. Lege unter <https://console.cloud.google.com> ein Projekt an. Aktiviere unter **APIs & Services > Library** die **YouTube Data API v3** und die **YouTube Analytics API**.
2. Richte den **OAuth consent screen** ein. Wenn alle, die sich verbinden, ein Konto in deinem eigenen Google Workspace haben, wähle **Internal** und überspringe den nächsten Schritt. Sonst wähle **External**.
3. **Veröffentliche die App** („In production“). Solange sie im Status „Testing“ ist, endet jede Anmeldung nach 7 Tagen, und nur eingetragene Testnutzer können sich verbinden. Für dein eigenes Team musst du die App nicht prüfen lassen: Google warnt dann bei der Anmeldung, dass es die App nicht überprüft hat, und du kannst von dort aus fortfahren.
4. Lege unter **Credentials** eine **OAuth client ID** vom Typ **Web application** an, mit `https://DEIN-HOST/connect/google/callback` als „Authorized redirect URI“. Kopiere Client-ID und Secret nach `GOOGLE_CLIENT_ID` und `GOOGLE_CLIENT_SECRET`.

Wähle beim Verbinden das Google-Konto, dann den Kanal, und setze jedes Häkchen.

Gut zu wissen: Google gibt einem Projekt pro Tag 10.000 Einheiten zum Lesen und 100 Uploads. Die Zahlen hinken 2 bis 3 Tage hinterher.

## Google Unternehmensprofil

Diese APIs öffnet Google nur für Projekte, die es freigegeben hat, und das kann dauern. YouTube funktioniert auch ohne.

1. Beantrage den Zugang: Folge <https://developers.google.com/my-business/content/prereqs> und sende das Formular „Application for Basic API Access“ für das Projekt ab, das du für YouTube nutzt. Dein Profil muss bestätigt und seit mindestens 60 Tagen aktiv sein, und dein Unternehmen braucht eine Website.
2. Aktiviere nach der Freigabe diese APIs im Projekt: **Google My Business API**, **My Business Account Management API**, **My Business Business Information API** und **Business Profile Performance API**. Die erste erscheint erst nach der Freigabe.
3. Setze in `.env` `GOOGLE_BUSINESS_PROFILE=true`, zusätzlich zu Client-ID und Secret aus dem Abschnitt [YouTube](#youtube).

Gut zu wissen: Google verbietet automatische Antworten auf Rezensionen. Tern sendet eine Antwort erst, wenn du genau diesem Text zugestimmt hast.

## LinkedIn

Ein persönliches Profil und eine Unternehmensseite brauchen zwei getrennte Apps, denn Zugang zu Unternehmensseiten gibt LinkedIn nur einer App ohne andere Produkte. Lege beide unter <https://www.linkedin.com/developers/apps> an.

**Persönliches Profil** (nur veröffentlichen: LinkedIn lässt keine App die Beiträge, Kommentare oder Zahlen einer Person lesen)

1. Lege eine App an und füge die Produkte **Share on LinkedIn** und **Sign In with LinkedIn using OpenID Connect** hinzu.
2. Trage auf dem Reiter **Auth** `https://DEIN-HOST/connect/linkedin/callback` bei den „Authorized redirect URLs“ ein.
3. Kopiere Client-ID und Secret nach `LINKEDIN_CLIENT_ID` und `LINKEDIN_CLIENT_SECRET`.

**Unternehmensseite**

1. Lege eine zweite App an und beantrage nur das Produkt **Community Management API**. LinkedIn prüft den Antrag. Die erste Stufe, „Development“, erlaubt 500 Aufrufe pro Tag für die App und 100 pro Person.
2. Trage auf dem Reiter **Auth** dieselbe Redirect-Adresse ein.
3. Kopiere Client-ID und Secret nach `LINKEDIN_PAGES_CLIENT_ID` und `LINKEDIN_PAGES_CLIENT_SECRET`.
4. Wer die Seite verbindet, muss einer ihrer Administratoren sein (Super Admin).

Gut zu wissen: Anmeldungen bei LinkedIn enden nach 60 Tagen. Die Workspace-Seite und die Tools zeigen, wann; danach muss ein Inhaber neu verbinden. LinkedIn schaltet alte API-Versionen ab. Wenn es Aufrufe ablehnt, stell mit `LINKEDIN_VERSION` eine neuere ein (zum Beispiel `202611`).
