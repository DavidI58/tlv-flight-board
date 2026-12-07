-- Same tables as collector/collector.py, so data and queries move between the two.
-- Apply: npx wrangler d1 execute tlv-flights --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id        INTEGER PRIMARY KEY,
    fetched_at_utc     TEXT NOT NULL,
    source_modified_utc TEXT,
    n_records          INTEGER NOT NULL,
    n_new_flights      INTEGER NOT NULL,
    n_changes          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS flights (
    flight_key   TEXT PRIMARY KEY,
    airline      TEXT NOT NULL,
    flight_no    TEXT NOT NULL,
    direction    TEXT NOT NULL,
    scheduled    TEXT NOT NULL,
    airline_name TEXT,
    place_iata   TEXT,
    city_en      TEXT,
    city_he      TEXT,
    country_en   TEXT,
    country_he   TEXT,
    estimated    TEXT,
    terminal     INTEGER,
    checkin      TEXT,
    checkin_zone TEXT,
    status_en    TEXT,
    status_he    TEXT,
    first_seen_utc TEXT NOT NULL,
    -- last_seen_utc / last_snapshot: the last snapshot in which this row was written,
    -- i.e. the last recorded change. Not the last time the flight was in the dataset.
    last_seen_utc  TEXT NOT NULL,
    first_snapshot INTEGER NOT NULL,
    last_snapshot  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS flight_states (
    flight_key   TEXT NOT NULL,
    snapshot_id  INTEGER NOT NULL REFERENCES snapshots(snapshot_id),
    observed_utc TEXT NOT NULL,
    estimated    TEXT,
    terminal     INTEGER,
    checkin      TEXT,
    checkin_zone TEXT,
    status_en    TEXT,
    status_he    TEXT,
    PRIMARY KEY (flight_key, snapshot_id)
);

CREATE INDEX IF NOT EXISTS ix_flights_sched ON flights(direction, scheduled);
CREATE INDEX IF NOT EXISTS ix_flights_airline ON flights(airline, flight_no);

-- Cloud only: one hash per line of the previous run. A line with a known hash is
-- unchanged and is not parsed, which keeps the Cron run within the CPU budget. One row.
CREATE TABLE IF NOT EXISTS collector_state (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    source_modified  TEXT,
    line_hashes      TEXT NOT NULL,
    updated_at_utc   TEXT NOT NULL
);

-- Delay history per arrival flight number, rebuilt once a day by the Cron (see STATS_SQL in
-- worker.js), read by the tracking page through GET /stats. Computed entirely inside D1.
-- Delay = last estimated time seen with status LANDED minus scheduled time (minutes), as
-- published by the Airports Authority. Cancelled flights are not delays; flights with no
-- LANDED status recorded are missing, not 0 (they count in n_expected only).
CREATE TABLE IF NOT EXISTS flight_stats (
    airline       TEXT NOT NULL,
    flight_no     TEXT NOT NULL,      -- without leading zeros
    n             INTEGER NOT NULL,   -- landings with a recorded delay
    n_expected    INTEGER NOT NULL,   -- landings that should have one (not cancelled)
    p25           INTEGER,
    p50           INTEGER,
    p75           INTEGER,
    pct_over_15   INTEGER,            -- % of n more than 15 minutes late
    first_day     TEXT,
    last_day      TEXT,
    computed_at   TEXT NOT NULL,
    pct_early_10  INTEGER,            -- % of n more than 10 minutes early   (added 07.12.2026)
    pct_over_30   INTEGER,            -- % of n more than 30 minutes late    (added 07.12.2026)
    PRIMARY KEY (airline, flight_no)
);
