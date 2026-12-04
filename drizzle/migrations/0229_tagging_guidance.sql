-- 0229: tagging_guidance: the admin-written "how we tag here" text, one row per region (issue 902).
--
-- Shown to people in their AI tool next to the region's activity types. Plain text, at most 4000
-- characters. NO SEED ROW: an absent row means no local guidance has been written, so the reader
-- returns the empty string.
CREATE TABLE tagging_guidance (
  region_id  UUID PRIMARY KEY REFERENCES region(id),
  body       TEXT NOT NULL CHECK (char_length(body) <= 4000),
  updated_by UUID REFERENCES teammate(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Same pattern as 0217: the policies are written, RLS is NOT enabled here. A table with RLS enabled
-- and not forced makes the boot gate (drizzle/assert-runtime-rls-safe.ts) refuse to start an install
-- already connecting as the app role. The live gate on the write is requireRole('admin') plus the
-- region check on the PUT; every read names its region_id in the SQL.
REVOKE ALL ON tagging_guidance FROM PUBLIC;

CREATE POLICY tagging_guidance_read ON tagging_guidance
  FOR SELECT
  USING (true);

CREATE POLICY tagging_guidance_write ON tagging_guidance
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('admin', 'global-finops', 'platform-admin'));

COMMENT ON TABLE tagging_guidance IS
  'Admin-written tagging guidance per region (issue 902). ABSENT ROW = no local guidance written.';
