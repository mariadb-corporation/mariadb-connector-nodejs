//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { createPool } from '../base.js';
import { assert, describe, test } from 'vitest';

// How a request gets a connection of the pool:
// - an idle connection that has been used recently (minDelayValidation) is given at once
// - another idle connection is validated first
// - when there is none, the request waits: it is served when a connection is released
describe('pool connection acquisition', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  test('getConnection returns a promise', async () => {
    const pool = createPool({ connectionLimit: 1 });
    try {
      const promise = pool.getConnection();
      assert.instanceOf(promise, Promise);
      const conn = await promise;
      await conn.release();
    } finally {
      await pool.end();
    }
    // error is given by the promise, and not thrown
    const closed = pool.getConnection();
    assert.instanceOf(closed, Promise);
    try {
      await closed;
      assert.fail('must have been rejected');
    } catch (err) {
      assert.equal(err.code, 'ER_POOL_ALREADY_CLOSED');
    }
  });

  test('recently used connection is used again, each time with an acquire event', async () => {
    const pool = createPool({ connectionLimit: 1 });
    let acquired = 0;
    let released = 0;
    pool.on('acquire', () => acquired++);
    pool.on('release', () => released++);
    try {
      const ids = [];
      for (let i = 0; i < 5; i++) {
        const rows = await pool.query('SELECT CONNECTION_ID() id');
        ids.push(rows[0].id);
      }
      assert.equal(new Set(ids).size, 1);
      assert.equal(acquired, 5);
      assert.equal(released, 5);

      const conn = await pool.getConnection();
      assert.equal(acquired, 6);
      assert.equal(pool.activeConnections(), 1);
      assert.equal(pool.idleConnections(), 0);
      await conn.release();
      assert.equal(pool.activeConnections(), 0);
      assert.equal(pool.idleConnections(), 1);
      assert.equal(pool.taskQueueSize(), 0);
    } finally {
      await pool.end();
    }
  });

  test('connection is validated when minDelayValidation is 0', async () => {
    const pool = createPool({ connectionLimit: 1, minDelayValidation: 0 });
    let acquired = 0;
    pool.on('acquire', () => acquired++);
    try {
      for (let i = 0; i < 3; i++) await pool.query('DO 1');
      const conn = await pool.getConnection();
      assert.equal(acquired, 4);
      assert.equal(pool.activeConnections(), 1);
      await conn.release();
      assert.equal(pool.idleConnections(), 1);
    } finally {
      await pool.end();
    }
  });

  test('waiting requests are served in order, when a connection is released', async () => {
    const pool = createPool({ connectionLimit: 1 });
    try {
      const first = await pool.getConnection();
      const order = [];
      const waiting = [1, 2, 3].map((n) =>
        pool.getConnection().then((conn) => {
          order.push(n);
          return conn;
        })
      );
      await tick();
      assert.equal(pool.taskQueueSize(), 3);
      assert.deepEqual(order, []);

      await first.release();
      const conn1 = await waiting[0];
      await tick();
      assert.deepEqual(order, [1], 'one release serves one request');
      assert.equal(pool.taskQueueSize(), 2);

      await conn1.release();
      const conn2 = await waiting[1];
      await conn2.release();
      const conn3 = await waiting[2];
      assert.deepEqual(order, [1, 2, 3]);
      assert.equal(pool.taskQueueSize(), 0);
      await conn3.release();

      // nobody is waiting anymore: released connection is idle, and used by the next request
      await tick();
      assert.equal(pool.idleConnections(), 1);
      assert.equal(pool.activeConnections(), 0);
      assert.deepEqual(await pool.query("SELECT 'ok' v"), [{ v: 'ok' }]);
    } finally {
      await pool.end();
    }
  });

  test('queries more numerous than connections are all executed', async () => {
    const pool = createPool({ connectionLimit: 2 });
    try {
      const results = await Promise.all(Array.from({ length: 50 }, (_, i) => pool.query('SELECT ? v', [i])));
      assert.deepEqual(
        results.map((rows) => Number(rows[0].v)),
        Array.from({ length: 50 }, (_, i) => i)
      );
      assert.equal(pool.taskQueueSize(), 0);
      assert.equal(pool.activeConnections(), 0);
    } finally {
      await pool.end();
    }
  });

  test('leak is detected on a connection used again', async () => {
    const warnings = [];
    const pool = createPool({
      connectionLimit: 1,
      leakDetectionTimeout: 100,
      logger: { warning: (msg) => warnings.push(msg) }
    });
    try {
      await pool.query('DO 1');
      // same connection, taken again without validation
      const conn = await pool.getConnection();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(warnings.length, 1);
      assert.include(warnings[0], 'A possible connection leak');
      await conn.release();
    } finally {
      await pool.end();
    }
  });
});
