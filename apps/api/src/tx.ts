import { StorageError, type Actor } from '@localqa/storage';
import { ApiError } from './errors.js';
import type { ApiContext } from './types.js';

export type TxClient = Parameters<Parameters<ApiContext['db']['actor']>[1]>[0];

/**
 * db.actor maps any non-storage error thrown in its callback to
 * SERVICE_UNAVAILABLE. Roll back, then rethrow an ApiError as it was so a
 * "not configured" or "already filed" answer keeps its status and message.
 */
export async function tx<T>(
  api: ApiContext,
  actor: Actor,
  work: (client: TxClient) => Promise<T>,
): Promise<T> {
  let deferred: ApiError | null = null;
  try {
    return await api.db.actor(actor, async (client) => {
      try {
        return await work(client);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        deferred = error;
        throw new StorageError('VALIDATION_ERROR');
      }
    });
  } catch (error) {
    if (deferred) throw deferred;
    throw error;
  }
}
