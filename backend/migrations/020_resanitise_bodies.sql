-- Cached HTML bodies written before 1.7.0 went through a sanitiser that could be
-- made to emit an event handler (sync/sanitise.ts has the detail). The output is
-- only as safe as the code that wrote it, so none of it is kept: each body is
-- fetched and cleaned again the next time its message is opened. Text-only
-- bodies are untouched, and search text lives elsewhere (009).
UPDATE messages m
   SET body_cached_at = NULL
  FROM message_bodies b
 WHERE b.message_id = m.id AND b.body_html IS NOT NULL;

DELETE FROM message_bodies WHERE body_html IS NOT NULL;
