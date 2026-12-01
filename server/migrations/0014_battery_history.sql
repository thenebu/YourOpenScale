-- Battery level per reading (as reported in the session that uploaded it) and a
-- per-session battery log for discharge and lifetime estimates.
ALTER TABLE readings ADD COLUMN battery_level INTEGER;
CREATE TABLE IF NOT EXISTS battery_log (
  scale_id INTEGER NOT NULL REFERENCES scales(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  level INTEGER NOT NULL,
  PRIMARY KEY (scale_id, at)
);
-- Seed from the level stored so far, and give it to readings uploaded since.
INSERT OR IGNORE INTO battery_log(scale_id,at,level)
  SELECT id,battery_at,battery_level FROM scales WHERE battery_level IS NOT NULL AND battery_at IS NOT NULL;
UPDATE readings SET battery_level=(SELECT s.battery_level FROM scales s WHERE s.id=readings.scale_id)
  WHERE battery_level IS NULL AND EXISTS (
    SELECT 1 FROM scales s WHERE s.id=readings.scale_id AND s.battery_at IS NOT NULL AND readings.first_received_at>=s.battery_at - 120);
