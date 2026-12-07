-- Position source availability, measured for one week from 03.12.2026.
-- Lives in the same D1 database as the cloud collector (tlv-flights).
-- Apply: npx wrangler d1 execute tlv-flights --remote --file=schema.sql   (from worker/)
--
-- No visitor data: no IP, no user agent, no callsign.

CREATE TABLE IF NOT EXISTS position_attempts (
    at_utc  TEXT NOT NULL,
    kind    TEXT NOT NULL,      -- probe (Cron, every 15 min) | live (a page asked)
    source  TEXT NOT NULL,      -- adsb.lol (adsb.fi until 07.12.2026)
    status  INTEGER NOT NULL,   -- HTTP status; 0 = no answer within 6 s
    ms      INTEGER NOT NULL,
    found   INTEGER             -- live only: 1 aircraft found, 0 not found, NULL no answer
);

-- Summary at the end of the week:
-- SELECT kind, source, count(*) AS n,
--        round(100.0 * avg(status = 200), 1) AS pct_ok,
--        sum(status = 429) AS n_429, sum(status = 403) AS n_403, sum(status = 0) AS n_timeout,
--        cast(avg(CASE WHEN status = 200 THEN ms END) AS int) AS avg_ms_ok
-- FROM position_attempts GROUP BY kind, source;
