//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { createConnection } from '../../base.js';
import Conf from '../../conf.js';
describe.concurrent('set', () => {
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
  });
  test('set array', async function () {
    await shareConn.query('DROP TABLE IF EXISTS set_array');
    await shareConn.query("CREATE TABLE set_array(tt SET('v1','v2', 'v3'))");
    await shareConn.beginTransaction();
    await shareConn.query(
      'INSERT INTO set_array values ' +
        "('v1'), " +
        "('v2'), " +
        "('v1,v2'), " +
        "('v3'), " +
        "('v3,v2'), " +
        "('')," +
        '(null)'
    );

    const expected = [
      { tt: ['v1'] },
      { tt: ['v2'] },
      { tt: ['v1', 'v2'] },
      { tt: ['v3'] },
      { tt: ['v2', 'v3'] },
      { tt: [] },
      { tt: null }
    ];
    let rows = await shareConn.query('SELECT * from set_array');
    assert.deepEqual(rows, expected);
    rows = await shareConn.execute('SELECT * from set_array');
    assert.deepEqual(rows, expected);
    await shareConn.commit();
  });

  test('set as string', async function () {
    await shareConn.query('DROP TABLE IF EXISTS set_string');
    await shareConn.query("CREATE TABLE set_string(id int, tt SET('v1','v2', 'v3'), t2 varchar(10))");
    await shareConn.query(
      "INSERT INTO set_string values (1, 'v1', 'a,b'), (2, 'v3,v2', 'a,b'), (3, '', ''), (4, null, null)"
    );
    const sql = 'SELECT tt, t2 from set_string ORDER BY id';
    const asArray = [
      { tt: ['v1'], t2: 'a,b' },
      { tt: ['v2', 'v3'], t2: 'a,b' },
      { tt: [], t2: '' },
      { tt: null, t2: null }
    ];
    const asString = [
      { tt: 'v1', t2: 'a,b' },
      { tt: 'v2,v3', t2: 'a,b' },
      { tt: '', t2: '' },
      { tt: null, t2: null }
    ];

    // option of a command
    assert.deepEqual(await shareConn.query({ sql, setAsString: true }), asString);
    assert.deepEqual(await shareConn.execute({ sql, setAsString: true }), asString);
    assert.deepEqual(await shareConn.query(sql), asArray);
    assert.deepEqual(await shareConn.execute(sql), asArray);

    // option of the connection, that a command can change
    const conn = await createConnection({ setAsString: true });
    try {
      assert.deepEqual(await conn.query(sql), asString);
      assert.deepEqual(await conn.execute(sql), asString);
      assert.deepEqual(await conn.query({ sql, setAsString: false }), asArray);
      assert.deepEqual(await conn.execute({ sql, setAsString: false }), asArray);

      const rows = [];
      for await (const row of conn.queryStream(sql)) rows.push(row);
      assert.deepEqual(rows, asString);
    } finally {
      await conn.end();
    }
  });
});
