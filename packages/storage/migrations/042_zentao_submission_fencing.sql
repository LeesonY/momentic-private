-- 042_zentao_submission_fencing.sql
-- A claim carries the attempt that owns it and the ZenTao address the bug was
-- (being) filed at: a stale attempt cannot release or overwrite a newer one,
-- and a bug number is only reused against the same ZenTao.
ALTER TABLE zentao_submissions ADD COLUMN attempt uuid;
ALTER TABLE zentao_submissions ADD COLUMN base_url text;
ALTER TABLE zentao_submissions DROP CONSTRAINT zentao_submissions_status_check;
ALTER TABLE zentao_submissions ADD CONSTRAINT zentao_submissions_status_check
  CHECK(status IN ('creating','created','uncertain'));
ALTER TABLE zentao_submissions DROP CONSTRAINT zentao_submissions_check;
ALTER TABLE zentao_submissions ADD CONSTRAINT zentao_submissions_check
  CHECK((status = 'created') = (bug_id IS NOT NULL));
