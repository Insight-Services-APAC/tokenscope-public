-- 0226: the parent index over 0225's per-partition indexes.
--
-- ON ONLY creates the parent index without building anything (invalid until
-- every partition's index is attached). Each partition's 0225 index is then
-- attached; ATTACH changes catalog rows only. A partition with no index yet
-- (one created after 0225 ran) gets it built here, in this transaction. Only
-- such a partition can need it: the usage rollup worker creates months ahead
-- (ensure_monthly_partitions), and a month created ahead is empty, so its
-- build is instant.
--
-- Locks: ON ONLY takes SHARE on attribution_record until this transaction
-- commits, so inserts wait for it: the catalog work of ~32 attaches, plus any
-- build above (which would hold every insert, not only that partition's).
--
-- Once all are attached the parent index is valid, and a partition created
-- later gets the index from it. The DO block at the end refuses to finish with
-- the parent index still invalid.
CREATE INDEX IF NOT EXISTS attribution_record_teammate_rec
  ON ONLY attribution_record (teammate_id, ts_recorded) INCLUDE (ts_event, tool);

DO $$
DECLARE part text;
BEGIN
  FOR part IN
    SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'attribution_record'::regclass AND c.relkind = 'r'
     ORDER BY c.relname
  LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (teammate_id, ts_recorded) INCLUDE (ts_event, tool)',
                   part || '_teammate_rec', part);
    IF NOT EXISTS (SELECT 1 FROM pg_inherits ii
                    WHERE ii.inhrelid = (quote_ident(part || '_teammate_rec'))::regclass
                      AND ii.inhparent = 'attribution_record_teammate_rec'::regclass) THEN
      EXECUTE format('ALTER INDEX attribution_record_teammate_rec ATTACH PARTITION %I', part || '_teammate_rec');
    END IF;
  END LOOP;

  IF NOT (SELECT x.indisvalid FROM pg_index x
           WHERE x.indexrelid = 'attribution_record_teammate_rec'::regclass) THEN
    RAISE EXCEPTION '0226: attribution_record_teammate_rec is still invalid after attaching every partition';
  END IF;
END $$;
