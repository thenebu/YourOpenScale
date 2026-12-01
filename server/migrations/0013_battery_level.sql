-- Battery level in percent (0-100) from the scale's latest Wi-Fi session, and when it was reported.
-- Overwritten by every session that reports it; NULL until the first report.
ALTER TABLE scales ADD COLUMN battery_level INTEGER;
ALTER TABLE scales ADD COLUMN battery_at INTEGER;
