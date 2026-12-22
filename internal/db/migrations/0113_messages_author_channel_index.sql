-- A group conversation's send checks whether each other member has written
-- there yet (messages.checkUnheardGroupRate): a point lookup on
-- (channel_id, user_id), run while the conversation row is locked. Without a
-- matching index the planner walked messages_user_idx over every message the
-- silent member wrote in all channels (about 52 ms at 100,000 messages, 0.02 ms
-- with this index), and every other write to that conversation waited behind
-- it.
--
-- (user_id, channel_id) replaces messages_user_idx (user_id) instead of
-- joining it as a 14th index on the largest table: every lookup by author
-- alone (the inbox, the from: search filter, the account export, erasure,
-- member counts, the delete cascade of a user) uses it as a prefix, and the
-- point lookup uses both columns. Measured on 1.3 million messages, none of
-- those queries, the direct message list or the read state got slower; the
-- index is about 5 % larger than the one it replaces and inserts cost the
-- same. The new index is built before the old one goes, so no lookup is ever
-- without one. The migrator runs each file in a transaction, so this cannot be
-- CONCURRENTLY: building it takes about 0.5 s per million messages.
CREATE INDEX messages_user_channel_idx ON messages (user_id, channel_id);
DROP INDEX messages_user_idx;
