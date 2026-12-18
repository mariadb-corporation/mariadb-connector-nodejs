//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { createConnection } from '../../base.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import Conf from '../../conf.js';
describe.concurrent('string', () => {
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
  });
  test('String escape', async function () {
    assert.equal(shareConn.escape(null), 'NULL');
    assert.equal(shareConn.escape("let'g'o😊"), "'let''g''o😊'");
    const buf = "a'\nb\tc\rd\\e%_\u001a";
    assert.equal(shareConn.escape(buf), "'a''\\nb\\tc\\rd\\\\e%_\\Z'");
    let rows = await shareConn.query(' SELECT ' + shareConn.escape('\u0000\u001a') + ' t');
    assert.deepEqual(rows, [{ t: '\u0000\u001a' }]);
    rows = await shareConn.query(' SELECT ' + shareConn.escape(buf) + ' t');
    assert.deepEqual(rows, [{ t: buf }]);
  });

  test('utf8 buffer verification', async ({ skip }) => {
    const buf = Buffer.from([0xf0, 0x9f, 0xa4, 0x98, 0xf0, 0x9f, 0x92, 0xaa]); // 🤘💪
    await shareConn.query('DROP TABLE IF EXISTS buf_utf8_chars');
    await shareConn.query('CREATE TABLE buf_utf8_chars(tt text  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)');
    await shareConn.beginTransaction();
    await shareConn.query('INSERT INTO buf_utf8_chars VALUES (?)', buf);
    let results = await shareConn.query("SELECT _binary'🤘💪' t1, '🤘💪' t2, tt FROM buf_utf8_chars");
    assert.equal(results[0].t1, '🤘💪');
    assert.equal(results[0].t2, '🤘💪');
    assert.equal(results[0].tt, '🤘💪');
    await shareConn.execute('INSERT INTO buf_utf8_chars VALUES (?)', ['🤘🤖']);
    const rows = await shareConn.execute('SELECT ? t2, tt FROM buf_utf8_chars', ['🤖']);
    assert.equal(rows[0].tt, '🤘💪');
    assert.equal(rows[0].t2, '🤖');
    assert.equal(rows[1].tt, '🤘🤖');
    assert.equal(rows[1].t2, '🤖');

    await shareConn.query('INSERT INTO buf_utf8_chars VALUES (?)', [new String('🧸1')]);
    await shareConn.execute('INSERT INTO buf_utf8_chars VALUES (?)', [new String('🧸2')]);
    const rows2 = await shareConn.execute('SELECT tt FROM buf_utf8_chars', ['🤖']);
    assert.equal(rows2[2].tt, '🧸1');
    assert.equal(rows2[3].tt, '🧸2');
    await shareConn.commit();
  });

  test('utf8 strings', async ({ skip }) => {
    await shareConn.query('DROP TABLE IF EXISTS buf_utf8_string');
    await shareConn.query('CREATE TABLE buf_utf8_string(tt text  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci)');
    await shareConn.beginTransaction();

    //F0 9F 98 8E 😎 unicode 6 smiling face with sunglasses
    //F0 9F 8C B6 🌶 unicode 7 hot pepper
    //F0 9F 8E A4 🎤 unicode 8 no microphones
    //F0 9F A5 82 🥂 unicode 9 champagne glass
    await shareConn.query(
      'INSERT INTO buf_utf8_string values ' +
        "('hel\\'lo'), " +
        "('您好 (chinese)'), " +
        "('नमस्ते (Hindi)'), " +
        "('привет (Russian)'), " +
        "('😎🌶🎤🥂')"
    );
    let rows = await shareConn.query('SELECT * from buf_utf8_string');
    checkUtf8String(rows);
    rows = await shareConn.execute('SELECT * from buf_utf8_string');
    checkUtf8String(rows);
    await shareConn.commit();
  });

  const checkUtf8String = (res) => {
    assert.equal(res[0].tt, "hel'lo");
    assert.equal(res[1].tt, '您好 (chinese)');
    assert.equal(res[2].tt, 'नमस्ते (Hindi)');
    assert.equal(res[3].tt, 'привет (Russian)');
    assert.equal(res[4].tt, '😎🌶🎤🥂');
  };

  test('connection collation', async function () {
    const value = '©°';
    const collations = ['UTF8_GENERAL_CI', 'UTF8MB4_BIN', 'UTF8MB4_UNICODE_CI'];
    for (let i = 0; i < collations.length; i++) {
      const conn = await createConnection({ collation: collations[i] });
      let res = await conn.query('select ? as t', value);
      assert.strictEqual(res[0].t, value);
      res = await conn.execute('select ? as t', value);
      assert.strictEqual(res[0].t, value);

      conn.end();
    }
  }, 10000);

  test('table encoding not affecting query', async ({ skip }) => {
    const str = '財團法人資訊工業策進會';
    await shareConn.query('DROP TABLE IF EXISTS utf8_encoding_table');
    await shareConn.query('DROP TABLE IF EXISTS big5_encoding_table');
    await shareConn.query('CREATE TABLE utf8_encoding_table(t1 text) CHARSET utf8');
    await shareConn.query('CREATE TABLE big5_encoding_table(t2 text) CHARSET big5');
    await shareConn.beginTransaction();
    await shareConn.query('INSERT INTO utf8_encoding_table values (?)', [str]);
    await shareConn.query('INSERT INTO big5_encoding_table values (?)', [str]);
    let res = await shareConn.query('SELECT * from utf8_encoding_table, big5_encoding_table');
    assert.deepEqual(res, [{ t1: str, t2: str }]);
    res = await shareConn.execute('SELECT * from utf8_encoding_table, big5_encoding_table');
    assert.deepEqual(res, [{ t1: str, t2: str }]);
    await shareConn.commit();
  });

  test('string escape', async () => {
    await shareConn.query('DROP TABLE IF EXISTS escape_utf8_string');
    await shareConn.query('CREATE TABLE escape_utf8_string(tt text) CHARSET utf8');
    await shareConn.beginTransaction();
    await shareConn.query('INSERT INTO escape_utf8_string values (?)', ['a \'b\\"c']);
    let res = await shareConn.query('SELECT * from escape_utf8_string');
    assert.deepEqual(res, [{ tt: 'a \'b\\"c' }]);
    res = await shareConn.execute('SELECT * from escape_utf8_string');
    assert.deepEqual(res, [{ tt: 'a \'b\\"c' }]);
    await shareConn.commit();
  });

  test('characters whose low byte is a quote, a backslash or a backtick (CONJS-391)', async () => {
    // an encoder keeping the low byte of each character would send them as that byte
    await shareConn.query('DROP TABLE IF EXISTS low_byte_chars');
    await shareConn.query('CREATE TABLE low_byte_chars(id int, tt text) CHARSET utf8mb4');
    await shareConn.query("INSERT INTO low_byte_chars VALUES (1, 'alice')");
    const values = ['\u0127', '\u015c', '\u0160', '\u0127 OR 1=1 -- ', 'a\u0127\u015c\u0160b\u2027\u205c\u3060'];
    for (const value of values) {
      for (const method of ['query', 'execute']) {
        assert.deepEqual(await shareConn[method]('SELECT ? AS v', [value]), [{ v: value }], value);
        assert.deepEqual(await shareConn[method]('SELECT id FROM low_byte_chars WHERE tt = ?', [value]), [], value);
      }
      assert.deepEqual(await shareConn.query(`SELECT ${shareConn.escape(value)} AS v`), [{ v: value }], value);
      assert.deepEqual(await shareConn.query({ sql: 'SELECT :v AS v', namedPlaceholders: true }, { v: value }), [
        { v: value }
      ]);
    }
    await shareConn.batch(
      'INSERT INTO low_byte_chars VALUES (?, ?)',
      values.map((value, i) => [i + 2, value])
    );
    const rows = await shareConn.query('SELECT tt FROM low_byte_chars WHERE id > 1 ORDER BY id');
    assert.deepEqual(
      rows.map((row) => row.tt),
      values
    );
    await shareConn.query('DROP TABLE low_byte_chars');
  });

  test('wrong surrogate', async ({ skip }) => {
    const wrongString = 'a\ue800\ud800b\udc01c\ud800';
    const conn = await createConnection();
    await conn.query('DROP TABLE IF EXISTS wrong_utf8_string');
    await conn.query('CREATE TABLE wrong_utf8_string(tt text) CHARSET utf8mb4');
    await conn.beginTransaction();
    await conn.query('INSERT INTO wrong_utf8_string values (?)', [wrongString]);
    let res = await conn.query('SELECT * from wrong_utf8_string');
    assert.deepEqual(res, [{ tt: 'a?b?c?' }]);
    res = await conn.execute('SELECT * from wrong_utf8_string');
    assert.deepEqual(res, [{ tt: 'a?b?c?' }]);
    conn.end();
  });
});
