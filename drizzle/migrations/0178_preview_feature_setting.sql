-- 0178: preview_feature_setting — the admin "Preview features" switches (#664).
--
-- WHAT IT IS FOR. Work that ships in the code but must stay absent until it has
-- been tested internally. A switch is on only when the deployment OFFERS the
-- preview (server-only env NUXT_PREVIEW_FEATURES, shared/preview-features.ts)
-- AND this row says on. The env gate is what keeps the switch itself away from
-- deployments that do not offer it; this row is the admin's choice where it is.
--
-- SINGLE LOGICAL ROW, same shape as migs 0087 and 0151: `key` is a PK pinned to
-- 'policy' by CHECK. NO SEED ROW: an absent row means every switch is off,
-- which is exactly the product without the previews. A rollback that drops the
-- table degrades to all off.
--
-- One boolean column per switch rather than a key/value list, so a new switch
-- is an additive column (default false) and a typo cannot create a switch.

CREATE TABLE preview_feature_setting (
  key          TEXT PRIMARY KEY DEFAULT 'policy' CHECK (key = 'policy'),
  m365_copilot BOOLEAN NOT NULL DEFAULT false,
  ai_budget    BOOLEAN NOT NULL DEFAULT false,
  updated_by   UUID REFERENCES teammate(id),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RLS mirrors 0151: readable by any authenticated user (every request that
-- gates on a switch reads it), written by platform-admin only (`app.user_role`
-- carries 'global-finops' for a platform-admin, see 0140). The live gate on the
-- write is requireRole('platform-admin') on the PUT.
ALTER TABLE preview_feature_setting ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON preview_feature_setting FROM PUBLIC;

CREATE POLICY preview_feature_setting_read ON preview_feature_setting
  FOR SELECT
  USING (true);

CREATE POLICY preview_feature_setting_write ON preview_feature_setting
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE preview_feature_setting IS
  'Admin Preview features switches (#664). Single row; ABSENT ROW = every switch off. A switch is on only if the deployment also offers it (NUXT_PREVIEW_FEATURES).';
