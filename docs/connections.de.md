# Verbindungen einrichten

[English](connections.md) | **Deutsch**

Tern spricht mit jedem Netzwerk über eine eigene App, die dir gehört. Deine Beiträge und Zahlen laufen also nie über einen fremden Dienst. Du legst jede App einmal im Entwicklerportal des Netzwerks an und trägst ihre Schlüssel in `server/.env` ein. Richte nur ein, was du brauchst: Ein Netzwerk ohne Schlüssel taucht in Tern nirgends auf.

Einige Dienste brauchen keine App. Bei ihnen fügt ein Inhaber auf der Workspace-Seite einen Schlüssel ein, und in `.env` kommt nichts.

**Soziale Netzwerke**

| Verbindung | Schlüssel in `.env` | Redirect-Adresse, die in die App gehört |
|---|---|---|
| [Instagram und Facebook-Seiten](#instagram-und-facebook-seiten) | `META_APP_ID`, `META_APP_SECRET` | `https://DEIN-HOST/connect/meta/callback` |
| [Threads](#threads) | `THREADS_APP_ID`, `THREADS_APP_SECRET` | `https://DEIN-HOST/connect/threads/callback` |
| [TikTok](#tiktok) | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `https://DEIN-HOST/connect/tiktok/callback` |
| [X](#x) | `X_CLIENT_ID`, `X_CLIENT_SECRET` | `https://DEIN-HOST/connect/x/callback` |
| [YouTube](#youtube) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://DEIN-HOST/connect/google/callback` |
| [Google Unternehmensprofil](#google-unternehmensprofil) | dieselben, dazu `GOOGLE_BUSINESS_PROFILE=true` | dieselbe |
| [LinkedIn-Profil](#linkedin) | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `https://DEIN-HOST/connect/linkedin/callback` |
| [LinkedIn-Unternehmensseite](#linkedin) | `LINKEDIN_PAGES_CLIENT_ID`, `LINKEDIN_PAGES_CLIENT_SECRET` | dieselbe |

**Zahlen, Werbung und Websites**

| Verbindung | Schlüssel in `.env` | Redirect-Adresse, die in die App gehört |
|---|---|---|
| [Google Analytics, Search Console, Tag Manager, Google Sheets](#google-analytics-search-console-tag-manager-und-sheets) | die Google-Schlüssel, dazu `GOOGLE_SERVICES` | `https://DEIN-HOST/connect/google/callback` |
| [Google Ads](#google-ads) | dieselben, mit `google_ads` in `GOOGLE_SERVICES` | dieselbe |
| [Meta Ads](#meta-ads-und-die-werbebibliothek) | die Meta-Schlüssel, dazu `META_ADS=true` | `https://DEIN-HOST/connect/meta/callback` |
| [LinkedIn Ads](#linkedin-ads) | `LINKEDIN_ADS_CLIENT_ID`, `LINKEDIN_ADS_CLIENT_SECRET` | `https://DEIN-HOST/connect/linkedin/callback` |
| [X Ads](#x-ads) | `X_ADS_CLIENT_ID`, `X_ADS_CLIENT_SECRET` | `https://DEIN-HOST/connect/x/callback` |
| [ChatGPT Ads](#chatgpt-ads), [WordPress](#wordpress), [Shopify](#shopify), [GitHub](#github-und-vercel), [Vercel](#github-und-vercel) | keine: Schlüssel auf der Workspace-Seite einfügen | keine |
| [Ladezeiten und Reddit](#ladezeiten-und-reddit) | `PAGESPEED_API_KEY`, `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` (alle optional) | keine; diese muss niemand verbinden |
| [Bilder mit KI](#bilder-mit-ki) | `OPENAI_IMAGE_KEY` | keine; das muss niemand verbinden |

`https://DEIN-HOST` ist der Wert von `PUBLIC_BASE_URL`, und die Adresse muss genau dazu passen. Starte Tern nach einer Änderung an `.env` neu (`sudo systemctl restart tern`). Öffne dann die Workspace-Seite und klicke neben dem Netzwerk oder Dienst auf **Verbinden**. Konten verbinden können nur Inhaber des Workspace.

Die Namen in den Portalen stehen hier auf Englisch. Die Portale ändern ihre Menüs oft; wenn ein Name nicht passt, nimm den ähnlichsten.

## Instagram und Facebook-Seiten

Beide nutzen dieselbe Meta-App. Metas Anleitungen: [eine App anlegen](https://developers.facebook.com/documentation/development/create-an-app), [der Use Case für Instagram](https://developers.facebook.com/documentation/development/create-an-app/instagram-use-case), [der Use Case für Seiten](https://developers.facebook.com/documentation/development/create-an-app/pages-use-case).

1. Lege unter <https://developers.facebook.com/apps> eine App an. Wähle im Schritt **Use cases** (Anwendungsfälle) den Filter **Content management** und setze ein Häkchen bei **Manage messaging and content on Instagram** und bei **Manage everything on your Page**. Brauchst du nur eines der beiden Netzwerke, reicht dessen Use Case.

   Du kannst später Use Cases hinzufügen, aber keinen entfernen. Was nicht zu deiner Auswahl passt, ist ausgegraut. Lass den Use Case für **Facebook Login** weg: Meta erlaubt ihn nicht zusammen mit dem für Seiten.
2. Wähle im Schritt **Business** dein Business-Portfolio oder verbinde später eines. Du brauchst es nur, um Konten von Personen außerhalb der App zu verbinden.
3. Öffne im Dashboard den Use Case für Instagram und wähle **API setup with Facebook Login**. Eine App kann nur eine der beiden Varianten haben, und mit der für Instagram Login funktioniert Tern nicht. Klicke bei Content Management auf **Add all required permissions**. Öffne dann **Permissions and features** und füge `instagram_manage_comments` und `instagram_manage_insights` hinzu.
4. Öffne den Use Case für Seiten und füge `pages_read_engagement`, `pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement` und `read_insights` hinzu.
5. Trag unter **Facebook Login for Business > Settings** bei **Valid OAuth Redirect URIs** die Adresse `https://DEIN-HOST/connect/meta/callback` ein.
6. Kopiere unter **App settings > Basic** die **App ID** und das **App secret** nach `META_APP_ID` und `META_APP_SECRET`.

Eine ältere App vom Typ **Business** mit dem Produkt **Facebook Login for Business** funktioniert auch.

Am Ende braucht die App alle Berechtigungen, die Tern anfordert:

- für Instagram: `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management`
- für Facebook-Seiten: `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement`, `read_insights`, `business_management`

Eine *Konfiguration* von Facebook Login for Business brauchst du nicht. Wenn du eine verwendest, trag ihre ID in `META_LOGIN_CONFIG_ID` ein und nimm die Instagram-Berechtigungen darin auf. Lege für Facebook-Seiten eine zweite Konfiguration an und trag ihre ID in `META_PAGES_LOGIN_CONFIG_ID` ein. Weglassen kannst du sie nur, wenn die erste beide Listen enthält.

Personen mit einer Rolle in der App (**App roles**: Admin, Developer oder Tester) können sich ohne App Review verbinden. Für deine eigenen Konten und die deines Teams reicht das. Um Konten von Personen außerhalb der App zu verbinden, brauchst du Business Verification und App Review, und die App muss veröffentlicht sein.

**Prüfe, ob andere deine Beiträge sehen.** Eine neue App ist im Modus **Development**, und was sie auf Facebook veröffentlicht, zeigt Meta nur Personen mit einer Rolle in der App. Veröffentliche einen Testbeitrag auf Facebook und sieh ihn dir an, ohne angemeldet zu sein. Ist er nicht da, veröffentliche die App: Wähle links im Menü **Publish**. Vorher will Meta einige Angaben, die du unter **App settings > Basic** einträgst: ein App-Icon (512 bis 1024 Pixel breit und hoch), die Adresse deiner Datenschutzerklärung und eine Adresse, unter der steht, wie man seine Daten löschen lassen kann. Bist du in der EU geschäftlich tätig, will Meta auch einen Kontakt für den Datenschutz. Bei Apps mit dem Use Case für Instagram verlangt Metas Anleitung außerdem ein verifiziertes Unternehmen.

Gut zu wissen:

- Setze beim Verbinden von Facebook ein Häkchen bei jeder Seite, die Tern nutzen soll, und lass die Häkchen bei früher gewählten Seiten stehen. Für abgewählte Seiten entzieht Facebook den Zugriff.
- Insights für Seiten zeigt Facebook erst ab 100 „Gefällt mir“-Angaben.
- Meta lädt deine Fotos und Videos von deinem Server herunter. `PUBLIC_BASE_URL` (oder `MEDIA_PUBLIC_BASE_URL`) muss deshalb aus dem Internet erreichbar sein.
- Instagram-Beiträge löschen kann Tern erst, wenn du es einschaltest. Gib dazu der App (und deiner Konfiguration, falls du eine verwendest) die Berechtigung `instagram_manage_contents`, setze `INSTAGRAM_DELETE_POSTS=true` und verbinde Instagram neu.

## Threads

Threads gehört zu Meta, braucht aber den Use Case **Threads**, und der hat eine eigene ID und ein eigenes Secret. Metas Anleitung: <https://developers.facebook.com/docs/threads/get-started>.

1. Lege unter <https://developers.facebook.com/apps> eine App an und wähle den Use Case **Access the Threads API**. Du kannst ihn auch der Meta-App hinzufügen, die du schon hast, falls er dort nicht ausgegraut ist.
2. Tern fragt nach diesen Berechtigungen, füge sie also dem Use Case hinzu: `threads_basic`, `threads_content_publish`, `threads_read_replies`, `threads_manage_replies`, `threads_manage_insights`, `threads_delete`.
3. Trag in den **Settings** des Use Case diese drei Adressen ein:
   - **Client OAuth Settings** (Valid OAuth Redirect URIs): `https://DEIN-HOST/connect/threads/callback`
   - **Deauthorize callback URL**: `https://DEIN-HOST/connect/threads/deauthorize`
   - **Data Deletion Requests URL**: `https://DEIN-HOST/connect/threads/delete`
4. Kopiere auf derselben Seite **Threads App ID** und **Threads App secret** nach `THREADS_APP_ID` und `THREADS_APP_SECRET`. Die App hat auch eine gewöhnliche App ID und ein App Secret; die funktionieren hier nicht.
5. Füge unter **App roles > Roles** jedes Threads-Konto, das du verbinden willst, als **Threads Tester** hinzu. Wem das Konto gehört, nimmt die Einladung danach in Threads an, unter **Website permissions** in den [Kontoeinstellungen](https://www.threads.com/settings/account).

Für deine eigenen Konten reicht das. Um Konten von Personen ohne Rolle in der App zu verbinden, muss Meta sie prüfen.

Gut zu wissen:

- Threads lädt deine Fotos und Videos von deinem Server herunter. `PUBLIC_BASE_URL` (oder `MEDIA_PUBLIC_BASE_URL`) muss deshalb aus dem Internet erreichbar sein.
- Eine Anmeldung gilt 60 Tage. Tern verlängert sie etwa einmal im Monat von selbst, sie bleibt also bestehen, solange der Server läuft.
- Eine App kann nur unter Beiträgen des verbundenen Kontos antworten.
- Entfernt jemand deine App in Threads, erfährt Tern über die zweite Adresse, dass die Anmeldung beendet ist. Verlangt jemand, dass seine Daten gelöscht werden, löscht Tern über die dritte Adresse die Anmeldung, den Namen und die Zahlen des Kontos und die Links zu seinen Beiträgen und sagt ab, was noch nicht veröffentlicht war.

## TikTok

1. Öffne unter <https://developers.tiktok.com> **Manage apps**, klick auf **Connect an app** und wähle die Plattform **Web** mit der Adresse deiner Website. TikToks Anleitung: <https://developers.tiktok.com/doc/getting-started-create-an-app/>.
2. Klick unter **Products** auf **Add products** und füge **Login Kit** und **Content Posting API** hinzu. Trag bei Login Kit `https://DEIN-HOST/connect/tiktok/callback` als **Redirect URI** ein und schalte in der Content Posting API **Direct Post** ein.
3. Klick unter **Scopes** auf **Add Scopes** und füge die hinzu, nach denen Tern fragt: `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`, `video.publish`, `video.upload`.
4. Bei Fotos will TikTok wissen, dass die Adresse, von der sie kommen, dir gehört. Klick auf **URL properties**, dann auf **Verify properties**, und bestätige die Domain von `PUBLIC_BASE_URL` (oder von `MEDIA_PUBLIC_BASE_URL`, falls gesetzt). Videos gehen auch ohne das: Tern lädt sie dann selbst hoch.
5. Kopiere **Client key** und **Client secret** nach `TIKTOK_CLIENT_KEY` und `TIKTOK_CLIENT_SECRET`.

**Was TikTok prüfen muss.** Es gibt zwei Schritte, und über beide entscheidet TikTok:

- **Die App selbst.** Bis TikTok sie geprüft hat, funktioniert sie nur in einer **Sandbox**: Leg sie mit dem Schalter neben dem Namen der App an und füge unter **Sandbox settings > Target users** bis zu 10 Konten hinzu. Für die Prüfung will TikTok eine öffentliche Website, die auf ihre Nutzungsbedingungen und ihre Datenschutzerklärung verlinkt, einen Text dazu, wofür die App jeden Scope braucht, und ein Video vom ganzen Weg von der Anmeldung bis zum Beitrag. Seine [Richtlinien](https://developers.tiktok.com/doc/app-review-guidelines/) lehnen Apps für den privaten Gebrauch ab. Ein Server nur für dein eigenes Team bleibt deshalb wahrscheinlich in der Sandbox.
- **Öffentliche Beiträge.** Bis TikTok die App zusätzlich [geprüft](https://developers.tiktok.com/application/content-posting-api) hat (Audit), sieht jeden Beitrag, den Tern veröffentlicht, nur das Konto selbst, das Konto muss in diesem Moment auf privat stehen, und nur 5 Personen können in 24 Stunden etwas veröffentlichen. Ist das Audit bestanden, setz `TIKTOK_AUDITED=true`: Erst dann bietet Tern die anderen Möglichkeiten an.

**Entwürfe brauchen kein Audit.** Tern schickt das Video in den Posteingang der TikTok-App. Dort ergänzt jemand den Text und TikToks eigene Sounds und veröffentlicht es. Ohne Audit ist das der bessere Weg.

Gut zu wissen:

- TikTok will, dass ein Mensch auswählt, wer einen Beitrag sieht, ob andere ihn kommentieren oder verwenden dürfen und ob er für etwas wirbt. Claude kann einen TikTok-Beitrag deshalb nie fertig einplanen, auch nicht mit automatischer Freigabe: Ein Inhaber trifft diese Wahl auf der Freigabeseite.
- Ein Konto kann über Apps wie Tern etwa 15 Beiträge am Tag veröffentlichen, und fünf Entwürfe können gleichzeitig warten. Wie lang ein Video sein darf, hängt vom Konto ab, höchstens 10 Minuten.
- TikTok gibt Apps die Aufrufe, Likes, Kommentare und Shares öffentlicher Beiträge, aber keine Wiedergabezeit und keine Kommentartexte. Die stehen in TikTok Studio.
- Eine Anmeldung gilt 180 Tage. Tern bittet TikTok rechtzeitig um eine neue, auch wenn niemand das Konto benutzt. Gibt TikTok keine, bekommen die Inhaber des Workspace eine Woche vor dem Ende eine E-Mail.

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

**Trennen:** Die Regeln von YouTube verlangen mehr als die anderer Netzwerke. Wenn jemand YouTube trennt, einen Workspace verlässt oder einen Workspace oder ein Konto mit einer Anmeldung bei YouTube löscht, widerruft Tern die Berechtigung bei Google und löscht, was es von YouTube gespeichert hat, zum Beispiel die Links zu veröffentlichten Videos. Google nimmt damit alles zurück, was dieses Google-Konto deinem Projekt erlaubt hat. Deshalb enden auch seine Anmeldungen bei Analytics, Search Console und den anderen Google-Diensten, in jedem Workspace, und müssen neu verbunden werden. Tern nennt vorher die Anmeldungen, die das betreffen kann. Ist Google nicht erreichbar, versucht Tern es 6 Tage lang jede Stunde erneut.

**Solange YouTube verbunden ist:** Einmal am Tag liest Tern den Kanal neu und sieht so, ob es die Berechtigung noch gibt und welche Videos noch da sind; Links zu gelöschten Videos verschwinden. Das kostet 1 Einheit pro Kanal und 1 pro 50 Videos. Nimmt jemand die Berechtigung in seinem Google-Konto zurück, steht das auf der Workspace-Seite. Wird innerhalb von 4 Wochen neu verbunden, geht nichts verloren; danach löscht Tern die Anmeldung und was es von YouTube gespeichert hat, denn YouTube erlaubt höchstens 30 Tage.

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

## Google Analytics, Search Console, Tag Manager und Sheets

Diese Dienste nutzen das Google-Cloud-Projekt und den OAuth-Client aus dem Abschnitt [YouTube](#youtube). Wenn du YouTube ausgelassen hast, folge dort den Schritten 1 bis 4, aber ohne die beiden YouTube-APIs.

1. Aktiviere unter **APIs & Services > Library** die APIs der Dienste, die du nutzen willst.
2. Trage diese Dienste in `GOOGLE_SERVICES` ein, getrennt durch Kommas.

   | Dienst | Name in `GOOGLE_SERVICES` | APIs |
   |---|---|---|
   | Google Analytics (GA4) | `google_analytics` | **Google Analytics Data API** und **Google Analytics Admin API** |
   | Search Console | `search_console` | **Google Search Console API**, dazu **Web Search Indexing API**, falls du Stellenanzeigen oder Livestreams veröffentlichst |
   | Tag Manager | `tag_manager` | **Tag Manager API** |
   | Google Sheets | `google_sheets` | **Google Sheets API** |
   | Google Ads | `google_ads` | **Google Ads API**, siehe [unten](#google-ads) |

   Zum Beispiel: `GOOGLE_SERVICES=google_analytics,search_console`
3. Starte Tern neu und verbinde jeden Dienst auf der Workspace-Seite. Jeder hat seine eigene Anmeldung, die nur nach dem fragt, was dieser Dienst braucht. Setze jedes Häkchen.

Gut zu wissen:

- Tern sieht die Properties, Websites und Container, die das Google-Konto öffnen kann. Im Tag Manager liest es nur.
- Google Sheets liefert keine Liste deiner Dateien: Gib Claude die Adresse der Tabelle. Tern kann sie lesen und unter einer Tabelle Zeilen anfügen, überschreibt aber nie etwas.
- **Wenn Google nicht erreichbar ist**, liegt es oft am DNS des Servers. Viele Router, Pi-holes und Werbeblocker sperren Adressen, in denen „analytics“, „ads“ oder „tag“ vorkommt. Tern braucht `analyticsdata.googleapis.com`, `analyticsadmin.googleapis.com`, `tagmanager.googleapis.com`, `googleads.googleapis.com` und `pagespeedonline.googleapis.com`.

## Google Ads

1. Aktiviere die **Google Ads API** im selben Projekt. Damit allein erreichst du nur Testkonten.
2. Klicke auf der Übersichtsseite der Google Ads API in der Cloud Console auf **Apply for access** und beantrage den Zugang **Explorer**. Er erlaubt 2.880 Vorgänge pro Tag mit echten Konten. Ein Developer Token ist nicht mehr nötig.
3. Ergänze `google_ads` in `GOOGLE_SERVICES`, starte Tern neu und verbinde Google Ads.

Konten unter einem Verwaltungskonto funktionieren ebenfalls. Anlegen kann Tern Suchkampagnen, lesen kann es alle Arten.

## Meta Ads und die Werbebibliothek

1. Füge der Meta-App, die du für Instagram nutzt, den Use Case **Create & manage ads with Marketing API** hinzu.
2. Tern fordert `ads_read`, `ads_management`, `pages_show_list`, `pages_read_engagement` und `business_management` an. Wenn du eine Konfiguration von Facebook Login for Business verwendest, lege eine mit diesen Berechtigungen an und trag ihre ID in `META_ADS_LOGIN_CONFIG_ID` ein.
3. Setze `META_ADS=true`, starte Tern neu und verbinde Meta Ads.

Gut zu wissen:

- Ohne App Review lässt Meta eine App nur für Personen Anzeigen anlegen, die Administrator der App und des Werbekontos sind.
- Die Anmeldung endet nach etwa 60 Tagen. Die Workspace-Seite zeigt, wann; danach muss ein Inhaber neu verbinden.
- Bei Anzeigen in der EU will Meta wissen, wer von der Anzeige profitiert und wer sie bezahlt. Trag beides als Standard in den Einstellungen des Werbekontos ein oder sag es Claude.
- **Werbebibliothek** (die öffentlichen Anzeigen anderer Unternehmen): Ihre API öffnet Meta nur für Personen, die unter <https://www.facebook.com/ID> ihre Identität bestätigt haben. Bis dahin antwortet Tern mit einem Link zur Website der Werbebibliothek. Sie zeigt alle Anzeigen, die in der EU und im Vereinigten Königreich liefen, und anderswo nur solche zu Politik und gesellschaftlichen Themen.

## LinkedIn Ads

1. Lege unter <https://www.linkedin.com/developers/apps> eine App an und beantrage das Produkt **Advertising API**. Die App für deine Unternehmensseite kannst du dafür nicht verwenden.
2. Trage auf dem Reiter **Auth** `https://DEIN-HOST/connect/linkedin/callback` bei den „Authorized redirect URLs“ ein.
3. In der ersten Stufe, „Development“, kann die App alle deine Werbekonten lesen, aber höchstens fünf ändern. Füge diese unter **Products > Advertising API > View Ad Accounts** hinzu.
4. Kopiere Client-ID und Secret nach `LINKEDIN_ADS_CLIENT_ID` und `LINKEDIN_ADS_CLIENT_SECRET`.

Tern legt Kampagnen und Anzeigengruppen an. Die Anzeigen selbst fügst du im Campaign Manager hinzu.

## X Ads

1. Lege unter <https://developer.x.com> eine zweite App an, mit denselben Einstellungen und derselben Callback-Adresse wie im Abschnitt [X](#x). Es muss eine eigene App sein: X behält pro Person und App nur eine Anmeldung, die andere Verbindung würde also enden.
2. Die App braucht Zugang zur X Ads API. Öffne in der Developer Console **API access > Manage** und ordne die App einem **Ads plan** zu. Ohne ihn beantwortet X jeden Aufruf mit dem Fehler 403.
3. Kopiere **OAuth 2.0 Client ID** und **Client Secret** nach `X_ADS_CLIENT_ID` und `X_ADS_CLIENT_SECRET`.
4. Verbinde dich mit dem X-Konto, das das Werbekonto im X Ads Manager öffnen kann.

Aus demselben Grund solltest du ein X-Konto nur in einem Workspace verbinden: Eine zweite Anmeldung beendet die erste. Tern legt Kampagnen und Anzeigengruppen an. Die beworbenen Beiträge und die Zielgruppe wählst du im X Ads Manager.

## ChatGPT Ads

Erstelle unter <https://ads.openai.com/settings> einen **Advertiser API key** und füge ihn auf der Workspace-Seite ein. Jeder Schlüssel gehört zu einem Werbekonto; für mehrere Konten verbindest du mehrere Schlüssel.

## WordPress

Die Website braucht HTTPS, und ihre REST API muss erreichbar sein (manche Sicherheits-Plugins sperren sie).

1. Öffne in WordPress **Benutzer > Profil** und lege ein **Anwendungspasswort** mit dem Namen Tern an. Die Rolle **Redakteur** reicht.
2. Trag auf der Workspace-Seite von Tern die Adresse der Website, den Benutzernamen und das Anwendungspasswort ein.

Tern kann dann, was dieser Benutzer darf. Neue Beiträge und Seiten sind Entwürfe.

## Shopify

1. Lege im [Shopify Dev Dashboard](https://dev.shopify.com/dashboard) eine App an, und zwar in der Organisation, zu der dein Shop gehört. Die Schlüssel funktionieren nur, wenn beide in derselben Organisation sind.
2. Gib ihr diese Zugriffsrechte (Access Scopes): `read_products`, `write_products`, `read_inventory`, `write_inventory`, `read_locations`, `read_orders`, `read_customers`.
3. Installiere die App in deinem Shop.
4. Trag auf der Workspace-Seite von Tern die Adresse des Shops (`mein-shop.myshopify.com`), die Client-ID und das Client Secret ein.

Shopify zeigt einer App nur die Bestellungen der letzten 60 Tage, außer es gewährt ihr den Scope `read_all_orders`. Namen und Adressen der Kunden lässt Tern weg.

## GitHub und Vercel

- **GitHub:** Erstelle ein [Fine-grained Token](https://github.com/settings/personal-access-tokens/new) für die Repositories deiner Website, mit Lese- und Schreibzugriff auf **Contents** und **Pull requests**, und füge es ein. Tern schlägt Änderungen als Pull Request vor und führt sie nie selbst zusammen.
- **Vercel:** Erstelle ein [Token](https://vercel.com/account/settings/tokens) für das Team, zu dem deine Website gehört, und füge es ein. Tern zeigt Deployments und kann eines noch einmal bauen.

Beide Tokens enden an dem Tag, den du beim Erstellen wählst.

## Ladezeiten und Reddit

Dafür braucht es kein Konto. Beides steht allen zur Verfügung, die dieses Tern nutzen.

- **PageSpeed** funktioniert ohne Schlüssel, bis Googles gemeinsames Limit erreicht ist. Für ein eigenes Limit aktivierst du in deinem Google-Cloud-Projekt die **PageSpeed Insights API**, erstellst unter **Credentials** einen **API key**, beschränkst ihn auf diese API und trägst ihn in `PAGESPEED_API_KEY` ein.
- Die Suche in **Reddit** gibt es nur mit `REDDIT_CLIENT_ID` und `REDDIT_CLIENT_SECRET`, aus einer App vom Typ „web app“ oder „script“ unter <https://www.reddit.com/prefs/apps>. Reddit gibt nur Apps Zugang, die es freigegeben hat, und ist bei neuen zurückhaltend geworden. Die Skills kommen ohne aus.

## Bilder mit KI

Mit einem Schlüssel von OpenAI kann Claude Bilder für Beiträge erstellen lassen, etwa einen Hintergrund, eine Szene oder eine Illustration. Ohne Schlüssel bietet Tern das nicht an.

**OpenAI berechnet jedes Bild.** Stand Dezember 2026 kostet ein Bild mit etwa einem Megapixel in der Qualität `low` rund 0,02 $, in `medium` 0,04 $, in `high` 0,05 $, in `xhigh` 0,09 $ und in `max` 0,21 $. Größere Bilder, zum Beispiel für Storys, kosten mehr. Auch Bilder, die als Vorlage mitgehen, werden berechnet.

1. Lege unter <https://platform.openai.com> ein eigenes **Projekt** für Tern an, lade Guthaben auf und setze ein **Ausgabenlimit** für das Projekt. Alle in deinen Workspaces können Bilder erstellen lassen, also ist es dieses Limit, das die Rechnung im Rahmen hält.
2. Erstelle in diesem Projekt einen **API key** und trage ihn in `OPENAI_IMAGE_KEY` ein. Der Name weicht mit Absicht vom üblichen ab, damit ein Schlüssel, den du für etwas anderes hast, das hier nicht einschaltet.
3. Antwortet OpenAI, dass deine Organisation verifiziert sein muss, hol das in den Einstellungen der Organisation nach.
4. Optional: `OPENAI_IMAGE_QUALITY` (Standard: `medium`) und `OPENAI_IMAGE_MODEL` (Standard: `gpt-image-2.6-flare`; `gpt-image-2.6-sunburst` ändert vorhandene Bilder genauer).

Was OpenAI bekommt: die Beschreibung, die Bilder aus der Bibliothek, die jemand als Vorlage ausgewählt hat, und eine Kennung für die Person, die OpenAI nicht zurückverfolgen kann. Ein Bild kann bis zu zwei Minuten brauchen. Tern speichert es genau so, wie es kommt, samt den Markierungen darin, die es als KI-Bild ausweisen. Ein Workspace kann drei Bilder gleichzeitig erstellen lassen.

**Die Kennzeichnung.** Realistische KI-Bilder ohne Kennzeichnung empfiehlt Instagram laut Presseberichten vom Dezember 2026 neuen Leuten nicht mehr. Deshalb kennzeichnet Tern Beiträge mit seinen eigenen KI-Bildern auf Instagram, Threads, TikTok und X von selbst. Ein Inhaber kann die Kennzeichnung auf der Seite zum Bearbeiten des Beitrags entfernen, etwa bei einer einfachen Zeichnung. Ist anderes Material mit KI entstanden, sag es Claude oder stell es dort ein.
