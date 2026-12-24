-- Sign-up is open to anyone with a Google account. A member who is not one of
-- the owner's friends in WineLog is a guest (worker/multiUser/guests.ts). Every
-- AI feature has a weekly number of runs for guests, also the features friends
-- use without a limit. The owner can change the numbers in Owner controls. A
-- feature added later starts at 0 for guests until a number is chosen for it.
ALTER TABLE member_ai_action_policies ADD COLUMN guest_weekly_limit INTEGER NOT NULL DEFAULT 0 CHECK(guest_weekly_limit>=0);
UPDATE member_ai_action_policies SET guest_weekly_limit=CASE action
  WHEN 'scan_single' THEN 20
  WHEN 'scan_group' THEN 5
  WHEN 'scan_batch' THEN 2
  WHEN 'scan_sheet' THEN 5
  WHEN 'champagne_extraction' THEN 5
  WHEN 'wine_deep_search' THEN 1
  WHEN 'producer_research' THEN 1
  WHEN 'vintage_window' THEN 2
  ELSE 0 END;

-- How many changes a member made on the last day (UTC) they made any: one row
-- each. It stops a script from filling the database
-- (worker/multiUser/requestLimits.ts).
CREATE TABLE member_changes (
  user_id TEXT PRIMARY KEY REFERENCES app_users(id),
  day TEXT NOT NULL,
  changes INTEGER NOT NULL
);
