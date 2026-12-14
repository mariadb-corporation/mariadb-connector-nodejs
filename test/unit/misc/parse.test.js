//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as Parse from '../../../lib/misc/parse.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';

describe.concurrent('parse', () => {
  const values = [
    { id1: 1, id2: 2 },
    { id3: 3, id2: 4 },
    { id2: 5, id1: 6 }
  ];

  describe.concurrent('split', () => {
    test('EOF', () => {
      const res = Parse.splitQuery(Buffer.from('select ? -- comment ? \n , ?', 'utf8'));
      assert.deepEqual(res, [7, 8, 26, 27]);
    });
    test('-- not a comment without whitespace (2--1 expression)', () => {
      const res = Parse.splitQuery(Buffer.from('select 2--1, ?', 'utf8'));
      assert.deepEqual(res, [13, 14]);
    });
    test('/* ... */* does not restart comment', () => {
      const res = Parse.splitQuery(Buffer.from('select /* comment */* from t where id=?', 'utf8'));
      assert.deepEqual(res, [38, 39]);
    });
    test('NO_BACKSLASH_ESCAPES: a backslash does not escape the closing quote', () => {
      const sql = Buffer.from("select 'C:\\' as a, '?' as b, ? as c", 'utf8');
      assert.deepEqual(Parse.splitQuery(sql, true), [29, 30]);
      // with backslash escapes, the first literal runs on to the next quote
      assert.deepEqual(Parse.splitQuery(sql, false), [20, 21, 29, 30]);
    });
  });

  describe.concurrent('split queries', () => {
    test('Normal', () => {
      const sqlBytes = Buffer.from('select ? -- comment ? \n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? -- comment ? \n , ?', '\nINSERT 1\n']);
    });
    test('Normal ending semicolon', () => {
      const sqlBytes = Buffer.from('select ? -- comment ? \n , ?;\nINSERT 1;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? -- comment ? \n , ?', '\nINSERT 1']);
    });
    test('EOF', () => {
      const sqlBytes = Buffer.from('select ? -- comment ; \n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? -- comment ; \n , ?', '\nINSERT 1\n']);
    });

    test('EOF in comment', () => {
      const sqlBytes = Buffer.from('select ? "-- comment ; "\n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? "-- comment ; "\n , ?', '\nINSERT 1\n']);
    });

    test('EOF in comment 2', () => {
      const sqlBytes = Buffer.from("select ? '-- comment ; '\n , ?;\nINSERT 1\n;", 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ["select ? '-- comment ; '\n , ?", '\nINSERT 1\n']);
    });

    test('EOF in comment 3', () => {
      const sqlBytes = Buffer.from("select ? \\'-- comment ; '\n , ?;\nINSERT 1\n;", 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ["select ? \\'-- comment ; '\n , ?", '\nINSERT 1\n']);
    });

    test('escape quotes', () => {
      const sqlBytes = Buffer.from('select ? "-- comment \\"; "\n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? "-- comment \\"; "\n , ?', '\nINSERT 1\n']);
    });

    test('Hash', () => {
      const sqlBytes = Buffer.from('select ? # comment ; \n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? # comment ; \n , ?', '\nINSERT 1\n']);
    });

    test('multiples', () => {
      const sqlBytes = Buffer.from('select ? # comment ; \n , ?;\nINSERT 1\n; SELECT', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? # comment ; \n , ?', '\nINSERT 1\n']);
    });

    test('NO_BACKSLASH_ESCAPES: a backslash does not escape the closing quote', () => {
      const sqlBytes = Buffer.from('INSERT INTO t VALUES (\'C:\\\');INSERT INTO t VALUES ("a;b\\");SELECT 1;', 'utf8');
      const state = () => ({ buffer: sqlBytes, offset: 0, end: sqlBytes.length });
      assert.deepEqual(Parse.parseQueries(state(), true), [
        "INSERT INTO t VALUES ('C:\\')",
        'INSERT INTO t VALUES ("a;b\\")',
        'SELECT 1'
      ]);
      // with backslash escapes, the first literal is not closed: no statement ends
      assert.deepEqual(Parse.parseQueries(state(), false), []);
      assert.deepEqual(Parse.parseQueries(state()), []);
    });

    test('parsing stops after a statement naming sql_mode', () => {
      const sqlBytes = Buffer.from(
        "SELECT 1;/*!40101 SET SQL_MODE='NO_BACKSLASH_ESCAPES' */;INSERT INTO t VALUES ('C:\\');SELECT 2;",
        'utf8'
      );
      const buf = { buffer: sqlBytes, offset: 0, end: sqlBytes.length };
      // the statements following the one changing the mode are left in the buffer
      assert.deepEqual(Parse.parseQueries(buf, false), ['SELECT 1', "/*!40101 SET SQL_MODE='NO_BACKSLASH_ESCAPES' */"]);
      assert.isTrue(buf.sqlModeChange);
      // once that statement is executed, parsing goes on with the resulting mode
      assert.deepEqual(Parse.parseQueries(buf, true), ["INSERT INTO t VALUES ('C:\\')", 'SELECT 2']);
      assert.isFalse(buf.sqlModeChange);
      assert.equal(buf.offset, buf.end);
    });

    test('state persistence across buffer splits', () => {
      // Simulate a string literal split across two buffer reads,
      // mimicking how connection.js importFile manages the buffer:
      // unparsed data stays in the buffer and new data is appended.
      const full = "INSERT INTO t VALUES ('some data with ; inside and more ; data');\nSELECT 1;";
      const splitAt = 30; // split inside the string literal
      const bigBuf = Buffer.alloc(full.length + 10);
      bigBuf.write(full.substring(0, splitAt), 0);
      const buf = {
        buffer: bigBuf,
        offset: 0,
        end: splitAt
      };
      const res1 = Parse.parseQueries(buf);
      // No complete query yet - we're inside a string
      assert.deepEqual(res1, []);
      // buf.offset still 0 (no semicolon found outside string)

      // Append remaining data (simulating next file read)
      bigBuf.write(full.substring(splitAt), buf.end);
      buf.end += full.length - splitAt;
      const res2 = Parse.parseQueries(buf);
      assert.deepEqual(res2, ["INSERT INTO t VALUES ('some data with ; inside and more ; data')", '\nSELECT 1']);
    });
  });

  describe.concurrent('basic placeholder', () => {
    test('select', () => {
      const res = Parse.searchPlaceholder('select \'\\\'\' as a, :id2 as b, "\\"" as c, :id1 as d', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id2', 'id1'],
        sql: 'select \'\\\'\' as a, ? as b, "\\"" as c, ? as d'
      });
    });

    test('EOF', () => {
      const res = Parse.searchPlaceholder('select :id1 -- comment :id2 \n , :id3');
      assert.deepEqual(res, {
        placeHolderIndex: ['id1', 'id3'],
        sql: 'select ? -- comment :id2 \n , ?'
      });
    });

    test('question mark along with placeholder', () => {
      const sql = 'select :id1 -- comment :id2 \n , ?';
      const res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { id1: 1, id2: 2, id3: 3 }, () => sql);
      assert.deepEqual(res, {
        paramPositions: [7, 11, 32, 33],
        values: [1, 2]
      });
    });

    test('placeholder name ending the query, for each kind of character of a name', () => {
      for (const name of ['a', 'Z', '9', 'a_', 'a-', 'aZ09-_']) {
        const sql = 'select :' + name;
        const res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { [name]: name + 'Val' }, () => sql);
        assert.deepEqual(res, { paramPositions: [7, sql.length], values: [name + 'Val'] }, sql);
      }
      // a name ends at the first character that is not part of a name
      for (const end of [' ', ',', ')', '.', '@', '[', '`', '{', '/', ':', 'é']) {
        const sql = 'select :aZ09-_' + end;
        const res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { 'aZ09-_': 1 }, () => sql);
        assert.deepEqual(res, { paramPositions: [7, 14], values: [1] }, sql);
      }
    });

    test('question mark takes the first value not used yet', () => {
      const split = (sql, values) => Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, values, () => sql);
      const values = { id1: 1, id2: 2, id3: 3, id4: 4 };
      // names used before a question mark are skipped
      assert.deepEqual(split('select :id1, ?, ?', values).values, [1, 2, 3]);
      assert.deepEqual(split('select :id2, ?, :id1, ?', values).values, [2, 1, 1, 3]);
      // names used after a question mark are skipped by the next ones
      assert.deepEqual(split('select ?, :id2, :id3, ?', values).values, [1, 2, 3, 4]);
      // a value taken by a question mark can still be used by its name
      assert.deepEqual(split('select ?, :id1, ?', values).values, [1, 1, 2]);
      // a name can be used many times
      assert.deepEqual(split('select :id1, :id1, ?', values).values, [1, 1, 2]);
      // more question marks than values
      assert.deepEqual(split('select ?, ?, ?', { id1: 1, id2: 2 }).values, [1, 2, undefined]);
      assert.deepEqual(split('select :id1, ?', { id1: 1 }).values, [1, undefined]);
      assert.deepEqual(split('select ?', null).values, [undefined]);
      // values keep the order of the keys of the object: integer keys first, then the other ones as set
      assert.deepEqual(split('select ?, ?, ?', { b: 'b', 2: 'two', a: 'a', 1: 'one' }).values, ['one', 'two', 'b']);
      assert.deepEqual(split('select ?, ?', ['x', 'y']).values, ['x', 'y']);
      // name of a property of Object.prototype
      assert.deepEqual(split('select :toString, ?', { toString: 't', a: 'a' }).values, ['t', 'a']);

      const names = Array.from({ length: 500 }, (_, i) => 'param' + i);
      const manyValues = Object.fromEntries(names.map((name, i) => [name, i]));
      const res = split('select ' + names.map((name, i) => (i % 3 === 0 ? ':' + name : '?')).join(','), manyValues);
      const expected = [];
      let next = 0;
      for (let i = 0; i < 500; i++) {
        if (i % 3 === 0) {
          expected.push(i);
        } else {
          // first value neither taken by a previous question mark nor used by its name before
          while (next % 3 === 0 && next <= i) next++;
          expected.push(next++);
        }
      }
      assert.deepEqual(res.values, expected);
    });

    test('NO_BACKSLASH_ESCAPES: named placeholder after a literal ending with a backslash', () => {
      const sql = "select 'C:\\' as a, ':id1' as b, :id2 as c";
      assert.deepEqual(Parse.searchPlaceholder(sql, true), {
        placeHolderIndex: ['id2'],
        sql: "select 'C:\\' as a, ':id1' as b, ? as c"
      });
      const res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { id1: 1, id2: 2 }, () => sql, true);
      assert.deepEqual(res, {
        paramPositions: [32, 36],
        values: [2]
      });
    });

    test('question mark only', () => {
      const sql = 'select ? -- comment :id2 \n , ?';
      const res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { id1: 1, id2: 2, id3: 3 }, () => sql);
      assert.deepEqual(res, {
        paramPositions: [7, 8, 29, 30],
        values: [1, 2]
      });
    });

    test('rewritable with constant parameters ', () => {
      const res = Parse.searchPlaceholder(
        'INSERT INTO TABLE(col1,col2,col3,col4, col5) VALUES (9, :id2, 5, :id1, 8) ' +
          'ON DUPLICATE KEY UPDATE col2=col2+10',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id2', 'id1'],
        sql: 'INSERT INTO TABLE(col1,col2,col3,col4, col5) VALUES (9, ?, 5, ?, 8) ON DUPLICATE KEY UPDATE col2=col2+10'
      });
    });

    test('test comments ', () => {
      const res = Parse.searchPlaceholder(
        '/* insert Select INSERT INTO tt VALUES (:id2,:id1,?,?)  */' +
          ' INSERT into ' +
          '/* insert Select INSERT INTO tt VALUES (?,:id2,?,?)  */' +
          ' tt VALUES ' +
          '/* insert Select INSERT INTO tt VALUES (?,?,:id2,?)  */' +
          ' (:id2) ' +
          '/* insert Select INSERT INTO tt VALUES (?,?,?,?)  */',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id2'],
        sql:
          '/* insert Select INSERT INTO tt VALUES (:id2,:id1,?,?)  */ INSERT into ' +
          '/* insert Select INSERT INTO tt VALUES (?,:id2,?,?)  */ tt VALUES ' +
          '/* insert Select INSERT INTO tt VALUES (?,?,:id2,?)  */ (?) ' +
          '/* insert Select INSERT INTO tt VALUES (?,?,?,?)  */'
      });
    });

    test('rewritable with constant parameters and parameters after ', () => {
      const res = Parse.searchPlaceholder(
        'INSERT INTO TABLE(col1,col2,col3,col4, col5) VALUES (9, :id2, 5, :id1, 8) ON DUPLICATE KEY UPDATE col2=:id3',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id2', 'id1', 'id3'],
        sql: 'INSERT INTO TABLE(col1,col2,col3,col4, col5) VALUES (9, ?, 5, ?, 8) ON DUPLICATE KEY UPDATE col2=?'
      });
    });

    test('rewritable with multiple values ', () => {
      const res = Parse.searchPlaceholder(
        'INSERT INTO TABLE(col1,col2) VALUES (:id2, :id3), (:id1, :id4)',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id2', 'id3', 'id1', 'id4'],
        sql: 'INSERT INTO TABLE(col1,col2) VALUES (?, ?), (?, ?)'
      });
    });

    test('Call', () => {
      const res = Parse.searchPlaceholder('CALL dsdssd(:id1,:id2)', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1', 'id2'],
        sql: 'CALL dsdssd(?,?)'
      });
    });

    test('Update', () => {
      const res = Parse.searchPlaceholder(
        "UPDATE MultiTestt4 SET test = :id1 #comm :id3\n WHERE s='\\\\' and test = :id2",
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id1', 'id2'],
        sql: "UPDATE MultiTestt4 SET test = ? #comm :id3\n WHERE s='\\\\' and test = ?"
      });
    });

    test('insert select', () => {
      const res = Parse.searchPlaceholder(
        'insert into test_insert_select ( field1) (select  TMP.field1 from ' +
          '(select CAST(:id1 as binary) `field1` from dual) TMP)',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql:
          'insert into test_insert_select ( field1) (' +
          'select  TMP.field1 from (select CAST(? as binary) `field1` from dual) TMP' +
          ')'
      });
    });

    test('select without parameter', () => {
      const res = Parse.searchPlaceholder('SELECT testFunction()', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'SELECT testFunction()'
      });
    });

    test('insert without parameter', () => {
      const res = Parse.searchPlaceholder('INSERT VALUES (testFunction())', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'INSERT VALUES (testFunction())'
      });
    });

    test('select without parenthesis', () => {
      const res = Parse.searchPlaceholder('SELECT 1', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'SELECT 1'
      });
    });

    test('insert without parameters', () => {
      const res = Parse.searchPlaceholder('INSERT INTO tt VALUES (1)', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'INSERT INTO tt VALUES (1)'
      });
    });

    test('semicolon', () => {
      const res = Parse.searchPlaceholder(
        "INSERT INTO tt (tt) VALUES (:id1); INSERT INTO tt (tt) VALUES ('multiple')",
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: "INSERT INTO tt (tt) VALUES (?); INSERT INTO tt (tt) VALUES ('multiple')"
      });
    });

    test('semicolon with empty data after', () => {
      const res = Parse.searchPlaceholder('INSERT INTO table (column1) VALUES (:id1); ', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO table (column1) VALUES (?); '
      });
    });

    test('semicolon not rewritable if not at end', () => {
      const res = Parse.searchPlaceholder('INSERT INTO table (column1) VALUES (:id1); SELECT 1', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO table (column1) VALUES (?); SELECT 1'
      });
    });

    test('line end comment', () => {
      const res = Parse.searchPlaceholder('INSERT INTO tt (tt) VALUES (:id1) --fin', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO tt (tt) VALUES (?) --fin'
      });
    });

    test('line finished comment', () => {
      const res = Parse.searchPlaceholder('INSERT INTO tt (tt) VALUES --fin\n (:id1)', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO tt (tt) VALUES --fin\n (?)'
      });
    });

    test('multiple parenthesis', () => {
      const res = Parse.searchPlaceholder('INSERT INTO select_tt (tt, tt2) VALUES (LAST_INSERT_ID(), :id1)', values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO select_tt (tt, tt2) VALUES (LAST_INSERT_ID(), ?)'
      });
    });
  });

  describe.concurrent('validate file name', () => {
    test('error', () => {
      assert.isTrue(Parse.validateFileName("LOAD DATA LOCAL INFILE 'C:/Temp/myFile.txt'", [], 'C:/Temp/myFile.txt'));
      assert.isFalse(Parse.validateFileName("LOAD DATA LOCAL INFILE 'C:/Temp/myFile.txt'", [], 'C:/myFile.txt'));
      assert.isTrue(Parse.validateFileName('LOAD DATA LOCAL INFILE ?', ['C:/Temp/myFile.txt'], 'C:/Temp/myFile.txt'));
      assert.isFalse(Parse.validateFileName('LOAD DATA LOCAL INFILE ?', [], 'C:/Temp/myFile.txt'));
    });

    test('windows backslash escaping still validates', () => {
      assert.isTrue(
        Parse.validateFileName("LOAD DATA LOCAL INFILE 'C:\\\\Temp\\\\myFile.txt'", [], 'C:\\Temp\\myFile.txt')
      );
    });

    test('every dot is treated literally (not a wildcard)', () => {
      // server filename with several dots must only match the identical query,
      // not one where an unescaped '.' acts as a wildcard.
      assert.isTrue(Parse.validateFileName("LOAD DATA LOCAL INFILE 'a.b.c.txt'", [], 'a.b.c.txt'));
      assert.isFalse(Parse.validateFileName("LOAD DATA LOCAL INFILE 'aXbXc.txt'", [], 'a.b.c.txt'));
    });

    test('malicious server filename cannot inject regex syntax', () => {
      // Unbalanced group previously made `new RegExp` throw (crash / DoS).
      assert.doesNotThrow(() => Parse.validateFileName("LOAD DATA LOCAL INFILE 'x'", [], 'evil(.txt'));
      assert.isFalse(Parse.validateFileName("LOAD DATA LOCAL INFILE 'x'", [], 'evil(.txt'));

      // Catastrophic-backtracking pattern previously froze the event loop for
      // tens of seconds; with metacharacters escaped it returns immediately.
      const evilName = '(.*)*(.*)*(.*)*x';
      const sql = "LOAD DATA LOCAL INFILE '" + 'a'.repeat(60) + "'";
      const start = process.hrtime.bigint();
      const result = Parse.validateFileName(sql, [], evilName);
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      assert.isFalse(result);
      assert.isBelow(elapsedMs, 100);
    });
  });
});
