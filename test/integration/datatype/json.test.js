//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { createConnection, createCallbackConnection } from '../../base.js';
import * as Capabilities from '../../../lib/const/capabilities.js';
import { assert, describe, test, it, beforeAll, afterAll } from 'vitest';
import Conf from '../../conf.js';
describe.concurrent('json', () => {
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
  });
  test('json escape', async function () {
    const buf = { id: 2, val: "t'est" };
    assert.equal(shareConn.escape(buf), '\'{\\"id\\":2,\\"val\\":\\"t\'\'est\\"}\'');

    const rows = await shareConn.query(' SELECT ' + shareConn.escape(buf) + ' t');
    assert.deepEqual(rows, [{ t: '{"id":2,"val":"t\'est"}' }]);
  });

  test('insert json format', async ({ skip }) => {
    //server permit JSON format
    if (
      (shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(10, 2, 7)) ||
      (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 8))
    ) {
      skip();
      return;
    }
    await testJsonInsertFormat(shareConn, false, true);
    const con = await createConnection({ charset: 'latin7' });
    await testJsonInsertFormat(con, false, true);
    await con.end();

    const con2 = await createConnection({ charset: 'latin7', jsonStrings: true });
    await testJsonInsertFormat(con2, true, true);
    await con2.end();

    const con3 = await createConnection({ charset: 'latin7', jsonStrings: true, autoJsonMap: false });
    await testJsonInsertFormat(con3, true, false);
    await con3.end();
  });

  const testJsonInsertFormat = async function (conn, jsonStrings, autoJsonMap) {
    const serverPermitExtendedMetas =
      (conn.info.serverCapabilities & Capabilities.MARIADB_CLIENT_EXTENDED_METADATA) > 0;

    const obj = { id: 2, val: 'tes\\t' };
    const obj2 = { id: 3, val: 'test3' };
    await conn.query('DROP TABLE IF EXISTS `test-json-insert-type`');
    await conn.query('CREATE TABLE `test-json-insert-type` (val1 JSON)');
    await conn.beginTransaction();
    await conn.query(
      {
        stringifyObjects: true,
        sql: 'INSERT INTO `test-json-insert-type` values (?)'
      },
      [obj]
    );
    await conn.execute(
      {
        stringifyObjects: true,
        sql: 'INSERT INTO `test-json-insert-type` values (?)'
      },
      [obj]
    );
    await conn.query('INSERT INTO `test-json-insert-type` values (?)', [JSON.stringify(obj2)]);
    await conn.execute('INSERT INTO `test-json-insert-type` values (?)', [JSON.stringify(obj2)]);
    let rows = await conn.query('SELECT * FROM `test-json-insert-type`');
    if (
      (!serverPermitExtendedMetas && conn.info.isMariaDB()) ||
      jsonStrings ||
      (conn.info.isMariaDB() && !autoJsonMap)
    ) {
      const val1 = JSON.parse(rows[0].val1);
      const val2 = JSON.parse(rows[1].val1);
      const val3 = JSON.parse(rows[2].val1);
      const val4 = JSON.parse(rows[3].val1);
      assert.equal(val1.id, 2);
      assert.equal(val1.val, 'tes\\t');
      assert.equal(val2.id, 2);
      assert.equal(val2.val, 'tes\\t');
      assert.equal(val3.id, 3);
      assert.equal(val3.val, 'test3');
      assert.equal(val4.id, 3);
      assert.equal(val4.val, 'test3');
    } else {
      assert.equal(rows[0]['val1'].id, 2);
      assert.equal(rows[0].val1.val, 'tes\\t');
      assert.equal(rows[1].val1.id, 2);
      assert.equal(rows[1].val1.val, 'tes\\t');
      assert.equal(rows[2].val1.id, 3);
      assert.equal(rows[2].val1.val, 'test3');
      assert.equal(rows[3].val1.id, 3);
      assert.equal(rows[3].val1.val, 'test3');
    }
    rows = await conn.execute('SELECT * FROM `test-json-insert-type`');
    if ((!serverPermitExtendedMetas && conn.info.isMariaDB()) || jsonStrings) {
      const val1 = JSON.parse(rows[0].val1);
      const val2 = JSON.parse(rows[1].val1);
      const val3 = JSON.parse(rows[2].val1);
      const val4 = JSON.parse(rows[3].val1);
      assert.equal(val1.id, 2);
      assert.equal(val1.val, 'tes\\t');
      assert.equal(val2.id, 2);
      assert.equal(val2.val, 'tes\\t');
      assert.equal(val3.id, 3);
      assert.equal(val3.val, 'test3');
      assert.equal(val4.id, 3);
      assert.equal(val4.val, 'test3');
    } else {
      assert.equal(rows[0]['val1'].id, 2);
      assert.equal(rows[0].val1.val, 'tes\\t');
      assert.equal(rows[1].val1.id, 2);
      assert.equal(rows[1].val1.val, 'tes\\t');
      assert.equal(rows[2].val1.id, 3);
      assert.equal(rows[2].val1.val, 'test3');
      assert.equal(rows[3].val1.id, 3);
      assert.equal(rows[3].val1.val, 'test3');
    }
    await conn.commit();
  };

  test('select json format', async ({ skip }) => {
    //server permit JSON format
    if (
      (shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(10, 2, 7)) ||
      (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 8))
    ) {
      skip();
      return;
    }

    const obj = { id: 2, val: 'test' };
    const jsonString = JSON.stringify(obj);
    const serverPermitExtendedMetas =
      (shareConn.info.serverCapabilities & Capabilities.MARIADB_CLIENT_EXTENDED_METADATA) > 0;
    await shareConn.query('DROP TABLE IF EXISTS `test-json-return-type`');
    await shareConn.query('CREATE TABLE `test-json-return-type` (val1 JSON, val2 LONGTEXT, val3 LONGBLOB)');
    await shareConn.beginTransaction();
    await shareConn.query(
      "INSERT INTO `test-json-return-type` values ('" + jsonString + "','" + jsonString + "','" + jsonString + "')"
    );
    let rows = await shareConn.query('SELECT * FROM `test-json-return-type`');
    if (shareConn.info.isMariaDB()) {
      if (serverPermitExtendedMetas) {
        assert.deepEqual(rows[0].val1, obj);
      } else {
        assert.equal(rows[0].val1, jsonString);
      }
    } else {
      assert.equal(rows[0].val1.id, 2);
      assert.equal(rows[0].val1.val, 'test');
    }
    assert.equal(rows[0].val2, jsonString);
    assert.equal(rows[0].val3, jsonString);

    rows = await shareConn.execute('SELECT * FROM `test-json-return-type`');
    if (shareConn.info.isMariaDB()) {
      if (serverPermitExtendedMetas) {
        assert.deepEqual(rows[0].val1, obj);
      } else {
        assert.equal(rows[0].val1, jsonString);
      }
    } else {
      assert.equal(rows[0].val1.id, 2);
      assert.equal(rows[0].val1.val, 'test');
    }
    assert.equal(rows[0].val2, jsonString);
    assert.equal(rows[0].val3, jsonString);
    await shareConn.commit();
  });

  test('disable json format', async ({ skip }) => {
    //server permit JSON format
    const serverPermitExtendedMetas =
      (shareConn.info.serverCapabilities & Capabilities.MARIADB_CLIENT_EXTENDED_METADATA) > 0;
    if ((shareConn.info.isMariaDB() && serverPermitExtendedMetas) || !shareConn.info.isMariaDB()) {
      skip();
      return;
    }
    const conn = await createConnection({ autoJsonMap: false });
    const obj = { id: 2, val: 'test' };
    const jsonString = JSON.stringify(obj);
    await conn.query('DROP TABLE IF EXISTS `test-json-return-type2`');
    await conn.query('CREATE TABLE `test-json-return-type2` (val1 JSON, val2 LONGTEXT, val3 LONGBLOB)');
    await conn.beginTransaction();
    await conn.query(
      "INSERT INTO `test-json-return-type2` values ('" + jsonString + "','" + jsonString + "','" + jsonString + "')"
    );

    let rows = await conn.query('SELECT * FROM `test-json-return-type2`');
    assert.equal(rows[0].val1, jsonString);
    assert.equal(rows[0].val2, jsonString);
    assert.equal(rows[0].val3, jsonString);

    rows = await conn.execute('SELECT * FROM `test-json-return-type2`');
    assert.equal(rows[0].val1, jsonString);
    assert.equal(rows[0].val2, jsonString);
    assert.equal(rows[0].val3, jsonString);

    await conn.end();
  });

  // JSON_ARRAYAGG() cuts its result at group_concat_max_len with a warning only: of the 3 rows, the second one has
  // the value `[2,2,]`, that the server still announces as JSON.
  // Values of that group are all the same, since the order in which they are aggregated is not defined.
  const cutJsonSql =
    'SELECT t.g AS id, JSON_ARRAYAGG(t.a) AS j FROM (SELECT 1 g, 1 a UNION ALL SELECT 2, 2 UNION ALL SELECT 2, 2 ' +
    'UNION ALL SELECT 2, 2 UNION ALL SELECT 2, 2 UNION ALL SELECT 3, 3) t GROUP BY t.g ORDER BY t.g';

  // Connection on which cutJsonSql returns an invalid JSON value, null when the server does not return one.
  const invalidJsonConnection = async (create = createConnection) => {
    const check = await createConnection({ autoJsonMap: false });
    try {
      await check.query('SET SESSION group_concat_max_len = 4');
      const rows = await check.query(cutJsonSql);
      if (!rows.meta[1].isDataTypeFormatJson() || rows[1].j !== '[2,2,]') return null;
    } catch (e) {
      // server without JSON_ARRAYAGG
      return null;
    } finally {
      await check.end();
    }
    return create({ initSql: 'SET SESSION group_concat_max_len = 4' });
  };

  const assertInvalidJsonError = (err) => {
    assert.equal(err.code, 'ER_PARSING_JSON');
    assert.equal(err.errno, 45067);
    assert.equal(err.sqlState, '22032');
    assert.isFalse(err.fatal);
    assert.isTrue(err.message.includes('invalid JSON value'), err.message);
  };

  test('invalid JSON value rejects query', async ({ skip }) => {
    const conn = await invalidJsonConnection();
    if (!conn) return skip();
    try {
      let err = null;
      try {
        await conn.query(cutJsonSql);
      } catch (e) {
        err = e;
      }
      assert.isNotNull(err, 'must have thrown error');
      assertInvalidJsonError(err);
      assert.isTrue(err.sql.includes('JSON_ARRAYAGG'));

      // result-set has been read to the end: connection is still usable
      assert.deepEqual(await conn.query("SELECT '1' as t"), [{ t: '1' }]);

      // value is returned as it is when not parsed
      const rows = await conn.query({ sql: cutJsonSql, autoJsonMap: false });
      assert.deepEqual(rows, [
        { id: 1, j: '[1]' },
        { id: 2, j: '[2,2,]' },
        { id: 3, j: '[3]' }
      ]);
    } finally {
      await conn.end();
    }
  });

  test('invalid JSON value rejects execute', async ({ skip }) => {
    const conn = await invalidJsonConnection();
    if (!conn) return skip();
    try {
      let err = null;
      try {
        await conn.execute(cutJsonSql);
      } catch (e) {
        err = e;
      }
      assert.isNotNull(err, 'must have thrown error');
      assertInvalidJsonError(err);
      assert.deepEqual(await conn.execute("SELECT '1' as t"), [{ t: '1' }]);
    } finally {
      await conn.end();
    }
  });

  test('invalid JSON value with callback', async ({ skip }) => {
    const conn = await invalidJsonConnection(createCallbackConnection);
    if (!conn) return skip();
    await new Promise((resolve, reject) => {
      conn.query(cutJsonSql, (err, rows) => {
        try {
          assert.isUndefined(rows);
          assertInvalidJsonError(err);
        } catch (e) {
          conn.end();
          return reject(e);
        }
        conn.query("SELECT '1' as t", (err2, rows2) => {
          conn.end();
          if (err2) return reject(err2);
          try {
            assert.deepEqual(rows2, [{ t: '1' }]);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
      });
    });
  });

  test('invalid JSON value ends stream in error', async ({ skip }) => {
    const conn = await invalidJsonConnection();
    if (!conn) return skip();
    try {
      // rows before the faulty one, then the error
      const rows = [];
      let err = null;
      try {
        for await (const row of conn.queryStream(cutJsonSql)) rows.push(row);
      } catch (e) {
        err = e;
      }
      assert.deepEqual(rows, [{ id: 1, j: [1] }]);
      assert.isNotNull(err, 'must have thrown error');
      assertInvalidJsonError(err);
      assert.deepEqual(await conn.query("SELECT '1' as t"), [{ t: '1' }]);

      // same with events: one error, no row after it
      const received = await new Promise((resolve) => {
        const events = [];
        conn
          .queryStream(cutJsonSql)
          .on('error', (e) => events.push(e.code))
          .on('data', (row) => events.push(row.id))
          .on('end', () => resolve(events));
      });
      assert.deepEqual(received, [1, 'ER_PARSING_JSON']);
      assert.deepEqual(await conn.query("SELECT '1' as t"), [{ t: '1' }]);
    } finally {
      await conn.end();
    }
  });

  test('invalid JSON value ends callback stream in error', async ({ skip }) => {
    const conn = await invalidJsonConnection(createCallbackConnection);
    if (!conn) return skip();
    try {
      const rows = [];
      let err = null;
      try {
        for await (const row of conn.queryStream(cutJsonSql)) rows.push(row);
      } catch (e) {
        err = e;
      }
      assert.deepEqual(rows, [{ id: 1, j: [1] }]);
      assert.isNotNull(err, 'must have thrown error');
      assertInvalidJsonError(err);
      const res = await new Promise((resolve, reject) =>
        conn.query("SELECT '1' as t", (err2, rows2) => (err2 ? reject(err2) : resolve(rows2)))
      );
      assert.deepEqual(res, [{ t: '1' }]);
    } finally {
      conn.end();
    }
  });

  test('invalid JSON value ends prepared statement stream in error', async ({ skip }) => {
    const conn = await invalidJsonConnection();
    if (!conn) return skip();
    try {
      const prepare = await conn.prepare(cutJsonSql);
      const rows = [];
      let err = null;
      try {
        for await (const row of prepare.executeStream()) rows.push(row);
      } catch (e) {
        err = e;
      }
      assert.deepEqual(rows, [{ id: 1, j: [1] }]);
      assert.isNotNull(err, 'must have thrown error');
      assertInvalidJsonError(err);
      prepare.close();
      assert.deepEqual(await conn.query("SELECT '1' as t"), [{ t: '1' }]);
    } finally {
      await conn.end();
    }
  });
});
