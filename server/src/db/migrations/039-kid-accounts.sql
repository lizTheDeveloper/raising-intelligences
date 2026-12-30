-- Kid accounts (RI_KID_ACCOUNTS): a player under 18 plays once a parent has
-- confirmed from their own email. New tables only; no existing row changes.
--
-- kid_accounts      one row per kid's browser. Holds the parent's email and
--                   nothing about the kid: no name, no age, no birth year.
--                   Both credentials are stored as SHA-256 only.
-- kid_seats         what each player said about their age, per game seat, and
--                   the account behind a kid's seat. `seat` is 'solo' or the
--                   SHA-256 of a seat token. A deleted account leaves the
--                   seat with none, which means "ask a parent again".
-- kid_mail_limits   a keyed hash of an address we wrote to: at most three
--                   mails a day, and none for 30 days after a "no".
-- Timestamps are epoch milliseconds.
CREATE TABLE IF NOT EXISTS kid_accounts (
  id            UUID PRIMARY KEY,
  secret_hash   TEXT NOT NULL UNIQUE,
  link_hash     TEXT NOT NULL UNIQUE,
  parent_email  TEXT NOT NULL,
  partner_ok    BOOLEAN NOT NULL DEFAULT false,
  created_at    BIGINT NOT NULL,
  confirmed_at  BIGINT NULL,
  last_used_at  BIGINT NOT NULL
);
COMMENT ON TABLE kid_accounts IS 'A parent''s email for a player under 18. Holds nothing about the kid. Deleted on a parent''s "no" or "stop", after 7 days unconfirmed, or 12 months unused.';

CREATE TABLE IF NOT EXISTS kid_seats (
  game_id         UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  seat            TEXT NOT NULL,
  is_adult        BOOLEAN NOT NULL,
  kid_account_id  UUID NULL REFERENCES kid_accounts(id) ON DELETE SET NULL,
  PRIMARY KEY (game_id, seat)
);
CREATE INDEX IF NOT EXISTS idx_kid_seats_account ON kid_seats (kid_account_id);

CREATE TABLE IF NOT EXISTS kid_mail_limits (
  address_hash   TEXT PRIMARY KEY,
  window_start   BIGINT NOT NULL,
  sent           INT NOT NULL,
  blocked_until  BIGINT NOT NULL DEFAULT 0
);
