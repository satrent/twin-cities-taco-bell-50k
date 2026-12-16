// The registrations table as first released. The live database was created with it, so the tests
// start from it too: newer code has to work after upgrading it.
export const FIRST_SCHEMA = `
  CREATE TABLE IF NOT EXISTS registrations (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    code              TEXT NOT NULL UNIQUE,
    year              INTEGER NOT NULL,
    first_name        TEXT NOT NULL,
    last_name         TEXT NOT NULL,
    email             TEXT NOT NULL COLLATE NOCASE,
    phone             TEXT NOT NULL,
    hometown          TEXT NOT NULL DEFAULT '',
    category          TEXT NOT NULL,
    shirt_size        TEXT NOT NULL,
    diet              TEXT NOT NULL,
    runner_notes      TEXT NOT NULL DEFAULT '',
    emergency_name    TEXT NOT NULL,
    emergency_phone   TEXT NOT NULL,
    waiver_signature  TEXT NOT NULL,
    waiver_signed_at  TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('registered', 'waitlist', 'cancelled')),
    paid              INTEGER NOT NULL DEFAULT 0,
    packet_picked_up  INTEGER NOT NULL DEFAULT 0,
    finished          INTEGER NOT NULL DEFAULT 0,
    bib               TEXT NOT NULL DEFAULT '',
    admin_notes       TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL,
    UNIQUE (year, email)
  );
`;
