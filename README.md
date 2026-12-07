# מתי היא נוחתת?

לוח נחיתות והמראות של נתב"ג. הלוח מבוסס על [מאגר הטיסות הפתוח של רשות שדות התעופה](https://data.gov.il/he/datasets/airport_authority/flydata), ולצדו מיקום חי של המטוס מרשתות ADS-B קהילתיות ([adsb.lol](https://adsb.lol), רישיון ODbL). ההיסטוריה נאספת בענן ומשמשת לפסקת "איך הטיסה הזו מתנהגת בדרך כלל".

| חלק | קובץ | איפה רץ |
|---|---|---|
| הלוח | `index.html` | GitHub Pages. קורא ישירות ל-data.gov.il, שמאשר קריאות מכל אתר. |
| עמוד מעקב לטיסה אחת | `flight.html`, `flight.js` | GitHub Pages, עם `shared.js` המשותף ללוח. |
| מיקום חי | `worker/worker.js` | Cloudflare Worker. מקורות המיקום לא מאשרים קריאות מדפדפן (CORS), ולכן הדף לא יכול לקרוא להם ישירות. |
| היסטוריה | `cloud-collector/` | Cloudflare Worker עם Cron כל 15 דקות, שכותב ל-Cloudflare D1. |
| היסטוריה (ישן) | `collector/collector.py` | המחשב המקומי. המשימה ב-Task Scheduler מנוטרלת מאז 07.12.2026. הנתונים שנאספו יובאו ל-D1, והקובץ ב-`%LOCALAPPDATA%\tlv-flight-board` נשאר כגיבוי. להפעלה מחדש: `Enable-ScheduledTask "TLV flight collector"`. |

## הפעלה

הסדר חשוב, כי כל שלב צריך את הכתובת שמתקבלת בשלב שלפניו.

1. **GitHub Pages.** פותחים repository ציבורי בשם `tlv-flight-board` ודוחפים אליו את התיקייה. אחר כך נכנסים ל-Settings, משם ל-Pages, ובוחרים Deploy from a branch עם `main` ו-`/ (root)`. אחרי דקה-שתיים הלוח זמין בכתובת `https://<user>.github.io/tlv-flight-board/`, וכבר עובד בלי מיקום חי.
2. **חשבון OpenSky (מומלץ).** נרשמים ב-opensky-network.org, ובעמוד Account יוצרים API client. זה נותן `client_id` ו-`client_secret`. בלי חשבון, ה-Worker קורא כמשתמש אנונימי, עם 400 credits ביום שמתחלקים עם כל מי שיוצא לאינטרנט מאותה כתובת של Cloudflare.
3. **Cloudflare Worker.**
   - ב-dash.cloudflare.com נכנסים ל-Workers & Pages, לוחצים Create, ובוחרים Start with Hello World.
   - נותנים שם, למשל `tlv-flight-position`, ולוחצים Deploy.
   - נכנסים ל-Edit code, מחליפים את כל הקוד בתוכן של `worker/worker.js`, ולוחצים Deploy.
   - ב-Settings, תחת Variables and Secrets, מוסיפים:
     - `ALLOWED_ORIGINS` מסוג Text, עם הערך `https://<user>.github.io`, בלי נתיב ובלי `/` בסוף.
     - `OPENSKY_CLIENT_ID` ו-`OPENSKY_CLIENT_SECRET` מסוג Secret, אם נפתח חשבון בשלב 2.
   - בדיקה: `https://tlv-flight-position.<subdomain>.workers.dev/health` צריך להחזיר `"ok": true`. אם הוגדרו פרטי החשבון, הוא מחזיר גם `"has_credentials": true`.
4. **חיבור הלוח ל-Worker.** ב-`index.html` מעדכנים את `POSITION_API` לכתובת ה-Worker, ואז עושים commit ו-push. אחרי שהשינוי עולה ל-Pages, בשורות של נחיתות קרובות מופיע הכפתור "איפה המטוס?".

