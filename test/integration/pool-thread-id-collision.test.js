//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import { createPool, createPoolCallback } from '../base.js';

// The connection id received in the handshake is not unique for every server: a proxy answering
// the handshake itself, like MySQL Router, sends 0 to every client. The pool used to track the
// connections in use by that id: two connections in use at the same time shared one slot, the
// second release was taken for a double release, and that connection was neither returned to the
// pool nor closed, while the pool opened another one to replace it (GitHub issue #363).
describe('pool with connections sharing the same thread id', () => {
  const waitFor = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  };

  test('promise pool', async () => {
    const pool = createPool({ connectionLimit: 2 });
    let created = 0;
    pool.on('connection', (conn) => {
      created++;
      conn.info.threadId = 0;
    });
    try {
      await waitFor(() => pool.idleConnections() === 2);
      const conn1 = await pool.getConnection();
      const conn2 = await pool.getConnection();
      assert.equal(conn1.threadId, 0);
      assert.equal(conn2.threadId, 0);
      assert.equal(pool.activeConnections(), 2);
      assert.equal(pool.idleConnections(), 0);

      await conn1.release();
      // releasing twice stays harmless
      await conn1.release();
      assert.equal(pool.activeConnections(), 1);
      await conn2.release();
      await waitFor(() => pool.idleConnections() === 2);
      assert.equal(pool.activeConnections(), 0);
      assert.equal(pool.idleConnections(), 2);
      assert.equal(pool.totalConnections(), 2);

      for (let round = 0; round < 5; round++) {
        const rows = await Promise.all([
          pool.query("SELECT 'a' v, SLEEP(0.05)"),
          pool.query("SELECT 'b' v, SLEEP(0.05)")
        ]);
        assert.deepEqual([rows[0][0].v, rows[1][0].v], ['a', 'b']);
      }
      await waitFor(() => pool.idleConnections() === 2);
      assert.equal(pool.activeConnections(), 0);
      assert.equal(pool.idleConnections(), 2);
      assert.equal(created, 2, 'no connection must have been opened to replace a lost one');
    } finally {
      await pool.end();
    }
  }, 20000);

  test('callback pool', async () => {
    const pool = createPoolCallback({ connectionLimit: 2 });
    let created = 0;
    pool.on('connection', (conn) => {
      created++;
      conn.info.threadId = 0;
    });
    const getConnection = () =>
      new Promise((resolve, reject) => pool.getConnection((err, conn) => (err ? reject(err) : resolve(conn))));
    try {
      await waitFor(() => pool.idleConnections() === 2);
      const conn1 = await getConnection();
      const conn2 = await getConnection();
      assert.equal(pool.activeConnections(), 2);
      conn1.release();
      conn2.release();
      await waitFor(() => pool.idleConnections() === 2);
      assert.equal(pool.activeConnections(), 0);
      assert.equal(pool.idleConnections(), 2);
      assert.equal(created, 2);
    } finally {
      await new Promise((resolve) => pool.end(resolve));
    }
  }, 20000);
});
