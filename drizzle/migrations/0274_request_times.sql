-- 0274: how long each page and API route took to answer, and which failed, by hour and build.
--
-- request_time_hour holds counts per band of time (shared/observability/request-times.ts), so hours,
-- servers and builds add up and a percentile can be read from any sum of them. request_error_hour
-- counts answers with a 5xx status by the error's class name. Both are written once a minute by each
-- app server (server/plugins/server-timing.ts), which also deletes hours older than 28 days, and are
-- read by GET /api/v1/admin/diagnostics/request-times. They hold route patterns, counts and class
-- names: no address, query, message, project or person. NUXT_SERVER_TIMING=off stops the counting;
-- hours older than 28 days are still deleted.
--
-- ROLLBACK. House convention: no down-migration. An older image never reads or writes these tables.
CREATE TABLE request_time_hour (
  hour timestamptz NOT NULL,
  build text NOT NULL,
  route text NOT NULL,
  bands integer[] NOT NULL,
  PRIMARY KEY (hour, build, route)
);

CREATE TABLE request_error_hour (
  hour timestamptz NOT NULL,
  build text NOT NULL,
  route text NOT NULL,
  error_class text NOT NULL,
  errors integer NOT NULL,
  last_at timestamptz NOT NULL,
  PRIMARY KEY (hour, build, route, error_class)
);

REVOKE ALL ON request_time_hour, request_error_hour FROM PUBLIC;
