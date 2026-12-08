-- 054_business_write_hold_index.sql
-- Live business-write hold queries (packages/storage/src/business-write.ts)
-- read the project's retest cases once per query. Only a few cases carry
-- retestOf; without this partial index that read was a full run_cases scan
-- in which the plpgsql row policy (can_project, run_visible) ran on every
-- case of the project before the retestOf filter. The predicate matches the
-- query's `document ? 'retestOf'`, whose fixed selectivity estimate keeps the
-- index chosen even before run_cases has statistics. The key also serves exact
-- lookups by lower(document->>'retestOf').
CREATE INDEX run_cases_retest_of
  ON run_cases(project_id, lower(document->>'retestOf'))
  WHERE document ? 'retestOf';
