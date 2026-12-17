-- Global change counter. Every change a client must see (subscription, entry,
-- read state) takes the next value; clients sync with "seq greater than mine".
CREATE TABLE counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
INSERT INTO counters (name, value) VALUES ('seq', 0);

-- Shared by all users; url is the normalized feed URL.
CREATE TABLE feeds (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  site_url TEXT,
  etag TEXT,
  last_modified TEXT,
  next_fetch_at INTEGER NOT NULL DEFAULT 0,
  interval_min INTEGER NOT NULL DEFAULT 60,
  error_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'gone', 'error')),
  last_error TEXT,
  last_fetched_at INTEGER
);
CREATE INDEX feeds_due ON feeds (status, next_fetch_at);

-- seq changes with anything the client shows (membership, feed title, status);
-- subscribed_seq only when the user (re)subscribes, which resends the feed's entries.
CREATE TABLE subscriptions (
  user_sub TEXT NOT NULL,
  feed_id INTEGER NOT NULL REFERENCES feeds (id),
  deleted INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL,
  subscribed_seq INTEGER NOT NULL,
  PRIMARY KEY (user_sub, feed_id)
);
CREATE INDEX subscriptions_user_seq ON subscriptions (user_sub, seq);
CREATE INDEX subscriptions_feed ON subscriptions (feed_id, deleted);

CREATE TABLE entries (
  id INTEGER PRIMARY KEY,
  feed_id INTEGER NOT NULL REFERENCES feeds (id),
  guid TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  author TEXT,
  published_at INTEGER,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE (feed_id, guid)
);
CREATE INDEX entries_feed_seq ON entries (feed_id, seq);
CREATE INDEX entries_created ON entries (created_at);

-- Last-writer-wins register per user and entry: the op with the largest
-- (t, device, n) wins. No row means unread.
CREATE TABLE reads (
  user_sub TEXT NOT NULL,
  entry_id INTEGER NOT NULL REFERENCES entries (id) ON DELETE CASCADE,
  read INTEGER NOT NULL,
  t INTEGER NOT NULL,
  device TEXT NOT NULL,
  n INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (user_sub, entry_id)
);
CREATE INDEX reads_user_seq ON reads (user_sub, seq);
