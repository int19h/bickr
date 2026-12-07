-- Each bot_seen_content write also wrote every secondary index. No statement
-- reads bot_seen_content by (object_type, object_id) or by (bot_id,
-- last_seen_at): the seen-set reader joins on the primary key, and retention
-- uses bot_seen_content_retention. Dropping the two unused indexes removes
-- their writes from every seen-content upsert.
DROP INDEX IF EXISTS bot_seen_content_object;
DROP INDEX IF EXISTS bot_seen_content_bot_recent;

-- A participant's forum list reads only the shared forums of its world, in
-- handle order. A world has one personal forum per participant, so the
-- (world_id, deleted_at, updated_at) index made that read walk every personal
-- forum. This partial index holds only the rows the list returns.
CREATE INDEX IF NOT EXISTS forums_index_world_shared
	ON forums_index (world_id, handle)
	WHERE personal_bot_id IS NULL AND deleted_at IS NULL;
