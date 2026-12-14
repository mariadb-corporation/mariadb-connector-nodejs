//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as base from '../base.js';
import * as Capabilities from '../../lib/const/capabilities.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { createConnection } from '../base.js';
import Conf from '../conf.js';

describe.concurrent('TypeCast', () => {
  let serverPermitExtendedMetas;
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
    serverPermitExtendedMetas = (shareConn.info.serverCapabilities & Capabilities.MARIADB_CLIENT_EXTENDED_METADATA) > 0;
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
  });

  const changeCaseCast = (column, next) => {
    if (column.type === 'VAR_STRING') {
      const val = column.string();
      if (column.name().startsWith('upp')) return val.toUpperCase();
      if (column.name().startsWith('low')) return val.toLowerCase();
      return val;
    }
    return next();
  };

  test('query level typecast function', async function () {
    const rows = await shareConn.query({
      sql: "SELECT 'blaBLA' as upper, 'blaBLA' as lower, 'blaBLA' as std, '1' as r",
      typeCast: changeCaseCast
    });
    assert.deepEqual(rows, [{ upper: 'BLABLA', lower: 'blabla', std: 'blaBLA', r: '1' }]);
    const rows2 = await shareConn.query({
      sql: "SELECT 'blaBLA' as upper, 'blaBLA' as lower, 'blaBLA' as std, '1' as r",
      typeCast: changeCaseCast,
      rowsAsArray: true
    });
    assert.deepEqual(rows2, [['BLABLA', 'blabla', 'blaBLA', '1']]);
  });

  test('query level typecast function execute', async function () {
    const rows = await shareConn.execute({
      sql: "SELECT 'blaBLA' as upper, 'blaBLA' as lower, 'blaBLA' as std, '1' as r",
      typeCast: changeCaseCast
    });
    assert.deepEqual(rows, [{ upper: 'BLABLA', lower: 'blabla', std: 'blaBLA', r: '1' }]);
  });

  test('connection level typecast function', async function () {
    const conn = await base.createConnection({ typeCast: changeCaseCast });
    const rows = await conn.query("SELECT 'blaBLA' as upper, 'blaBLA' as lower, 'blaBLA' as std, '1' as r");
    assert.deepEqual(rows, [{ upper: 'BLABLA', lower: 'blabla', std: 'blaBLA', r: '1' }]);
    await conn.end();
  }, 5000);

  test('connection level typecast function execute', async function () {
    const conn = await base.createConnection({ typeCast: changeCaseCast });
    const rows = await conn.execute("SELECT 'blaBLA' as upper, 'blaBLA' as lower, 'blaBLA' as std, '1' as r");
    assert.deepEqual(rows, [{ upper: 'BLABLA', lower: 'blabla', std: 'blaBLA', r: '1' }]);
    await conn.end();
  }, 5000);

  test('compatibility automatic cast', async function () {
    const conn = await base.createConnection({ typeCast: true });
    const rows = await conn.query("SELECT '1' as r");
    assert.deepEqual(rows, [{ r: '1' }]);
    await conn.end();
  }, 5000);

  test('compatibility automatic cast execute', async function () {
    const conn = await base.createConnection({ typeCast: true });
    const rows = await conn.execute("SELECT '1' as r");
    assert.deepEqual(rows, [{ r: '1' }]);
    await conn.end();
  }, 5000);

  test('cast fields', async function () {
    const checkCaseType = (field, next) => {
      assert.equal(field.type, 'VAR_STRING');
      assert.equal(field.columnLength, shareConn.info.collation.maxLength * 6);
      return next();
    };
    const rows = await shareConn.query({
      sql: "SELECT 'blaBLA' as upper",
      typeCast: checkCaseType
    });
    assert.deepEqual(rows, [{ upper: 'blaBLA' }]);
  });

  test('cast fields execute', async function () {
    const checkCaseType = (field, next) => {
      assert.equal(field.type, 'VAR_STRING');
      assert.equal(field.columnLength, base.utf8Collation() ? 24 : 6);
      return next();
    };
    const rows = await shareConn.execute({
      sql: "SELECT 'blaBLA' as upper",
      typeCast: checkCaseType
    });
    assert.deepEqual(rows, [{ upper: 'blaBLA' }]);
  });

  test('TINY(1) to boolean cast', async function () {
    const tinyToBoolean = (column, next) => {
      if (column.type === 'TINY' && column.columnLength === 1) {
        const val = column.tiny();
        return val === null ? null : val === 1;
      }
      if (column.type === 'SHORT') {
        const val = column.short();
        return val === null ? null : val + 1;
      }
      if (column.type === 'INT') {
        const val = column.int();
        return val === null ? null : val + 1;
      }
      return next();
    };
    const conn = await base.createConnection({ typeCast: tinyToBoolean });
    await conn.query('DROP TABLE IF EXISTS tinyToBool');
    await conn.query('CREATE TABLE tinyToBool(b1 TINYINT(1), b2 TINYINT(2), b3 SMALLINT, b4 INT)');
    await conn.beginTransaction();
    await conn.query('INSERT INTO tinyToBool VALUES (0,0,0,0), (1,1,1,1), (2,2,2,2), (null,null,null,null)');
    let rows = await conn.query('SELECT * from tinyToBool');
    assert.deepEqual(rows, [
      { b1: false, b2: 0, b3: 1, b4: 1 },
      { b1: true, b2: 1, b3: 2, b4: 2 },
      { b1: false, b2: 2, b3: 3, b4: 3 },
      { b1: null, b2: null, b3: null, b4: null }
    ]);
    rows = await conn.execute('SELECT * from tinyToBool');
    assert.deepEqual(rows, [
      { b1: false, b2: 0, b3: 1, b4: 1 },
      { b1: true, b2: 1, b3: 2, b4: 2 },
      { b1: false, b2: 2, b3: 3, b4: 3 },
      { b1: null, b2: null, b3: null, b4: null }
    ]);
    await conn.end();
  });

  test('long cast', async function () {
    const longCast = (column, next) => {
      if (column.type === 'TINY' && column.columnLength === 1) {
        const val = column.tiny();
        return val == null ? null : Number(val);
      }
      if (column.type === 'VAR_STRING') {
        const val = column.string();
        return val == null ? null : Number(val);
      }
      return next();
    };
    const conn = await base.createConnection({ typeCast: longCast });
    await conn.query('DROP TABLE IF EXISTS stupidCast');
    await conn.query('CREATE TABLE stupidCast(b1 TINYINT(1), b2 varchar(3))');
    await conn.beginTransaction();
    await conn.query("INSERT INTO stupidCast VALUES (0,'0.1'), (1,'1.1')," + " (2,'2.2'), (null,null)");
    const expected = [
      { b1: 0, b2: 0.1 },
      { b1: 1, b2: 1.1 },
      { b1: 2, b2: 2.2 },
      { b1: null, b2: null }
    ];
    let rows = await conn.query('SELECT * from stupidCast');
    assert.deepEqual(rows, expected);
    rows = await conn.execute('SELECT * from stupidCast');
    assert.deepEqual(rows, expected);
    await conn.end();
  }, 5000);

  const ALL_TYPES_DDL =
    'ti TINYINT, uti TINYINT UNSIGNED, si SMALLINT, usi SMALLINT UNSIGNED, ' +
    'mi MEDIUMINT, umi MEDIUMINT UNSIGNED, i INT, ui INT UNSIGNED, ' +
    'bi BIGINT, ubi BIGINT UNSIGNED, yr YEAR, fl FLOAT, dbl DOUBLE, ' +
    'de DECIMAL(10,2), dt DATE, dtt DATETIME, tm TIME, vc VARCHAR(20)';
  const ALL_TYPES_VALUES =
    '(-128, 255, -32768, 65535, -8388608, 16777215, -2147483648, 4294967295, ' +
    '-9223372036854775808, 18446744073709551615, 2024, 1.5, 1234.5678, 12.34, ' +
    "'2020-02-29', '2020-02-29 12:13:14', '10:20:30', 'hello'), " +
    '(null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null)';

  // The binary protocol only length-encodes variable-length values, so string()/buffer() must
  // decode each fixed-width type natively. Getting this wrong also desynchronizes the packet
  // cursor, corrupting every subsequent column of the row - hence asserting on a wide row.
  test('string cast of every type is identical in text and binary protocol', async function () {
    const conn = await base.createConnection({ typeCast: (column, next) => column.string() });
    await conn.query('DROP TABLE IF EXISTS castAllTypes');
    await conn.query(`CREATE TABLE castAllTypes(${ALL_TYPES_DDL})`);
    await conn.beginTransaction();
    await conn.query(`INSERT INTO castAllTypes VALUES ${ALL_TYPES_VALUES}`);

    const expected = [
      {
        ti: '-128',
        uti: '255',
        si: '-32768',
        usi: '65535',
        mi: '-8388608',
        umi: '16777215',
        i: '-2147483648',
        ui: '4294967295',
        bi: '-9223372036854775808',
        ubi: '18446744073709551615',
        yr: '2024',
        fl: '1.5',
        dbl: '1234.5678',
        de: '12.34',
        dt: '2020-02-29',
        dtt: '2020-02-29 12:13:14',
        tm: '10:20:30',
        vc: 'hello'
      },
      {
        ti: null,
        uti: null,
        si: null,
        usi: null,
        mi: null,
        umi: null,
        i: null,
        ui: null,
        bi: null,
        ubi: null,
        yr: null,
        fl: null,
        dbl: null,
        de: null,
        dt: null,
        dtt: null,
        tm: null,
        vc: null
      }
    ];

    assert.deepEqual(await conn.query('SELECT * from castAllTypes'), expected);
    assert.deepEqual(await conn.execute('SELECT * from castAllTypes'), expected);
    await conn.end();
  }, 5000);

  test('buffer cast of every type is identical in text and binary protocol', async function () {
    const conn = await base.createConnection({
      typeCast: (column, next) => {
        const buf = column.buffer();
        return buf == null ? null : buf.toString('latin1');
      }
    });
    await conn.query('DROP TABLE IF EXISTS castAllTypesBuf');
    await conn.query(`CREATE TABLE castAllTypesBuf(${ALL_TYPES_DDL})`);
    await conn.beginTransaction();
    await conn.query(`INSERT INTO castAllTypesBuf VALUES ${ALL_TYPES_VALUES}`);

    const textRows = await conn.query('SELECT * from castAllTypesBuf');
    const binaryRows = await conn.execute('SELECT * from castAllTypesBuf');
    assert.deepEqual(binaryRows, textRows);
    assert.equal(textRows[0].i, '-2147483648');
    assert.equal(textRows[0].ubi, '18446744073709551615');
    await conn.end();
  }, 5000);

  test('numeric accessors honour column signedness', async function () {
    const numCast = (column, next) => {
      if (column.type === 'INT') return column.int();
      if (column.type === 'BIGINT') return column.long();
      if (column.type === 'DOUBLE') return column.float();
      return next();
    };
    const conn = await base.createConnection({ typeCast: numCast });
    await conn.query('DROP TABLE IF EXISTS castUnsigned');
    await conn.query('CREATE TABLE castUnsigned(i INT UNSIGNED, bi BIGINT UNSIGNED, dbl DOUBLE)');
    await conn.beginTransaction();
    await conn.query('INSERT INTO castUnsigned VALUES (4294967295, 18446744073709551615, 1234.5678)');

    const expected = [{ i: 4294967295, bi: 18446744073709551615n, dbl: 1234.5678 }];
    assert.deepEqual(await conn.query('SELECT * from castUnsigned'), expected);
    assert.deepEqual(await conn.execute('SELECT * from castUnsigned'), expected);
    await conn.end();
  }, 5000);

  test('date cast', async function () {
    const longCast = (column, next) => {
      if (column.type === 'TIMESTAMP' || column.type === 'DATETIME') {
        let da = column.datetime();
        return da == null ? null : da.getMinutes();
      }
      if (column.type === 'DATE') {
        let da = column.date();
        return da == null ? null : da.getMonth() + 1;
      }
      return next();
    };
    const conn = await base.createConnection({ typeCast: longCast });
    await conn.query('DROP TABLE IF EXISTS stupidCast2');
    await conn.query('CREATE TABLE stupidCast2(b1 DATETIME default null,b2 DATE default null)');
    await conn.beginTransaction();
    await conn.query(
      'INSERT INTO stupidCast2 VALUES ' +
        "('1999-01-31 12:13:14.000', '1999-01-31'), " +
        "('1999-01-31 12:16:15', '1999-02-15')" +
        ', (null, null)'
    );
    let rows = await conn.query('SELECT * from stupidCast2');
    const expected = [
      { b1: 13, b2: 1 },
      { b1: 16, b2: 2 },
      { b1: null, b2: null }
    ];
    assert.deepEqual(rows, expected);
    rows = await conn.execute('SELECT * from stupidCast2');
    assert.deepEqual(rows, expected);
    await conn.end();
  }, 5000);

  test('geometry cast', async function () {
    const longCast = (column, next) => {
      if (column.type === 'BINARY') {
        return column.geometry();
      }
      return next();
    };
    const conn = await base.createConnection({ typeCast: longCast });
    await conn.query('DROP TABLE IF EXISTS stupidCast3');
    await conn.beginTransaction();
    await conn.query('CREATE TABLE stupidCast3(b1 POINT)');
    await conn.query('INSERT INTO stupidCast3 VALUES (?), (?),(null)', [
      {
        type: 'Point',
        coordinates: [10, 10]
      },
      {
        type: 'Point',
        coordinates: [20, 10]
      }
    ]);
    const expected = [
      {
        b1: {
          type: 'Point',
          coordinates: [10, 10]
        }
      },
      {
        b1: {
          type: 'Point',
          coordinates: [20, 10]
        }
      },
      {
        b1: serverPermitExtendedMetas ? { type: 'Point' } : null
      }
    ];
    let rows = await conn.query('SELECT * from stupidCast3');
    assert.deepEqual(rows, expected);
    rows = await conn.execute('SELECT * from stupidCast3');
    assert.deepEqual(rows, expected);
    await conn.end();
  }, 5000);

  // column methods and default decoder are prepared once for a result-set: each value must be read from its own row
  test('typeCast on many rows with NULL values', async function () {
    const conn = await createConnection();
    await conn.query('DROP TABLE IF EXISTS typeCastRows');
    await conn.query('CREATE TABLE typeCastRows(id int, s varchar(20), n int, d decimal(10,2))');
    const expected = [];
    const values = [];
    for (let i = 0; i < 200; i++) {
      const row = {
        id: i,
        s: i % 3 === 0 ? null : 'val' + i,
        n: i % 4 === 0 ? null : i * 10,
        d: i % 5 === 0 ? null : (i + 0.25).toFixed(2)
      };
      expected.push(row);
      values.push([row.id, row.s, row.n, row.d]);
    }
    await conn.batch('INSERT INTO typeCastRows VALUES (?, ?, ?, ?)', values);
    const sql = 'SELECT * FROM typeCastRows ORDER BY id';

    // default decoder for each value
    const useNext = (column, next) => next();
    assert.deepEqual(await conn.query({ sql, typeCast: useNext }), expected);
    assert.deepEqual(await conn.execute({ sql, typeCast: useNext }), expected);
    assert.deepEqual(await conn.query({ sql, typeCast: useNext, rowsAsArray: true }), values);
    assert.deepEqual(await conn.execute({ sql, typeCast: useNext, rowsAsArray: true }), values);

    // column methods
    const useMethods = (column, next) => {
      switch (column.name()) {
        case 'id':
          return column.int();
        case 's':
          return column.string();
        case 'n': {
          const val = column.int();
          return val === null ? 'none' : val + 1;
        }
        default:
          return column.decimal();
      }
    };
    const expectedMethods = expected.map((row) => ({ ...row, n: row.n === null ? 'none' : row.n + 1 }));
    assert.deepEqual(await conn.query({ sql, typeCast: useMethods }), expectedMethods);
    assert.deepEqual(await conn.execute({ sql, typeCast: useMethods }), expectedMethods);

    // same prepared statement, whose columns are kept, with another typeCast for each execution
    const prepared = await conn.prepare(sql);
    assert.deepEqual(await prepared.execute([], { typeCast: useMethods }), expectedMethods);
    assert.deepEqual(await prepared.execute([], { typeCast: useNext }), expected);
    assert.deepEqual(await prepared.execute([]), expected);
    assert.deepEqual(await prepared.execute([], { typeCast: useMethods }), expectedMethods);
    prepared.close();

    // many result-sets
    const multi = await createConnection({ multipleStatements: true, typeCast: useMethods });
    const res = await multi.query(`${sql}; SELECT 'a' s, 5 n; ${sql}`);
    assert.deepEqual(res[0], expectedMethods);
    assert.deepEqual(res[1], [{ s: 'a', n: 6 }]);
    assert.deepEqual(res[2], expectedMethods);
    await multi.end();

    await conn.query('DROP TABLE typeCastRows');
    await conn.end();
  }, 10000);
});
