-- 0221: the seeded reason on the "Unverified usage check" (heartbeat-coverage) says it in plain words.
--
-- 0090 seeded the worker OFF with a reason written for engineers, naming a repo path
-- that no installer's admin can open. Worker controls shows that reason to every admin.
-- Only the seeded text is replaced: an admin who has since turned the worker off with a
-- reason of their own keeps it.
UPDATE worker_enablement
   SET reason = 'Off by default. It is new and not yet tested on real data. Before turning it on, read "Unverified usage check" in the TokenScope guide (Background Workers).'
 WHERE worker_name = 'heartbeat-coverage'
   AND reason = 'Never run in any environment: false-positive rate unmeasured, and backfilled spend reads as uncovered. Enable after reviewing the coverage count (docs/design/stranded-workers-lifecycle.md).';
