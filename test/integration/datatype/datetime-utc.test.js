//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import Conf from '../../conf.js';
import { createConnection } from '../../base.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';

// Option utcDates: a Date is exchanged with its UTC date and time, whatever the timezone of Node.js is.
// Expected values are instants: these tests tell UTC from local time wherever the timezone is not UTC.
describe('datetime with option utcDates', () => {
  let conn;
  let localConn;
  // DATETIME(6), TIMESTAMP(3) and zero dates need MariaDB or MySQL 5.6+
  let supported;

  beforeAll(async () => {
    conn = await createConnection({ utcDates: true });
    localConn = await createConnection();
    supported = conn.info.isMariaDB();
    if (supported) {
      await conn.query('DROP TABLE IF EXISTS table_date_utc');
      await conn.query(
        'CREATE TABLE table_date_utc (id int, d DATE, dt DATETIME(6), ts TIMESTAMP(3) NULL DEFAULT NULL)'
      );
      await conn.query(
        'INSERT INTO table_date_utc VALUES ' +
          "(1, '2024-02-29', '2024-02-29 12:34:56.789123', '2024-02-29 12:34:56.789'), " +
          '(2, null, null, null), ' +
          "(3, '0050-03-04', '0050-03-04 05:06:07', '1970-01-02 00:00:00'), " +
          "(4, '0000-00-00', '0000-00-00 00:00:00', null), " +
          "(5, '9999-12-31', '9999-12-31 23:59:59.999999', '2038-01-19 03:14:07.999')"
      );
    }
  });

  afterAll(async () => {
    if (supported) await conn.query('DROP TABLE IF EXISTS table_date_utc');
    await conn.end();
    await localConn.end();
  });

  const expected = [
    {
      id: 1,
      d: new Date('2024-02-29T00:00:00.000Z'),
      dt: new Date('2024-02-29T12:34:56.789Z'),
      ts: new Date('2024-02-29T12:34:56.789Z')
    },
    { id: 2, d: null, dt: null, ts: null },
    {
      id: 3,
      d: new Date('0050-03-04T00:00:00.000Z'),
      dt: new Date('0050-03-04T05:06:07.000Z'),
      ts: new Date('1970-01-02T00:00:00.000Z')
    },
    { id: 4, d: null, dt: null, ts: null },
    {
      id: 5,
      d: new Date('9999-12-31T00:00:00.000Z'),
      dt: new Date('9999-12-31T23:59:59.999Z'),
      ts: new Date('2038-01-19T03:14:07.999Z')
    }
  ];
  const select = 'SELECT * FROM table_date_utc ORDER BY id';

  test('session is in UTC', async () => {
    const rows = await conn.query('SELECT @@time_zone tz');
    assert.equal(rows[0].tz, '+00:00');
    assert.equal(conn.info.isMariaDB(), supported);
  });

  test('connection option needs timezone Z', async () => {
    for (const timezone of ['America/New_York', '+02:00', 'local', 'auto']) {
      try {
        await createConnection({ utcDates: true, timezone });
        throw new Error('must have thrown error');
      } catch (err) {
        assert.isTrue(err instanceof RangeError, err.message);
        assert.isTrue(err.message.includes("utcDates needs the timezone option to be 'Z'"));
      }
    }
    for (const timezone of ['Z', 'UTC', 'Etc/UTC', '+00:00']) {
      const utcConn = await createConnection({ utcDates: true, timezone });
      const rows = await utcConn.query('SELECT @@time_zone tz');
      assert.equal(rows[0].tz, '+00:00');
      await utcConn.end();
    }
  });

  test('values are read in UTC, text and binary protocol', async ({ skip }) => {
    if (!supported) return skip();
    assert.deepEqual(await conn.query(select), expected);
    assert.deepEqual(await conn.execute(select), expected);
    const asArray = expected.map((row) => [row.id, row.d, row.dt, row.ts]);
    assert.deepEqual(await conn.query({ sql: select, rowsAsArray: true }), asArray);
    assert.deepEqual(await conn.execute({ sql: select, rowsAsArray: true }), asArray);
  });

  test('query option', async ({ skip }) => {
    if (!supported) return skip();
    // the timezone of the session is not UTC for this connection: TIMESTAMP values are not compared
    const expectedDates = expected.map((row) => ({ id: row.id, d: row.d, dt: row.dt }));
    const sql = 'SELECT id, d, dt FROM table_date_utc ORDER BY id';
    assert.deepEqual(await localConn.query({ sql, utcDates: true }), expectedDates);
    assert.deepEqual(await localConn.execute({ sql, utcDates: true }), expectedDates);

    // the timezone of Node.js is used without the option
    const local = (await localConn.query(sql))[0];
    assert.equal(local.d.getTime(), new Date(2024, 1, 29).getTime());
    assert.equal(local.dt.getTime(), new Date(2024, 1, 29, 12, 34, 56, 789).getTime());
    const off = (await conn.query({ sql, utcDates: false }))[0];
    assert.equal(off.dt.getTime(), new Date(2024, 1, 29, 12, 34, 56, 789).getTime());
  });

  test('dateStrings has precedence', async ({ skip }) => {
    if (!supported) return skip();
    const first = {
      id: 1,
      d: '2024-02-29',
      dt: '2024-02-29 12:34:56.789123',
      ts: '2024-02-29 12:34:56.789'
    };
    const sql = 'SELECT * FROM table_date_utc WHERE id = 1';
    assert.deepEqual(await conn.query({ sql, dateStrings: true }), [first]);
    assert.deepEqual(await conn.execute({ sql, dateStrings: true }), [first]);
  });

  test('a month or a day set to zero is not a date', async ({ skip }) => {
    if (!supported) return skip();
    const sql = "SELECT CAST('2024-00-10' AS DATE) d, CAST('2024-10-00 10:00:00' AS DATETIME) dt";
    for (const rows of [await conn.query(sql), await conn.execute(sql)]) {
      // not permitted with sql_mode NO_ZERO_IN_DATE: the value is null then
      if (rows[0].d !== null) assert.isTrue(Number.isNaN(rows[0].d.getTime()));
      if (rows[0].dt !== null) assert.isTrue(Number.isNaN(rows[0].dt.getTime()));
    }
  });

  test('typeCast', async ({ skip }) => {
    if (!supported) return skip();
    const typeCast = (column, next) => {
      if (column.type === 'DATE') return column.date();
      if (column.type === 'DATETIME' || column.type === 'TIMESTAMP') return column.datetime();
      return next();
    };
    assert.deepEqual(await conn.query({ sql: select, typeCast }), expected);
    assert.deepEqual(await conn.execute({ sql: select, typeCast }), expected);
  });

  test('Date parameters are sent in UTC', async ({ skip }) => {
    if (!supported) return skip();
    const date = new Date('2024-02-29T23:30:15.042Z');
    const noMs = new Date('1999-12-31T23:59:59.000Z');
    const stored = [
      { id: 1, d: '2024-02-29', dt: '2024-02-29 23:30:15.042000', ts: '2024-02-29 23:30:15.042' },
      { id: 2, d: '1999-12-31', dt: '1999-12-31 23:59:59.000000', ts: '1999-12-31 23:59:59.000' }
    ];
    const insert = 'INSERT INTO table_date_utc2 VALUES (?, ?, ?, ?)';
    const read = { sql: 'SELECT * FROM table_date_utc2 ORDER BY id', dateStrings: true };

    await conn.query('DROP TABLE IF EXISTS table_date_utc2');
    await conn.query(
      'CREATE TABLE table_date_utc2 (id int, d DATE, dt DATETIME(6), ts TIMESTAMP(3) NULL DEFAULT NULL)'
    );
    try {
      // text protocol
      await conn.query(insert, [1, date, date, date]);
      await conn.query(insert, [2, noMs, noMs, noMs]);
      assert.deepEqual(await conn.query(read), stored);

      // binary protocol
      await conn.query('TRUNCATE TABLE table_date_utc2');
      await conn.execute(insert, [1, date, date, date]);
      await conn.execute(insert, [2, noMs, noMs, noMs]);
      assert.deepEqual(await conn.query(read), stored);

      // batch
      await conn.query('TRUNCATE TABLE table_date_utc2');
      await conn.batch(insert, [
        [1, date, date, date],
        [2, noMs, noMs, noMs]
      ]);
      assert.deepEqual(await conn.query(read), stored);

      // same instants are read back
      const rows = await conn.query('SELECT dt, ts FROM table_date_utc2 ORDER BY id');
      assert.deepEqual(rows, [
        { dt: date, ts: date },
        { dt: noMs, ts: noMs }
      ]);

      // escape, and a query option
      assert.equal(conn.escape(date), "'2024-02-29 23:30:15.042'");
      assert.equal(conn.escape(noMs), "'1999-12-31 23:59:59'");
      await conn.query('TRUNCATE TABLE table_date_utc2');
      await localConn.query({ sql: insert, utcDates: true }, [1, date, date, null]);
      await localConn.execute({ sql: insert, utcDates: true }, [2, noMs, noMs, null]);
      assert.deepEqual(
        await conn.query({ sql: 'SELECT id, d, dt FROM table_date_utc2 ORDER BY id', dateStrings: true }),
        stored.map((row) => ({ id: row.id, d: row.d, dt: row.dt }))
      );
    } finally {
      await conn.query('DROP TABLE IF EXISTS table_date_utc2');
    }
  });

  test('year with less than 4 digits is the same year in text and binary protocol', async ({ skip }) => {
    if (!supported) return skip();
    // a 2 digits year in a datetime literal would be 19xx or 20xx for the server
    const sql = 'SELECT CAST(CAST(? AS DATETIME(3)) AS CHAR) v';
    for (const year of ['0005', '0050', '0075', '0099', '0100', '0999']) {
      const date = new Date(`${year}-03-04T05:06:07.890Z`);
      const value = [{ v: `${year}-03-04 05:06:07.890` }];
      assert.deepEqual(await conn.query(sql, [date]), value, `text protocol, year ${year}`);
      assert.deepEqual(await conn.execute(sql, [date]), value, `binary protocol, year ${year}`);
      // without utcDates, values depend on the timezone, but not on the protocol
      assert.deepEqual(await localConn.query(sql, [date]), await localConn.execute(sql, [date]), `local, year ${year}`);
    }
  });

  test('query option applies to the Date values of an array or of an object', async ({ skip }) => {
    if (!supported) return skip();
    const date = new Date('2024-02-29T23:30:15.000Z');
    let rows = await localConn.query({ sql: 'SELECT CAST(LEAST(?) AS CHAR) v', utcDates: true }, [[date, date]]);
    assert.equal(rows[0].v, '2024-2-29 23:30:15');

    await conn.query('DROP TABLE IF EXISTS table_date_utc3');
    await conn.query('CREATE TABLE table_date_utc3 (id int, dt DATETIME)');
    try {
      await localConn.query(
        { sql: 'INSERT INTO table_date_utc3 SET ?', utcDates: true, permitSetMultiParamEntries: true },
        [{ id: 1, dt: date }]
      );
      rows = await conn.query({ sql: 'SELECT * FROM table_date_utc3', dateStrings: true });
      assert.deepEqual(rows, [{ id: 1, dt: '2024-02-29 23:30:15' }]);
    } finally {
      await conn.query('DROP TABLE IF EXISTS table_date_utc3');
    }
  });
});
