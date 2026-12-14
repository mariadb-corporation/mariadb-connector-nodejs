//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import vm from 'node:vm';
import { createConnection } from '../../base.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';

// A Date parameter is recognized from what it is, not from its constructor or its tag:
// - a Date created in another realm (vm context, ...) is not an instance of this realm's Date
// - an object can have the 'Date' tag without being a Date
describe('datetime parameter identification', () => {
  let conn;
  beforeAll(async () => {
    conn = await createConnection();
    await conn.query('CREATE TEMPORARY TABLE date_realm (id int, d DATETIME, v VARCHAR(100))');
  });
  afterAll(async () => {
    await conn.end();
  });

  const expected = new Date(2026, 4, 17, 13, 24, 35);
  const otherRealmDate = vm.runInNewContext('new Date(2026, 4, 17, 13, 24, 35)');
  const taggedObject = { [Symbol.toStringTag]: 'Date', a: 1 };

  test('Date of another realm is not an instance of Date', () => {
    assert.isFalse(otherRealmDate instanceof Date);
    assert.equal(otherRealmDate.getTime(), expected.getTime());
  });

  test('Date of another realm with query', async () => {
    const rows = await conn.query('SELECT CAST(? AS DATETIME) d', [otherRealmDate]);
    assert.equal(rows[0].d.getTime(), expected.getTime());
  });

  test('Date of another realm with execute', async () => {
    const rows = await conn.execute('SELECT CAST(? AS DATETIME) d', [otherRealmDate]);
    assert.equal(rows[0].d.getTime(), expected.getTime());
  });

  test('Date of another realm with batch', async () => {
    await conn.batch('INSERT INTO date_realm(id, d) VALUES (?, ?)', [
      [1, otherRealmDate],
      [2, expected]
    ]);
    const rows = await conn.query('SELECT d FROM date_realm WHERE id IN (1, 2) ORDER BY id');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].d.getTime(), expected.getTime());
    assert.equal(rows[1].d.getTime(), expected.getTime());
  });

  test('Date of another realm with escape', () => {
    assert.equal(conn.escape(otherRealmDate), conn.escape(expected));
    assert.equal(conn.escape(otherRealmDate), "'2026-05-17 13:24:35'");
  });

  test('object with the Date tag is sent as any object with query', async () => {
    const rows = await conn.query('SELECT ? v', [taggedObject]);
    assert.equal(rows[0].v, '{"a":1}');
    // connection is still usable
    assert.equal((await conn.query("SELECT 'ok' v"))[0].v, 'ok');
  });

  test('object with the Date tag is sent as any object with execute', async () => {
    const rows = await conn.execute('SELECT ? v', [taggedObject]);
    assert.equal(rows[0].v, '{"a":1}');
  });

  test('object with the Date tag is sent as any object with batch', async () => {
    await conn.batch('INSERT INTO date_realm(id, v) VALUES (?, ?)', [
      [3, taggedObject],
      [4, taggedObject]
    ]);
    const rows = await conn.query('SELECT v FROM date_realm WHERE id IN (3, 4) ORDER BY id');
    assert.deepEqual(
      rows.map((row) => row.v),
      ['{"a":1}', '{"a":1}']
    );
  });

  test('object with the Date tag is sent as any object with escape', () => {
    assert.equal(conn.escape(taggedObject), conn.escape({ a: 1 }));
  });
});
