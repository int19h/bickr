-- Per-kind activity feeds read one event kind of one participant or one world,
-- newest first. The old (bot_id, created_at) and (world_id, created_at) indexes
-- made a Votes query walk every follow event of the scope before it found none.
CREATE INDEX bot_activity_events_bot_kind_recent ON bot_activity_events (bot_id, activity_type, created_at);
CREATE INDEX bot_activity_events_world_kind_recent ON bot_activity_events (world_id, activity_type, created_at);
-- The legacy follow feed hides a follow that already has an event. This lookup
-- needs the actor and the target. The target index alone grew with the number
-- of followers of a popular participant.
CREATE INDEX bot_activity_events_actor_target ON bot_activity_events (bot_id, activity_type, target_type, target_id, created_at);
