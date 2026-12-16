//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import { createConnection, createCallbackConnection, createPool } from '../base.js';
import * as Capabilities from '../../lib/const/capabilities.js';

// A command is queued for its response before its request is written. When writing the request throws, while
// encoding a parameter for example, the command has to end with that error: left in the queue, it is given the
// response to the next command, and every following command the response to the command sent after it.
describe('exception thrown while a command writes its request', () => {
  const FAILURE = 'toSqlString failure';
  // value whose encoding throws, for text and binary protocol
  const THROWING = {
    toSqlString: () => {
      throw new Error(FAILURE);
    }
  };
  // GeoJSON that the text encoder cannot read
  const BAD_GEOMETRY = { type: 'GeometryCollection', geometries: [null] };

  const assertRejected = async (promise, msg) => {
    let error = null;
    try {
      await promise;
    } catch (err) {
      error = err;
    }
    assert.isNotNull(error, 'command must be rejected');
    assert.instanceOf(error, Error);
    if (msg) assert.include(error.message, msg);
  };

  // each command receives its own response
  const assertInSync = async (conn) => {
    for (const val of ['a', 'b', 'c']) {
      assert.deepEqual(await conn.query(`SELECT '${val}' AS v`), [{ v: val }]);
    }
  };

  for (const pipelining of [true, false]) {
    describe(`pipelining ${pipelining}`, () => {
      test('query is rejected and following commands receive their own response', async () => {
        const conn = await createConnection({ pipelining });
        try {
          await assertRejected(conn.query('SELECT ? AS v', [THROWING]), FAILURE);
          await assertInSync(conn);
          await assertRejected(conn.query('SELECT ? AS v', [BAD_GEOMETRY]));
          await assertInSync(conn);
        } finally {
          await conn.end();
        }
      });

      test('query sent between other commands', async () => {
        const conn = await createConnection({ pipelining });
        try {
          // not awaited: commands are queued
          const first = conn.query("SELECT 'first' AS v");
          const failing = assertRejected(conn.query('SELECT ? AS v', [BAD_GEOMETRY]));
          const second = conn.query("SELECT 'second' AS v");
          const failing2 = assertRejected(conn.query('SELECT ? AS v', [THROWING]), FAILURE);
          const third = conn.query("SELECT 'third' AS v");
          assert.deepEqual(await first, [{ v: 'first' }]);
          await failing;
          assert.deepEqual(await second, [{ v: 'second' }]);
          await failing2;
          assert.deepEqual(await third, [{ v: 'third' }]);
          await assertInSync(conn);
        } finally {
          await conn.end();
        }
      });

      test('execute is rejected and following commands receive their own response', async () => {
        const conn = await createConnection({ pipelining });
        try {
          await assertRejected(conn.execute('SELECT ? AS v', [THROWING]), FAILURE);
          await assertInSync(conn);
          assert.deepEqual(await conn.execute('SELECT ? AS v', ['d']), [{ v: 'd' }]);
        } finally {
          await conn.end();
        }
      });

      for (const bulk of [true, false]) {
        test(`batch is rejected and following commands receive their own response, bulk ${bulk}`, async () => {
          const conn = await createConnection({ pipelining, bulk });
          try {
            await conn.query('CREATE TEMPORARY TABLE cmdStartException (id INT, v VARCHAR(64))');
            // rows before the failing one are already written in the buffer when encoding throws
            await assertRejected(
              conn.batch('INSERT INTO cmdStartException VALUES (?, ?)', [
                [1, 'a'],
                [2, 'b'],
                [3, THROWING],
                [4, 'd']
              ]),
              FAILURE
            );
            await assertInSync(conn);
            await conn.batch('INSERT INTO cmdStartException VALUES (?, ?)', [
              [5, 'e'],
              [6, 'f']
            ]);
            const rows = await conn.query('SELECT id, v FROM cmdStartException WHERE id >= 5 ORDER BY id');
            assert.deepEqual(rows, [
              { id: 5, v: 'e' },
              { id: 6, v: 'f' }
            ]);
            await assertInSync(conn);
          } finally {
            await conn.end();
          }
        });
      }
    });
  }

  test('request partially sent: connection is closed', async () => {
    const conn = await createConnection();
    try {
      // first packets of the request are sent when the second parameter is encoded: server waits for the remaining
      const big = Buffer.alloc(17 * 1024 * 1024, 0x61);
      const queued = assertRejected(conn.query("SELECT 'a' AS v"));
      let error = null;
      try {
        await conn.query('SELECT ? AS a, ? AS v', [big, THROWING]);
      } catch (err) {
        error = err;
      }
      assert.isNotNull(error);
      assert.include(error.message, FAILURE);
      assert.isTrue(error.fatal);
      await queued;
      assert.isFalse(conn.isValid());
      await assertRejected(conn.query("SELECT 'b' AS v"), 'connection closed');
    } finally {
      await conn.end().catch(() => {});
    }
  });

  for (const split of ['type', 'size']) {
    test(`batch: bulk command sent when a following row throws, split by ${split}: connection is closed`, async ({
      skip
    }) => {
      const conn = await createConnection({ bulk: true });
      try {
        if ((conn.info.serverCapabilities & Capabilities.MARIADB_CLIENT_STMT_BULK_OPERATIONS) === 0n) return skip();
        await conn.query('CREATE TEMPORARY TABLE cmdStartExceptionSplit (v LONGTEXT)');
        let values;
        if (split === 'type') {
          // a row of another type ends the bulk command of the previous rows, which is sent
          values = [[1], [THROWING]];
        } else {
          const maxAllowedPacket = Number((await conn.query('SELECT @@max_allowed_packet AS m'))[0].m);
          if (maxAllowedPacket < 16 * 1024 * 1024) return skip();
          // rows that do not fit in one packet: first ones are sent when the last one is encoded
          const big = 'a'.repeat(6 * 1024 * 1024);
          values = [[big], [big], [big], [big], [THROWING]];
        }
        // the server answers the bulk command sent: connection cannot be used, that answer being for no command
        let error = null;
        try {
          await conn.batch('INSERT INTO cmdStartExceptionSplit VALUES (?)', values);
        } catch (err) {
          error = err;
        }
        assert.isNotNull(error);
        assert.include(error.message, FAILURE);
        assert.isTrue(error.fatal);
        assert.isFalse(conn.isValid());
        await assertRejected(conn.query("SELECT 'b' AS v"), 'connection closed');
      } finally {
        await conn.end().catch(() => {});
      }
    });
  }

  test('callback API: error is given to the callback', async () => {
    const conn = createCallbackConnection();
    try {
      await new Promise((resolve, reject) => conn.connect((err) => (err ? reject(err) : resolve())));
      const err = await new Promise((resolve) => conn.query('SELECT ? AS v', [THROWING], (err) => resolve(err)));
      assert.instanceOf(err, Error);
      assert.include(err.message, FAILURE);
      const rows = await new Promise((resolve, reject) =>
        conn.query("SELECT 'a' AS v", (err, rows) => (err ? reject(err) : resolve(rows)))
      );
      assert.deepEqual(rows, [{ v: 'a' }]);
    } finally {
      await new Promise((resolve) => conn.end(resolve));
    }
  });

  test('pool: query is rejected, connection is released and still usable', async () => {
    const pool = createPool({ connectionLimit: 1 });
    try {
      assert.deepEqual(await pool.query("SELECT 'a' AS v"), [{ v: 'a' }]);
      await assertRejected(pool.query('SELECT ? AS v', [BAD_GEOMETRY]));
      await assertRejected(pool.query('SELECT ? AS v', [THROWING]), FAILURE);
      await assertInSync(pool);
      assert.equal(pool.activeConnections(), 0);
    } finally {
      await pool.end();
    }
  });

  test('pool: query on a connection validated before use, and query waiting for a connection', async () => {
    const pool = createPool({ connectionLimit: 1 });
    try {
      assert.deepEqual(await pool.query("SELECT 'a' AS v"), [{ v: 'a' }]);
      // connection without activity for more than minDelayValidation is validated first:
      // the query is then started from the callback of that validation
      await new Promise((resolve) => setTimeout(resolve, 600));
      await assertRejected(pool.query('SELECT ? AS v', [THROWING]), FAILURE);
      await assertInSync(pool);

      // the only connection is in use: the query is started when the connection is released
      const conn = await pool.getConnection();
      const waiting = assertRejected(pool.query('SELECT ? AS v', [THROWING]), FAILURE);
      await conn.query("SELECT 'b' AS v");
      await conn.release();
      await waiting;
      await assertInSync(pool);
      assert.equal(pool.activeConnections(), 0);
    } finally {
      await pool.end();
    }
  });
});
