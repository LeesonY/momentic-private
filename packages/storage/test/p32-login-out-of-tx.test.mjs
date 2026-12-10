import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  AccountsRepository,
  StorageError,
  hashPassword,
  hashToken,
} from '../dist/index.js';

function createTrackedAuthDb(handlers) {
  let inTx = false;
  let txCount = 0;
  const txs = [];
  const scryptCalls = [];

  const hook = createHook({
    init(_asyncId, type) {
      if (type === 'SCRYPTREQUEST') {
        scryptCalls.push({ inTx, txCount });
      }
    },
  });

  const db = {
    async auth(fn) {
      txCount += 1;
      const currentTx = { id: txCount, statements: [] };
      txs.push(currentTx);
      inTx = true;
      try {
        return await fn({
          async query(sql, params) {
            currentTx.statements.push({ sql, params });
            return handlers(currentTx.id, sql, params);
          },
        });
      } finally {
        inTx = false;
      }
    },
  };

  return {
    db,
    txs,
    scryptCalls,
    startTracking: () => hook.enable(),
    stopTracking: () => hook.disable(),
  };
}

function makeUserRow(passwordHash, extra = {}) {
  return {
    id: randomUUID(),
    email: 'alice@example.test',
    display_name: 'Alice',
    global_role: 'member',
    disabled: false,
    version: 1,
    password_hash: passwordHash,
    ...extra,
  };
}

