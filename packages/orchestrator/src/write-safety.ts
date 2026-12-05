export {
  businessWriteLabel,
  caseWriteHoldNote,
  readCaseWriteHolds,
  readFindingWriteHolds,
  readFindingSourceWriteHolds,
  resolveFindingGroups,
  WRITE_RECONCILIATION_NOTE,
  writeReconciliationNote,
  type CaseWriteHold,
  type CaseWriteHoldScope,
  type ReconciliationAction,
} from '@localqa/storage';

/** Wait only for the exact related write, never while holding a run lock. */
export const WRITE_HOLD_WAIT_MS = 15_000;
export const WRITE_HOLD_POLL_MS = 250;
