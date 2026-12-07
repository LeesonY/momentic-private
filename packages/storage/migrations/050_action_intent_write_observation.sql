-- Review p156 / P5. The in-process browser observed a classified business
-- write (click/Enter) for its whole observation window and saw no write
-- channel: no non-GET request, new page, native form submission or WebSocket
-- frame. The intent keeps business_write_kind, so replay safety, retries and
-- model-outage deferral still treat it as a write; only reports and ledger
-- counts may exclude it as "opened a form, no write observed".
ALTER TABLE action_intents ADD COLUMN write_observation text CHECK (
  write_observation IS NULL OR (
    write_observation = 'none_observed'
    AND business_write_kind IS NOT NULL
    AND outcome = 'succeeded'
  )
);
