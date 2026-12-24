//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2025 MariaDB Corporation Ab

'use strict';

const Parse = require('../../../lib/misc/parse');
const { assert } = require('chai');

describe('parse', () => {
  const values = [
    { id1: 1, id2: 2 },
    { id3: 3, id2: 4 },
    { id2: 5, id1: 6 }
  ];

  // server, as scanners need to know it to read "/*!" and "/*M!" comments
  const server = (major, minor, patch, mariaDb) => ({
    isMariaDB: () => mariaDb,
    serverVersion: { major, minor, patch, mariaDb }
  });
  const mariadb = server(12, 3, 4, true);
  const mysql = server(8, 4, 0, false);

  // query to send, each parameter being replaced by its rank
  const render = (res) => {
    let out = '';
    let pos = 0;
    for (let p = 0; p < res.paramPositions.length; p += 2) {
      out += res.sql.toString('utf8', pos, res.paramPositions[p]) + '<' + p / 2 + '>';
      pos = res.paramPositions[p + 1];
    }
    return out + res.sql.toString('utf8', pos);
  };

  describe('split', () => {
    it('EOF', () => {
      const res = Parse.splitQuery(Buffer.from('select ? -- comment ? \n , ?', 'utf8'));
      assert.deepEqual(res.paramPositions, [7, 8, 26, 27]);
    });

    it('-- is a comment only when followed by a space or a control character', () => {
      // as for the server: not a comment in an expression like 2--1
      assert.deepEqual(Parse.splitQuery(Buffer.from('select 2--1, ?', 'utf8')).paramPositions, [13, 14]);
      assert.deepEqual(Parse.splitQuery(Buffer.from('select 2--?, ?', 'utf8')).paramPositions, [10, 11, 13, 14]);
      assert.deepEqual(Parse.splitQuery(Buffer.from('select 2 --\t?\n, ?', 'utf8')).paramPositions, [16, 17]);
      assert.deepEqual(Parse.splitQuery(Buffer.from('select ? --', 'utf8')).paramPositions, [7, 8]);
      // DEL (0x7F) is a control character
      const res = Parse.splitQuery(Buffer.from('select ? --\x7f comment ? \n , ?', 'utf8'));
      assert.deepEqual(res.paramPositions, [7, 8, 27, 28]);
      // that comment is skipped as well when searching what follows a placeholder
      assert.equal(render(Parse.splitQuery(Buffer.from("select ?--\x7f ?\n'a'", 'utf8'))), "select (<0>)--\x7f ?\n'a'");
      assert.equal(render(Parse.splitQuery(Buffer.from("select ?--x ?\n'a'", 'utf8'))), "select <0>--x (<1>)\n'a'");
    });

    it('-- followed by a byte from 0x80 is a comment for a single-byte charset', () => {
      const latin1 = { collation: { charset: 'latin1', maxLength: 1 } };
      const utf8 = { collation: { charset: 'utf8', maxLength: 4 } };
      // no-break space (0xA0) is a space for the server under latin1, not the bytes 0xC2 0xA0 it is under utf8
      const sql = 'select ? --\u00a0 ? \n, ?';
      assert.deepEqual(Parse.splitQuery(Buffer.from(sql, 'latin1'), false, latin1).paramPositions, [7, 8, 18, 19]);
      assert.deepEqual(Parse.splitQuery(Buffer.from(sql, 'utf8'), false, utf8).paramPositions, [7, 8, 14, 15, 19, 20]);
      // comment skipped as well when searching what follows a placeholder
      const neighbour = "select ?--\u00a0 ?\n'a'";
      assert.equal(
        Parse.splitQuery(Buffer.from(neighbour, 'latin1'), false, latin1).sql.toString('latin1'),
        "select (?)--\u00a0 ?\n'a'"
      );
      assert.equal(
        Parse.splitQuery(Buffer.from(neighbour, 'utf8'), false, utf8).sql.toString('utf8'),
        "select ?--\u00a0 (?)\n'a'"
      );

      const named = 'select :a --\u00a0 :b \n, :c';
      const vals = { a: 1, b: 2, c: 3 };
      assert.deepEqual(Parse.searchPlaceholder(named, false, latin1).placeHolderIndex, ['a', 'c']);
      assert.deepEqual(Parse.searchPlaceholder(named, false, utf8).placeHolderIndex, ['a', 'b', 'c']);
      assert.deepEqual(
        Parse.splitQueryPlaceholder(Buffer.from(named, 'latin1'), latin1, vals, () => named).values,
        [1, 3]
      );
      assert.deepEqual(
        Parse.splitQueryPlaceholder(Buffer.from(named, 'utf8'), utf8, vals, () => named).values,
        [1, 2, 3]
      );
    });

    it('NO_BACKSLASH_ESCAPES: a backslash does not escape the closing quote', () => {
      // valid in both modes, each having one parameter
      const sql = Buffer.from("select 'a\\', ?, ', ? #'", 'utf8');
      assert.deepEqual(Parse.splitQuery(sql, true).paramPositions, [13, 14]);
      // with backslash escapes, the first literal runs on to the next quote
      assert.deepEqual(Parse.splitQuery(sql, false).paramPositions, [19, 20]);
      assert.deepEqual(Parse.splitQuery(sql).paramPositions, [19, 20]);
      // double-quoted string
      const dblQuoted = Buffer.from('select "a\\", ?, ", ? #"', 'utf8');
      assert.deepEqual(Parse.splitQuery(dblQuoted, true).paramPositions, [13, 14]);
      assert.deepEqual(Parse.splitQuery(dblQuoted, false).paramPositions, [19, 20]);
    });

    it('comment or identifier immediately following a placeholder', () => {
      for (const hidden of ["/* why? it's */", "# why? it's\n", "-- why? it's\n", '`why?`']) {
        const sql = `select ?${hidden}, ?`;
        const last = sql.length - 1;
        const buf = Buffer.from(sql, 'utf8');
        const res = Parse.splitQuery(buf);
        assert.deepEqual(res.paramPositions, [7, 8, last, last + 1], sql);
        // query is sent as is
        assert.strictEqual(res.sql, buf, sql);
      }
    });

    it('placeholder next to a string or to another placeholder', () => {
      // placeholder is set in parentheses, positions being the ones in the query to send
      for (const [sql, expected] of [
        ["select ?'a'", "select (<0>)'a'"],
        ['select ?"a"', 'select (<0>)"a"'],
        ["?'a'", "(<0>)'a'"],
        ["select ? \t\n'a'", "select (<0>) \t\n'a'"],
        ["select ?/* ? */ -- ?\n # ?\n 'a'", "select (<0>)/* ? */ -- ?\n # ?\n 'a'"],
        ["select 'a'?", "select 'a'(<0>)"],
        ["select 'a' /* ? */ ?", "select 'a' /* ? */ (<0>)"],
        ["select '%' ? '%'", "select '%' (<0>) '%'"],
        ['select ??', 'select <0>(<1>)'],
        ["select ? ? 'a'", "select <0> (<1>) 'a'"],
        ["select ?'a?', ?, ?\"b\", 'é' ?, ?", "select (<0>)'a?', <1>, (<2>)\"b\", 'é' (<3>), <4>"]
      ]) {
        const res = Parse.splitQuery(Buffer.from(sql, 'utf8'));
        assert.equal(render(res), expected, sql);
      }
      // query is sent as is when something else than spaces and comments separates them
      for (const sql of [
        "select ?, 'a'",
        "select 'a', ?",
        "select ? + 'a'",
        "select ?/* ? */, 'a'",
        'select ?`a`',
        'select `a`?',
        "select 'a' 'b', ?, ?",
        "select ?\0'a'"
      ]) {
        const buf = Buffer.from(sql, 'utf8');
        assert.strictEqual(Parse.splitQuery(buf).sql, buf, sql);
      }
    });
  });

  describe('split queries', () => {
    it('Normal', () => {
      const sqlBytes = Buffer.from('select ? -- comment ? \n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? -- comment ? \n , ?', '\nINSERT 1\n']);
    });
    it('Normal ending semicolon', () => {
      const sqlBytes = Buffer.from('select ? -- comment ? \n , ?;\nINSERT 1;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? -- comment ? \n , ?', '\nINSERT 1']);
    });
    it('EOF', () => {
      const sqlBytes = Buffer.from('select ? -- comment ; \n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? -- comment ; \n , ?', '\nINSERT 1\n']);
    });

    it('EOF in comment', () => {
      const sqlBytes = Buffer.from('select ? "-- comment ; "\n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? "-- comment ; "\n , ?', '\nINSERT 1\n']);
    });

    it('EOF in comment 2', () => {
      const sqlBytes = Buffer.from("select ? '-- comment ; '\n , ?;\nINSERT 1\n;", 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ["select ? '-- comment ; '\n , ?", '\nINSERT 1\n']);
    });

    it('EOF in comment 3', () => {
      const sqlBytes = Buffer.from("select ? \\'-- comment ; '\n , ?;\nINSERT 1\n;", 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ["select ? \\'-- comment ; '\n , ?", '\nINSERT 1\n']);
    });

    it('NO_BACKSLASH_ESCAPES: a backslash does not escape the closing quote', () => {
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

    it('parsing stops after a statement naming sql_mode', () => {
      const sqlBytes = Buffer.from(
        "SELECT 1;/*!40101 SET SQL_MODE='NO_BACKSLASH_ESCAPES' */;INSERT INTO t VALUES ('C:\\');SELECT 2;",
        'utf8'
      );
      const buf = { buffer: sqlBytes, offset: 0, end: sqlBytes.length };
      // the statements following the one changing the mode are left in the buffer
      assert.deepEqual(Parse.parseQueries(buf, false, mariadb), [
        'SELECT 1',
        "/*!40101 SET SQL_MODE='NO_BACKSLASH_ESCAPES' */"
      ]);
      assert.isTrue(buf.sqlModeChange);
      // once that statement is executed, parsing goes on with the resulting mode
      assert.deepEqual(Parse.parseQueries(buf, true, mariadb), ["INSERT INTO t VALUES ('C:\\')", 'SELECT 2']);
      assert.isFalse(buf.sqlModeChange);
      assert.equal(buf.offset, buf.end);
    });

    it('escape quotes', () => {
      const sqlBytes = Buffer.from('select ? "-- comment \\"; "\n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? "-- comment \\"; "\n , ?', '\nINSERT 1\n']);
    });

    it('-- is a comment only when followed by a space or a control character', () => {
      const split = (sql) => {
        const buf = Buffer.from(sql, 'utf8');
        return Parse.parseQueries({ buffer: buf, offset: 0, end: buf.length });
      };
      assert.deepEqual(split("select 2--1; select '-- ;'; select 3 -- ;\n; select 4 --\x7f;\n; s"), [
        'select 2--1',
        " select '-- ;'",
        ' select 3 -- ;\n',
        ' select 4 --\x7f;\n'
      ]);
    });

    it('Hash', () => {
      const sqlBytes = Buffer.from('select ? # comment ; \n , ?;\nINSERT 1\n;', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? # comment ; \n , ?', '\nINSERT 1\n']);
    });

    it('multiples', () => {
      const sqlBytes = Buffer.from('select ? # comment ; \n , ?;\nINSERT 1\n; SELECT', 'utf8');
      const buf = {
        buffer: sqlBytes,
        offset: 0,
        end: sqlBytes.length
      };
      const res = Parse.parseQueries(buf);
      assert.deepEqual(res, ['select ? # comment ; \n , ?', '\nINSERT 1\n']);
    });
  });

  describe('basic placeholder', () => {
    it('select', () => {
      const res = Parse.searchPlaceholder('select \'\\\'\' as a, :id2 as b, "\\"" as c, :id1 as d', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id2', 'id1'],
        sql: 'select \'\\\'\' as a, ? as b, "\\"" as c, ? as d'
      });
    });

    it('EOF', () => {
      const res = Parse.searchPlaceholder('select :id1 -- comment :id2 \n , :id3');
      assert.deepEqual(res, {
        placeHolderIndex: ['id1', 'id3'],
        sql: 'select ? -- comment :id2 \n , ?'
      });
    });

    it('question mark along with placeholder', () => {
      const sql = 'select :id1 -- comment :id2 \n , ?';
      const buf = Buffer.from(sql, 'utf8');
      const res = Parse.splitQueryPlaceholder(buf, null, { id1: 1, id2: 2, id3: 3 }, () => sql);
      assert.deepEqual(res, {
        sql: buf,
        paramPositions: [7, 11, 32, 33],
        values: [1, 2]
      });
    });

    it('-- is a comment only when followed by a space or a control character', () => {
      let sql = 'select :id1 --\x7f comment :id2 ? \n , :id3';
      assert.deepEqual(Parse.searchPlaceholder(sql), {
        placeHolderIndex: ['id1', 'id3'],
        sql: 'select ? --\x7f comment :id2 ? \n , ?'
      });
      let res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { id1: 1, id2: 2, id3: 3 }, () => sql);
      assert.deepEqual(res.paramPositions, [7, 11, sql.length - 4, sql.length]);
      assert.deepEqual(res.values, [1, 3]);

      sql = 'select 2--1, :id1 --';
      assert.deepEqual(Parse.searchPlaceholder(sql), { placeHolderIndex: ['id1'], sql: 'select 2--1, ? --' });
      res = Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { id1: 1 }, () => sql);
      assert.deepEqual(res.paramPositions, [13, 17]);
      assert.deepEqual(res.values, [1]);
    });

    it('comment or identifier immediately following a placeholder', () => {
      for (const hidden of ["/* why? :id2 it's */", "# why? :id2 it's\n", '`why? :id2`']) {
        for (const placeholder of [':id1', '?']) {
          const sql = `select ${placeholder}${hidden}, :id2`;
          const buf = Buffer.from(sql, 'utf8');
          const res = Parse.splitQueryPlaceholder(buf, null, { id1: 1, id2: 2 }, () => sql);
          assert.deepEqual(res.paramPositions, [7, 7 + placeholder.length, sql.length - 4, sql.length], sql);
          assert.deepEqual(res.values, [1, 2], sql);
          // query is sent as is
          assert.strictEqual(res.sql, buf, sql);
        }
      }
    });

    it('placeholder next to a string or to another placeholder', () => {
      const split = (sql) => Parse.splitQueryPlaceholder(Buffer.from(sql, 'utf8'), null, { id1: 1, id2: 2 }, () => sql);
      // placeholder is set in parentheses, positions being the ones in the query to send
      for (const [sql, expected, values] of [
        ["select :id1'a'", "select (<0>)'a'", [1]],
        ['select :id2"a"', 'select (<0>)"a"', [2]],
        ["select :id1 /* :id2 */ # :id2\n 'a'", "select (<0>) /* :id2 */ # :id2\n 'a'", [1]],
        ["select 'a':id1", "select 'a'(<0>)", [1]],
        ["select 'a' -- :id2\n :id1", "select 'a' -- :id2\n (<0>)", [1]],
        ["select '%' :id2 '%'", "select '%' (<0>) '%'", [2]],
        ['select :id1:id2', 'select <0>(<1>)', [1, 2]],
        ['select :id2 ?', 'select <0> (<1>)', [2, 1]],
        [
          "select :id2'a :id1', :id1, ?\"b\", 'c' :id2, :id1",
          "select (<0>)'a :id1', <1>, (<2>)\"b\", 'c' (<3>), <4>",
          [2, 1, undefined, 2, 1]
        ]
      ]) {
        const res = split(sql);
        assert.equal(render(res), expected, sql);
        assert.deepEqual(res.values, values, sql);
      }
      // query is sent as is when something else than spaces and comments separates them
      for (const sql of [
        "select :id1, 'a'",
        "select 'a', :id1",
        "select :id1 + 'a'",
        'select :id1`a`',
        "select ':id1' 'a', :id2"
      ]) {
        const buf = Buffer.from(sql, 'utf8');
        assert.strictEqual(Parse.splitQueryPlaceholder(buf, null, { id1: 1, id2: 2 }, () => sql).sql, buf, sql);
      }
    });

    it('NO_BACKSLASH_ESCAPES: named placeholder after a literal ending with a backslash', () => {
      const sql = "select 'C:\\' as a, ':id1' as b, :id2 as c";
      assert.deepEqual(Parse.searchPlaceholder(sql, true), {
        placeHolderIndex: ['id2'],
        sql: "select 'C:\\' as a, ':id1' as b, ? as c"
      });
      const buf = Buffer.from(sql, 'utf8');
      const res = Parse.splitQueryPlaceholder(buf, null, { id1: 1, id2: 2 }, () => sql, true);
      assert.deepEqual(res, {
        sql: buf,
        paramPositions: [32, 36],
        values: [2]
      });
    });

    it('question mark only', () => {
      const sql = 'select ? -- comment :id2 \n , ?';
      const buf = Buffer.from(sql, 'utf8');
      const res = Parse.splitQueryPlaceholder(buf, null, { id1: 1, id2: 2, id3: 3 }, () => sql);
      assert.deepEqual(res, {
        sql: buf,
        paramPositions: [7, 8, 29, 30],
        values: [1, 2]
      });
    });

    it('rewritable with constant parameters ', () => {
      const res = Parse.searchPlaceholder(
        'INSERT INTO TABLE(col1,col2,col3,col4, col5) VALUES (9, :id2, 5, :id1, 8) ON DUPLICATE KEY UPDATE col2=col2+10',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id2', 'id1'],
        sql: 'INSERT INTO TABLE(col1,col2,col3,col4, col5) VALUES (9, ?, 5, ?, 8) ON DUPLICATE KEY UPDATE col2=col2+10'
      });
    });

    it('test comments ', () => {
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
        sql: '/* insert Select INSERT INTO tt VALUES (:id2,:id1,?,?)  */ INSERT into /* insert Select INSERT INTO tt VALUES (?,:id2,?,?)  */ tt VALUES /* insert Select INSERT INTO tt VALUES (?,?,:id2,?)  */ (?) /* insert Select INSERT INTO tt VALUES (?,?,?,?)  */'
      });
    });

    it('rewritable with constant parameters and parameters after ', () => {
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

    it('rewritable with multiple values ', () => {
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

    it('Call', () => {
      const res = Parse.searchPlaceholder('CALL dsdssd(:id1,:id2)', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1', 'id2'],
        sql: 'CALL dsdssd(?,?)'
      });
    });

    it('Update', () => {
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

    it('insert select', () => {
      const res = Parse.searchPlaceholder(
        'insert into test_insert_select ( field1) (select  TMP.field1 from ' +
          '(select CAST(:id1 as binary) `field1` from dual) TMP)',
        null,
        values
      );
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'insert into test_insert_select ( field1) (select  TMP.field1 from (select CAST(? as binary) `field1` from dual) TMP)'
      });
    });

    it('select without parameter', () => {
      const res = Parse.searchPlaceholder('SELECT testFunction()', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'SELECT testFunction()'
      });
    });

    it('insert without parameter', () => {
      const res = Parse.searchPlaceholder('INSERT VALUES (testFunction())', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'INSERT VALUES (testFunction())'
      });
    });

    it('select without parenthesis', () => {
      const res = Parse.searchPlaceholder('SELECT 1', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'SELECT 1'
      });
    });

    it('insert without parameters', () => {
      const res = Parse.searchPlaceholder('INSERT INTO tt VALUES (1)', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: [],
        sql: 'INSERT INTO tt VALUES (1)'
      });
    });

    it('semicolon', () => {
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

    it('semicolon with empty data after', () => {
      const res = Parse.searchPlaceholder('INSERT INTO table (column1) VALUES (:id1); ', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO table (column1) VALUES (?); '
      });
    });

    it('semicolon not rewritable if not at end', () => {
      const res = Parse.searchPlaceholder('INSERT INTO table (column1) VALUES (:id1); SELECT 1', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO table (column1) VALUES (?); SELECT 1'
      });
    });

    it('line end comment', () => {
      const res = Parse.searchPlaceholder('INSERT INTO tt (tt) VALUES (:id1) --fin', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO tt (tt) VALUES (?) --fin'
      });
    });

    it('line finished comment', () => {
      const res = Parse.searchPlaceholder('INSERT INTO tt (tt) VALUES --fin\n (:id1)', null, values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO tt (tt) VALUES --fin\n (?)'
      });
    });

    it('multiple parenthesis', () => {
      const res = Parse.searchPlaceholder('INSERT INTO select_tt (tt, tt2) VALUES (LAST_INSERT_ID(), :id1)', values);
      assert.deepEqual(res, {
        placeHolderIndex: ['id1'],
        sql: 'INSERT INTO select_tt (tt, tt2) VALUES (LAST_INSERT_ID(), ?)'
      });
    });
  });

  describe('validate file name', () => {
    it('error', () => {
      assert.isTrue(Parse.validateFileName("LOAD DATA LOCAL INFILE 'C:/Temp/myFile.txt'", [], 'C:/Temp/myFile.txt'));
      assert.isFalse(Parse.validateFileName("LOAD DATA LOCAL INFILE 'C:/Temp/myFile.txt'", [], 'C:/myFile.txt'));
      assert.isTrue(Parse.validateFileName('LOAD DATA LOCAL INFILE ?', ['C:/Temp/myFile.txt'], 'C:/Temp/myFile.txt'));
      assert.isFalse(Parse.validateFileName('LOAD DATA LOCAL INFILE ?', [], 'C:/Temp/myFile.txt'));
    });

    it('windows backslash escaping still validates', () => {
      assert.isTrue(
        Parse.validateFileName("LOAD DATA LOCAL INFILE 'C:\\\\Temp\\\\myFile.txt'", [], 'C:\\Temp\\myFile.txt')
      );
    });

    it('every dot is treated literally (not a wildcard)', () => {
      // server filename with several dots must only match the identical query,
      // not one where an unescaped '.' acts as a wildcard.
      assert.isTrue(Parse.validateFileName("LOAD DATA LOCAL INFILE 'a.b.c.txt'", [], 'a.b.c.txt'));
      assert.isFalse(Parse.validateFileName("LOAD DATA LOCAL INFILE 'aXbXc.txt'", [], 'a.b.c.txt'));
    });

    it('malicious server filename cannot inject regex syntax', () => {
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

  // expected values are the ones of a MariaDB 12.3.4 server: number of parameters of the prepared statement,
  // and number of statements run with multipleStatements
  describe('comments, as the server reads them', () => {
    // number of parameters each scanner finds, a '?' being ':v' for the scanners of named placeholders
    const parameters = (sql, info) => {
      const named = sql.replace(/\?/g, ':v');
      return [
        Parse.splitQuery(Buffer.from(sql), false, info).paramPositions.length / 2,
        Parse.splitQueryPlaceholder(Buffer.from(named), info, { v: 1 }, () => named, false).paramPositions.length / 2,
        Parse.searchPlaceholder(named, false, info).placeHolderIndex.length
      ];
    };

    const statements = (sql, info, end) => {
      const buffer = Buffer.from(sql);
      return Parse.parseQueries({ buffer, offset: 0, end: end === undefined ? buffer.length : end }, false, info);
    };

    it("the '*' opening a comment does not close it, '//' is not a comment", () => {
      for (const [sql, expected] of [
        ['SELECT /*/ ? */ ? AS b', 1],
        ['SELECT /**/ ? AS b', 1],
        ['SELECT /***/ ? AS b', 1],
        ['SELECT /*/*/ ? AS b', 1],
        // no comment in a comment
        ['SELECT /* /* */ ? AS b', 1],
        // division, then a comment
        ['SELECT 6 //* ? */ 2 AS n, ? AS a', 1],
        ['SELECT 6 // ? \n , ? AS a', 2]
      ]) {
        assert.deepEqual(parameters(sql, mariadb), [expected, expected, expected], sql);
        assert.deepEqual(parameters(sql, mysql), [expected, expected, expected], sql);
      }
    });

    it('content of "/*!" and "/*M!" executed by the server is not a comment', () => {
      for (const [sql, expected] of [
        ['SELECT 1 /*! + ? */ AS a', 1],
        ['SELECT 1 /*M! + ? */ AS a', 1],
        ['SELECT /*!*/ ? AS a', 1],
        // not a version without 5 digits
        ['SELECT /*!5000 + ? */ AS a', 1],
        // version, up to the one of the server
        ['SELECT 1 /*!50000 + ? */ AS a', 1],
        ['SELECT 1 /*!100000 + ? */ AS a', 1],
        ['SELECT 1 /*!120304 + ? */ AS a', 1],
        ['SELECT 1 /*!120305 + ? */ AS a', 0],
        ['SELECT 1 /*!999999 + ? */ AS a', 0],
        ['SELECT 1 /*M!100100 + ? */ AS a', 1],
        ['SELECT 1 /*M!999999 + ? */ AS a', 0],
        // versions that MySQL only knows, unless "/*M!"
        ['SELECT 1 /*!50700 + ? */ AS a', 0],
        ['SELECT 1 /*!99999 + ? */ AS a', 0],
        ['SELECT 1 /*M!50700 + ? */ AS a', 1],
        // ordinary comments
        ['SELECT 1 /*M + ? */ AS a', 0],
        ['SELECT 1 /*My comment ? */ + ? AS a', 1],
        ['SELECT 1 /*m! + ? */ AS a', 0],
        // content executed is read as the rest of the query: strings, identifiers and comments
        ["SELECT /*! '*/ ?' , */ ? AS a", 1],
        ['SELECT /*! "*/ ?" , */ ? AS a', 1],
        ['SELECT 1 /*! AS `*/ ?` */ , ? AS b', 1],
        ['SELECT 1 /*! + 1 -- ? */\n + ? */ AS a', 1],
        ['SELECT 1 /*! + 1 # ? */\n + ? */ AS a', 1],
        ['SELECT 1 /*! + 1 /* ? */ + ? */ AS a', 1],
        ['SELECT 1 /*! + 1 /*!999999 + ? */ + ? */ AS a', 1],
        // the first "*/" ends it, even with another one opened in it
        ['SELECT 1 /*! + 1 /*! + ? */ + ? AS a', 2],
        // '/' ending it does not open a comment with the '*' that follows
        ['SELECT 2 /*! */* ? AS a', 1],
        ['SELECT 2 /*!50000 + ? */* ? /* ? */ AS a', 2]
      ]) {
        assert.deepEqual(parameters(sql, mariadb), [expected, expected, expected], sql);
      }
    });

    it('"/*!" comment of a more recent server can contain comments', () => {
      for (const [sql, expected] of [
        ['SELECT 1 /*!999999 /* ? */ + ? */ + ? AS a', 1],
        ['SELECT 1 /*!999999 /* a */ /* ? */ ? */ + ? AS a', 1],
        ['SELECT 1 /*M!999999 /* ? */ + ? */ + ? AS a', 1],
        // that do not contain others
        ['SELECT 1 /*!999999 /* /* ? */ ? */ + ? AS a', 1],
        ['SELECT 1 /*!999999 /*/ ? */ ? */ + ? AS a', 1],
        // strings are not read in it
        ["SELECT 1 /*!999999 '*/ + ? AS a", 1],
        ['SELECT 1 /*!999999 -- */ + ? AS a', 1],
        // never closed
        ['SELECT 1 /*!999999 /* ? */ + ?', 0],
        ['SELECT 1 /*!999999 /* ? + ?', 0]
      ]) {
        assert.deepEqual(parameters(sql, mariadb), [expected, expected, expected], sql);
      }
    });

    // from MySQL lexer source, not checked against a MySQL server
    it('MySQL: no "/*M!", no version left to MariaDB', () => {
      for (const [sql, expected] of [
        ['SELECT 1 /*! + ? */ AS a', 1],
        ['SELECT 1 /*!50700 + ? */ AS a', 1],
        ['SELECT 1 /*!80400 + ? */ AS a', 1],
        ['SELECT 1 /*!80401 + ? */ AS a', 0],
        // 6 digits when followed by a space only
        ['SELECT 1 /*!100000 + ? */ AS a', 0],
        ['SELECT 1 /*!100000+ ? */ AS a', 1],
        // ordinary comments
        ['SELECT 1 /*M! + ? */ AS a', 0],
        ['SELECT 1 /*M!999999 /* ? */ ? AS a', 1]
      ]) {
        assert.deepEqual(parameters(sql, mysql), [expected, expected, expected], sql);
      }
    });

    it('parameter next to a string or to another parameter, through content executed by the server', () => {
      for (const [sql, expected] of [
        ["SELECT ? /*! 'alias' */", "SELECT (<0>) /*! 'alias' */"],
        ["SELECT ?/*!50000'alias'*/", "SELECT (<0>)/*!50000'alias'*/"],
        ["SELECT /*! ? */ 'alias'", "SELECT /*! (<0>) */ 'alias'"],
        ["SELECT /*! ?*/'alias'", "SELECT /*! (<0>)*/'alias'"],
        ["SELECT 'a' /*! ? */", "SELECT 'a' /*! (<0>) */"],
        ["SELECT /*! 'a' */ ?", "SELECT /*! 'a' */ (<0>)"],
        ['SELECT ? /*M! ? */', 'SELECT <0> /*M! (<1>) */'],
        // comments
        ["SELECT ? /*!999999 'x' */ AS a", "SELECT <0> /*!999999 'x' */ AS a"],
        ["SELECT ? /*!999999 /* */ 'x' */ 'alias'", "SELECT (<0>) /*!999999 /* */ 'x' */ 'alias'"],
        ["SELECT ?/*/ 'x' */ AS a", "SELECT <0>/*/ 'x' */ AS a"]
      ]) {
        assert.equal(render(Parse.splitQuery(Buffer.from(sql), false, mariadb)), expected, sql);
        const named = sql.replace(/\?/g, ':v');
        assert.equal(
          render(Parse.splitQueryPlaceholder(Buffer.from(named), mariadb, { v: 1 }, () => named, false)),
          expected,
          named
        );
      }
    });

    it('statements of a file', () => {
      for (const [sql, expected] of [
        ['SELECT 2--1;SELECT 3;', ['SELECT 2--1', 'SELECT 3']],
        ['SELECT 2 --\x7f;\n;SELECT 3;', ['SELECT 2 --\x7f;\n', 'SELECT 3']],
        ['SELECT 6 //2;SELECT 3;', ['SELECT 6 //2', 'SELECT 3']],
        ['SELECT /* a */* FROM t;SELECT 3;', ['SELECT /* a */* FROM t', 'SELECT 3']],
        ['SELECT /*/ ; */ 1;SELECT 3;', ['SELECT /*/ ; */ 1', 'SELECT 3']],
        ["/*!50001 SELECT '*/;' */;SELECT 3;", ["/*!50001 SELECT '*/;' */", 'SELECT 3']],
        ["SELECT 1 /*! , ';' */;SELECT 3;", ["SELECT 1 /*! , ';' */", 'SELECT 3']],
        ['SELECT 1 /*!999999 ; /* ; */ ; */;SELECT 3;', ['SELECT 1 /*!999999 ; /* ; */ ; */', 'SELECT 3']],
        ['SELECT 2 /*! */* 3;SELECT /* ; */ 3;', ['SELECT 2 /*! */* 3', 'SELECT /* ; */ 3']]
      ]) {
        assert.deepEqual(statements(sql, mariadb), expected, sql);
      }
      assert.deepEqual(statements('SELECT 1 /*M!999999 /* ; */ 2;SELECT 3;', mysql), [
        'SELECT 1 /*M!999999 /* ; */ 2',
        'SELECT 3'
      ]);

      // comment not closed in the bytes read yet: nothing is read after their end
      const sql = 'SELECT 1 /*!999999 /* a */ b */;SELECT 3;';
      assert.deepEqual(statements(sql, mariadb, sql.indexOf(' b')), []);
      assert.deepEqual(statements(sql, mariadb, sql.indexOf('a */')), []);
      assert.deepEqual(statements(sql, mariadb), ['SELECT 1 /*!999999 /* a */ b */', 'SELECT 3']);
    });
  });
});
