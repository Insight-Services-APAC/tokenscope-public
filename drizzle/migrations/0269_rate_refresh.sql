-- 0269: rate cards refresh themselves from a public price file (issue 1198).
--
-- 1. rate_line.hand_set_at: when a person set the line. NULL is a line the refresh keeps up to date (an
--    "Auto" line). The default is now(), so a writer that does not say counts as a person, and the refresh
--    never touches the line. Lines already on a card take their card's creation time, except the model lines
--    0061 and 0260 shipped at the prices they shipped with: those become Auto. The model-less lines of 0004
--    stay as they are, as the price file has no line for "any other model".
-- 2. Lines for the current Claude models 0260 did not know, on the same cards and by the same rule as 0260:
--    every live organisation-wide list card still in force or starting later, and never a model the card
--    already prices in any unit. Every line 0061 and 0260 shipped still equals the list price, so none moves.
-- 3. rate_refresh_status: one row, the last success, the last failure and the prices of the last good file.
-- 4. rate_refresh_held: changes the refresh would not make by itself, waiting for an Admin.
--
-- Safe on a live database (a column with a stable default rewrites no row, and a card holds few lines) and
-- safe to run again: the column's back-fill runs only when the column is new, and the rest adds nothing twice.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'rate_line'::regclass AND attname = 'hand_set_at' AND NOT attisdropped
  ) THEN
    ALTER TABLE rate_line ADD COLUMN hand_set_at timestamptz DEFAULT now();

    UPDATE rate_line rl
       SET hand_set_at = rc.created_at
      FROM rate_card rc
     WHERE rc.id = rl.rate_card_id;

    -- Shipped lines carry a note; the Admin form has no note field on a line.
    UPDATE rate_line rl
       SET hand_set_at = NULL
      FROM rate_card rc,
           (VALUES
             ('claude-opus-4-8',   5.00,  25.00, 0.50, 6.25),
             ('claude-opus-4-7',   5.00,  25.00, 0.50, 6.25),
             ('claude-opus-4-6',   5.00,  25.00, 0.50, 6.25),
             ('claude-sonnet-4-6', 3.00,  15.00, 0.30, 3.75),
             ('claude-haiku-4-5',  1.00,  5.00,  0.10, 1.25),
             ('claude-opus-5-5',   4.00,  20.00, 0.20, 5.00),
             ('claude-sonnet-5-5', 2.00,  10.00, 0.10, 2.50),
             ('claude-haiku-5-5',  0.10,  0.50,  0.01, 0.125),
             ('claude-fable-5-2',  8.00,  40.00, 0.20, 10.00)
           ) AS s (model, input, output, cache_read, cache_write)
     CROSS JOIN LATERAL (VALUES
             ('input', s.input), ('output', s.output), ('cache-read', s.cache_read), ('cache-write', s.cache_write)
           ) AS p (unit, cost)
     WHERE rc.id = rl.rate_card_id
       AND rc.scope_key = 'anthropic:claude-code'
       AND rc.region_id IS NULL
       AND rc.cou_id IS NULL
       AND rl.model = s.model
       AND rl.unit = p.unit
       AND rl.unit_qty = 1000000
       AND rl.unit_cost_usd = p.cost
       AND rl.notes IS NOT NULL;
  END IF;
END $$;

-- Anthropic list prices per 1M tokens, https://platform.claude.com/docs/en/about-claude/pricing, read
-- 2026-12-22. cache-write is the 5-minute write price, as in 0061 and 0260.
WITH new_line (model, unit, unit_cost_usd) AS (
  SELECT s.model, p.unit, p.cost
    FROM (VALUES
           ('claude-opus-5-6',   4.00,  20.00, 0.20, 5.00),
           ('claude-sonnet-5-6', 2.00,  10.00, 0.10, 2.50),
           ('claude-opus-5',     5.00,  25.00, 0.50, 6.25),
           ('claude-sonnet-5',   2.00,  10.00, 0.20, 2.50),
           ('claude-fable-5-1',  10.00, 50.00, 0.25, 12.50),
           ('claude-fable-5',    10.00, 50.00, 1.00, 12.50),
           ('claude-opus-4-5',   5.00,  25.00, 0.50, 6.25)
         ) AS s (model, input, output, cache_read, cache_write)
   CROSS JOIN LATERAL (VALUES
           ('input', s.input), ('output', s.output), ('cache-read', s.cache_read), ('cache-write', s.cache_write)
         ) AS p (unit, cost)
),
added AS (
  INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes, hand_set_at)
  SELECT rc.id, n.unit, 1000000, n.unit_cost_usd, n.model, 'List price, read 2026-12-22', NULL
    FROM rate_card rc
   CROSS JOIN new_line n
   WHERE rc.scope_key = 'anthropic:claude-code'
     AND rc.region_id IS NULL
     AND rc.cou_id IS NULL
     AND rc.retired_at IS NULL
     AND rc.basis = 'list'
     AND (upper_inf(rc.effective) OR upper(rc.effective) > now())
     AND NOT EXISTS (SELECT 1 FROM rate_line x WHERE x.rate_card_id = rc.id AND x.model = n.model)
  ON CONFLICT (rate_card_id, unit, model) DO NOTHING
  RETURNING rate_card_id, unit, unit_qty, unit_cost_usd, model
)
INSERT INTO audit_event (event_type, actor_system, subject_kind, subject_id, payload)
SELECT 'rate-card-lines-added', 'migration:0269', 'rate-card', a.rate_card_id,
       jsonb_build_object(
         'migration', '0269_rate_refresh',
         'models', to_jsonb(array_agg(DISTINCT a.model ORDER BY a.model)),
         'lines', jsonb_agg(
           jsonb_build_object(
             'unit', a.unit,
             'unit_qty', a.unit_qty::bigint,
             'unit_cost_usd', trim_scale(a.unit_cost_usd)::text,
             'model', a.model
           ) ORDER BY a.model, a.unit
         )
       )
  FROM added a
 GROUP BY a.rate_card_id;

CREATE TABLE IF NOT EXISTS rate_refresh_status (
  id smallint PRIMARY KEY DEFAULT 1,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_failure_reason text,
  list_prices jsonb NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT rate_refresh_status_singleton_chk CHECK (id = 1),
  CONSTRAINT rate_refresh_status_reason_chk
    CHECK (last_failure_reason IS NULL OR last_failure_reason IN ('unreachable', 'unreadable', 'invalid'))
);

CREATE TABLE IF NOT EXISTS rate_refresh_held (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_key text NOT NULL,
  model text NOT NULL,
  unit text NOT NULL,
  old_cost_usd numeric(14,8),
  proposed_cost_usd numeric(14,8) NOT NULL,
  reason text NOT NULL,
  dismissed_at timestamptz,
  CONSTRAINT rate_refresh_held_line_key UNIQUE (scope_key, model, unit),
  CONSTRAINT rate_refresh_held_reason_chk CHECK (reason IN ('not-positive', 'moved'))
);

-- Policies only: RLS stays off on a new table until its rollout phase switches it on (the routes check the role).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rate_refresh_status', 'rate_refresh_held']
  LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_admin', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))$p$, t || '_admin', t);
  END LOOP;
END $$;