test('AccountsRepository.login runs scrypt strictly outside db.auth and re-verifies FOR SHARE before inserting session', async () => {
  const password = 'Correct-Password-123!';
  const hash = await hashPassword(password);
  const initialRow = makeUserRow(hash, {
    display_name: 'Alice v1',
    version: 1,
  });
  const freshRow = { ...initialRow, display_name: 'Alice v2', version: 2 };
  const expiresAt = new Date('2027-01-01T00:00:00.000Z');
  const insertedSessions = [];

  const tracker = createTrackedAuthDb((txId, sql, params) => {
    if (sql.startsWith('SELECT * FROM users WHERE lower(email)=$1')) {
      assert.equal(txId, 1);
      assert.equal(
        sql.includes('FOR SHARE'),
        false,
        'Tx 1 read must not hold FOR SHARE',
      );
      assert.deepEqual(params, ['alice@example.test']);
      return { rows: [initialRow] };
    }
    if (sql.startsWith('SELECT * FROM users WHERE id=$1 FOR SHARE')) {
      assert.equal(txId, 2);
      assert.deepEqual(params, [initialRow.id]);
      return { rows: [freshRow] };
    }
    if (sql.startsWith('INSERT INTO login_sessions')) {
      assert.equal(txId, 2);
      insertedSessions.push({
        userId: params[0],
        tokenHash: params[1],
        lifetime: params[2],
      });
      return { rows: [{ expires_at: expiresAt }] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });

  tracker.startTracking();
  let login;
  try {
    login = await new AccountsRepository(tracker.db).login(
      { email: 'ALICE@EXAMPLE.TEST', password },
      1800,
    );
  } finally {
    tracker.stopTracking();
  }

  assert.equal(
    tracker.txs.length,
    2,
    'login must split into read tx + write tx',
  );
  assert.equal(tracker.scryptCalls.length, 1, 'scrypt must run once');
  assert.equal(
    tracker.scryptCalls[0].inTx,
    false,
    'scrypt must NOT run inside a DB transaction',
  );
  assert.equal(
    tracker.scryptCalls[0].txCount,
    1,
    'scrypt must run strictly between Tx 1 and Tx 2',
  );
  assert.equal(insertedSessions.length, 1);
  assert.equal(insertedSessions[0].userId, freshRow.id);
  assert.equal(insertedSessions[0].tokenHash, hashToken(login.token));
  assert.equal(insertedSessions[0].lifetime, 1800);
  assert.equal(login.result.user.id, freshRow.id);
  assert.equal(login.result.user.displayName, 'Alice v2');
  assert.equal(login.result.user.version, 2);
  assert.equal(login.result.expiresAt, expiresAt.toISOString());
});

test('AccountsRepository.login keeps dummy scrypt outside DB tx when user does not exist', async () => {
  const tracker = createTrackedAuthDb((_txId, sql) => {
    if (sql.startsWith('SELECT * FROM users WHERE lower(email)=$1')) {
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });

  tracker.startTracking();
  try {
    await assert.rejects(
      () =>
        new AccountsRepository(tracker.db).login({
          email: 'nobody@example.test',
          password: 'Some-Unknown-Password!',
        }),
      (err) => err instanceof StorageError && err.code === 'UNAUTHENTICATED',
    );
  } finally {
    tracker.stopTracking();
  }

  assert.equal(
    tracker.txs.length,
    1,
    'must not open write tx for unknown user',
  );
  assert.equal(
    tracker.scryptCalls.length,
    1,
    'dummy scrypt must still run for timing resistance',
  );
  assert.equal(
    tracker.scryptCalls[0].inTx,
    false,
    'dummy scrypt must run outside DB tx',
  );
});

test('AccountsRepository.login runs scrypt outside tx and rejects wrong password or already-disabled account without write tx', async () => {
  const password = 'Valid-Password-123!';
  const hash = await hashPassword(password);

  // Wrong password
  const wrongPw = createTrackedAuthDb((_txId, sql) => {
    if (sql.startsWith('SELECT * FROM users WHERE lower(email)=$1')) {
      return { rows: [makeUserRow(hash)] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  wrongPw.startTracking();
  try {
    await assert.rejects(
      () =>
        new AccountsRepository(wrongPw.db).login({
          email: 'alice@example.test',
          password: 'Wrong-Password-456!',
        }),
      (err) => err instanceof StorageError && err.code === 'UNAUTHENTICATED',
    );
  } finally {
    wrongPw.stopTracking();
  }
  assert.equal(wrongPw.txs.length, 1);
  assert.equal(wrongPw.scryptCalls.length, 1);
  assert.equal(wrongPw.scryptCalls[0].inTx, false);

  // Already disabled account still runs verifyPassword outside tx for constant timing
  const disabledAccount = createTrackedAuthDb((_txId, sql) => {
    if (sql.startsWith('SELECT * FROM users WHERE lower(email)=$1')) {
      return { rows: [makeUserRow(hash, { disabled: true })] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  disabledAccount.startTracking();
  try {
    await assert.rejects(
      () =>
        new AccountsRepository(disabledAccount.db).login({
          email: 'alice@example.test',
          password,
        }),
      (err) => err instanceof StorageError && err.code === 'UNAUTHENTICATED',
    );
  } finally {
    disabledAccount.stopTracking();
  }
  assert.equal(disabledAccount.txs.length, 1);
  assert.equal(disabledAccount.scryptCalls.length, 1);
  assert.equal(disabledAccount.scryptCalls[0].inTx, false);
});

test('AccountsRepository.login write tx rejects concurrent disable, password rotation, or user deletion before inserting session', async () => {
  const password = 'Concurrent-Password-123!';
  const originalHash = await hashPassword(password);
  const rotatedHash = await hashPassword('Rotated-Password-999!');
  const baseRow = makeUserRow(originalHash);

  const scenarios = [
    {
      name: 'concurrently disabled',
      tx2Rows: [{ ...baseRow, disabled: true }],
    },
    {
      name: 'concurrent password hash rotation',
      tx2Rows: [{ ...baseRow, password_hash: rotatedHash }],
    },
    { name: 'concurrent deletion', tx2Rows: [] },
  ];

  for (const scenario of scenarios) {
    let inserted = false;
    const tracker = createTrackedAuthDb((txId, sql) => {
      if (
        txId === 1 &&
        sql.startsWith('SELECT * FROM users WHERE lower(email)=$1')
      ) {
        return { rows: [baseRow] };
      }
      if (
        txId === 2 &&
        sql.startsWith('SELECT * FROM users WHERE id=$1 FOR SHARE')
      ) {
        return { rows: scenario.tx2Rows };
      }
      if (sql.startsWith('INSERT INTO login_sessions')) {
        inserted = true;
        return { rows: [{ expires_at: new Date() }] };
      }
      throw new Error(`Unexpected SQL in ${scenario.name}: ${sql}`);
    });

    tracker.startTracking();
    try {
      await assert.rejects(
        () =>
          new AccountsRepository(tracker.db).login({
            email: baseRow.email,
            password,
          }),
        (err) => err instanceof StorageError && err.code === 'UNAUTHENTICATED',
        scenario.name,
      );
    } finally {
      tracker.stopTracking();
    }

    assert.equal(tracker.txs.length, 2, scenario.name);
    assert.equal(tracker.scryptCalls.length, 1, scenario.name);
    assert.equal(tracker.scryptCalls[0].inTx, false, scenario.name);
    assert.equal(
      inserted,
      false,
      `must not insert session on ${scenario.name}`,
    );
  }
});