## מה כדאי לדעת

**המיקום לא תמיד זמין.** הוא תלוי באות הקריאה שהמטוס משדר. אצל אל על, ישראייר, ארקיע ורוב החברות הוותיקות, אות הקריאה הוא קוד ICAO של החברה ואחריו מספר הטיסה, למשל `ELY324` עבור LY 324. אצל Wizz ואצל חלק מהחברות האחרות, אות הקריאה בנוי מאותיות ומספרים בלי קשר למספר הטיסה, למשל `WZZ32FW`, ולכן אצלן לא יוצג מיקום. חברות שלא בטוח מה הקוד שלהן הושארו מחוץ לטבלה `ICAO` ב-`index.html`.

**עלות וקצב רענון.** כל snapshot גלובלי של OpenSky עולה 4 credits. ה-Worker משתמש באותו snapshot במשך 90 שניות, כך שכל הצופים חולקים קריאה אחת, וזה מגיע לכל היותר ל-960 קריאות ביום. כשהמכסה נגמרת, הלוח ממשיך לעבוד ורק המיקום נעלם. את משך השימוש ב-snapshot קובעים במשתנה `CACHE_SECONDS`.

**מה המרחק אומר ומה לא.** המרחק לנתב"ג הוא קו ישר. זמן הנחיתה הרשמי הוא זה שבלוח, שמגיע מרשות שדות התעופה.

**תנאי שימוש.** OpenSky מיועד לשימוש לא מסחרי ולמחקר, וכדאי לקרוא את תנאי השימוש שלו לפני שימוש אחר.

**עדכון קוד באתר.** GitHub Pages שומר קבצים ב-cache עד 10 דקות. כדי שדף חדש לא ייטען עם קוד ישן, הקבצים `shared.js`, `flight.js` ו-`theme.css` נטענים עם מספר גרסה (`shared.js?v=...`). בכל שינוי באחד מהם מעדכנים את המספר בדפים שטוענים אותו (`index.html`, `flight.html`, `about.html`).

**שדות המוצא.** עמוד המעקב מתחיל לחפש את המטוס רק זמן קצר לפני ההמראה המשוערת, לפי המרחק משדה המוצא (`airports.js`, מ-[OurAirports](https://ourairports.com/data/), נחלת הכלל). שדה חדש שלא בקובץ מקבל חלון של 14 שעות, כך שקובץ ישן לא שובר כלום. לעדכון: `tools/build_airports.py` (ההוראות בראש הקובץ).

## היסטוריה

```bash
python collector/collector.py report
python collector/collector.py history "LY 324"
```

### איסוף בענן

`cloud-collector/` הוא הגרסה של ה-collector שרצה ב-Cloudflare, בלי תלות במחשב המקומי. זה Worker עם Cron כל 15 דקות, שכותב ל-Cloudflare D1 באותה סכמה כמו `collector.py`. הנימוקים לתכנון (מגבלת CPU, מכסת כתיבות) נמצאים ב-`docs/phase-1-goals.md`.

| פעולה | פקודה (מתוך `cloud-collector/`) |
|---|---|
| יצירת המסד (פעם אחת) | `npx wrangler d1 create tlv-flights`, ואז את ה-`database_id` ל-`wrangler.toml` |
| יצירת הטבלאות | `npx wrangler d1 execute tlv-flights --remote --file=schema.sql` |
| פריסה | `npx wrangler deploy` |
| בדיקת תקינות | `https://tlv-flight-collector.<subdomain>.workers.dev/health`: `ok: true` אם היה snapshot ב-35 הדקות האחרונות |
| שאילתה | `npx wrangler d1 execute tlv-flights --remote --command "SELECT count(*) FROM flights"` |
| השוואה ל-collector המקומי | `npx wrangler d1 export tlv-flights --remote --output=d1.sql` ואז `python compare.py d1.sql` |

ב-PowerShell, אם `npx` נחסם בגלל מדיניות ההרצה, משתמשים ב-`npx.cmd`.
