//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2025 MariaDB Corporation Ab

'use strict';

const base = require('../base.js');
const { assert } = require('chai');
const { Readable } = require('stream');

describe('basic query', () => {
  it('query with value without placeholder', function (done) {
    base
      .createConnection()
      .then((conn) => {
        conn
          .query("select '1'", [2])
          .then((rows) => {
            assert.deepEqual(rows, [{ 1: '1' }]);
            conn.end();
            done();
          })
          .catch(done);
      })
      .catch(done);
  });

  it('query with null placeholder', async function () {
    let rows = await shareConn.query('select ? as a', [null]);
    assert.deepEqual(rows, [{ a: null }]);
  });

  it('query with null placeholder no array', async function () {
    let rows = await shareConn.query('select ? as a', null);
    assert.deepEqual(rows, [{ a: null }]);
  });

  it('query metaEnumerable', async function () {
    let propertyName;
    let rows = await shareConn.query({ sql: 'select ? as a', metaEnumerable: false }, null);
    assert.equal(rows.meta.length, 1);
    assert.equal(JSON.stringify(rows), '[{"a":null}]');
    assert.deepStrictEqual(rows, [{ a: null }]);
    let nb = 0;
    for (propertyName in rows) {
      nb++;
    }
    assert.equal(nb, 1);

    rows = await shareConn.query({ sql: 'select ? as a', metaEnumerable: true }, null);
    assert.equal(rows.meta.length, 1);

    nb = 0;
    for (propertyName in rows) {
      nb++;
    }
    assert.equal(nb, 2);
  });

  it('parameter last', async () => {
    const value = "'`\\";
    const conn = await base.createConnection();
    await conn.query('DROP TABLE IF EXISTS parse');
    await conn.query('CREATE TABLE parse(t varchar(128))');
    await conn.beginTransaction();
    await conn.query('INSERT INTO `parse` value (?)', value);
    const res = await conn.query('select * from `parse` where t = ?', value);
    assert.strictEqual(res[0].t, value);
    conn.end();
  });

  it('namedPlaceholders parameter', async () => {
    const conn = await base.createConnection({ namedPlaceholders: true });
    await conn.query('DROP TABLE IF EXISTS namedPlaceholders1');
    await conn.query('CREATE TABLE namedPlaceholders1(t varchar(128))');
    await conn.query('START TRANSACTION'); // if MAXSCALE ensure using WRITER
    await conn.query("INSERT INTO `namedPlaceholders1` value ('a'), ('b'), ('c')");
    let res = await conn.query('select * from `namedPlaceholders1` where t IN (:possible)', { possible: ['a', 'c'] });
    assert.deepEqual(res, [{ t: 'a' }, { t: 'c' }]);

    res = await conn.query('select * from `namedPlaceholders1` where t IN (?)', [['b', 'c']]);
    assert.deepEqual(res, [{ t: 'b' }, { t: 'c' }]);

    conn.end();
  });

  it('namedPlaceholders reuse', async () => {
    const conn = await base.createConnection({ namedPlaceholders: true });

    let res = await conn.query('select :param2 as a, :param1 as b, :param2 as c', { param1: 2, param2: 3 });
    assert.isTrue(res[0].a === 3 || res[0].a === 3n);
    assert.isTrue(res[0].b === 2 || res[0].b === 2n);
    assert.isTrue(res[0].c === 3 || res[0].c === 3n);

    try {
      await conn.query('select :param2 as a, :param1 as b', { param1: 2, param3: 3 });
      throw new Error('must have throw error');
    } catch (e) {
      assert.isTrue(e.message.includes("Placeholder 'param2' is not defined"));
    }

    res = await conn.query('select :param2 as a, :param1 as b, ? as c, :param2 as d', {
      param1: 2,
      param2: 3,
      param3: 4
    });
    assert.isTrue(res[0].a === 3 || res[0].a === 3n);
    assert.isTrue(res[0].b === 2 || res[0].b === 2n);
    assert.isTrue(res[0].c === 4 || res[0].c === 4n);
    assert.isTrue(res[0].d === 3 || res[0].d === 3n);

    res = await conn.query('select :param3 as a, ? as b, :param1 as c, :param2 as d', {
      param1: 2,
      param2: 3,
      param3: 4
    });
    assert.isTrue(res[0].a === 4 || res[0].a === 4n);
    assert.isTrue(res[0].b === 2 || res[0].b === 2n);
    assert.isTrue(res[0].c === 2 || res[0].c === 2n);
    assert.isTrue(res[0].d === 3 || res[0].d === 3n);

    conn.end();
  });

  it('promise query stack trace', async function () {
    const conn = await base.createConnection({ trace: true });
    try {
      await conn.query('wrong query');
    } catch (err) {
      assert.isTrue(err.stack.includes('From event:\n    at ConnectionPromise.query'), err.stack);
      assert.isTrue(err.stack.includes('test-query.js:'), err.stack);
    } finally {
      conn.end();
    }
  });

  it('query stack trace', function (done) {
    const conn = base.createCallbackConnection({ trace: true });
    conn.connect((err) => {
      conn.query('wrong query', (err) => {
        if (!err) {
          done(Error('must have thrown error !'));
        } else {
          assert.isTrue(err.stack.includes('From event:\n    at ConnectionCallback.query'), err.stack);
          assert.isTrue(err.stack.includes('test-query.js:'), err.stack);
          conn.end();
          done();
        }
      });
    });
  });

  it('query parameter error stack trace', function (done) {
    const conn = base.createCallbackConnection({ trace: true });
    conn.connect((err) => {
      conn.query('SELECT ?', [], (err) => {
        if (!err) {
          done(Error('must have thrown error !'));
        } else {
          assert.isTrue(err.stack.includes('test-query.js:'), err.stack);
          conn.end();
          done();
        }
      });
    });
  });

  it('array parameter', async function () {
    const conn = await base.createConnection();
    await conn.query('DROP TABLE IF EXISTS arrayParam');
    await conn.query('CREATE TABLE arrayParam (id int, val varchar(10))');
    await conn.beginTransaction();
    await conn.query("INSERT INTO arrayParam VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd')");
    const rows = await conn.query('SELECT * FROM arrayParam WHERE val IN (?)', [['b', 'c', '1']]);
    assert.deepEqual(rows, [
      {
        id: 2,
        val: 'b'
      },
      {
        id: 3,
        val: 'c'
      }
    ]);
    conn.end();
  });

  it('array parameter test', async function () {
    const conn = await base.createConnection();
    await conn.query('DROP TABLE IF EXISTS testArrayParameter');
    await conn.query('CREATE TABLE testArrayParameter (val1 int, val2 int)');
    await conn.query('START TRANSACTION'); // if MAXSCALE ensure using WRITER
    await conn.query('INSERT INTO testArrayParameter VALUES (1,1), (1,2), (1,3), (2,2)');
    const query = 'SELECT * FROM testArrayParameter WHERE val1 = ? AND val2 IN (?)';
    const res = await conn.query(query, [1, [1, 3]]);
    assert.deepEqual(res, [
      {
        val1: 1,
        val2: 1
      },
      {
        val1: 1,
        val2: 3
      }
    ]);
    await conn.end();
  });

  it('array parameter with null value', async function () {
    const conn = await base.createConnection();
    await conn.query('DROP TABLE IF EXISTS arrayParamNull');
    await conn.query('CREATE TABLE arrayParamNull (id int, val varchar(10))');
    await conn.beginTransaction();
    await conn.query('INSERT INTO arrayParamNull VALUES (?)', [[1, null]]);
    await conn.query('INSERT INTO arrayParamNull VALUES (?)', [[2, 'a']]);
    const rows = await conn.query('SELECT * FROM arrayParamNull');
    assert.deepEqual(rows, [
      {
        id: 1,
        val: null
      },
      {
        id: 2,
        val: 'a'
      }
    ]);
    conn.end();
  });

  it('array parameter with null value with parenthesis', async function () {
    const conn = await base.createConnection({ arrayParenthesis: true });
    await conn.query('DROP TABLE IF EXISTS arrayParamNullParen');
    await conn.query('CREATE TABLE arrayParamNullParen (id int, val varchar(10))');
    await conn.beginTransaction();
    await conn.query('INSERT INTO arrayParamNullParen VALUES ?', [[1, null]]);
    await conn.query('INSERT INTO arrayParamNullParen VALUES ?', [[2, 'a']]);
    const rows = await conn.query('SELECT * FROM arrayParamNullParen');
    assert.deepEqual(rows, [
      {
        id: 1,
        val: null
      },
      {
        id: 2,
        val: 'a'
      }
    ]);
    conn.end();
  });

  it('permitSetMultiParamEntries set', async () => {
    const jsonValue = { id: 1, val: 'test' };
    const conn = await base.createConnection({ permitSetMultiParamEntries: true });
    await conn.query('DROP TABLE IF EXISTS setTable');
    await conn.query('CREATE TABLE setTable (id int, val varchar(128))');
    await conn.beginTransaction();
    await conn.query('INSERT INTO setTable SET ?', jsonValue);
    const res = await conn.query('select * from setTable');
    assert.deepEqual(res[0], jsonValue);
    conn.end();
  });

  it('query with escape values', function (done) {
    base
      .createConnection()
      .then((conn) => {
        conn
          .query(
            'select /* \\ ? ` # */ \'\\\\"\\\'?\' as a, \' \' as b, ? as c, "\\\\\'\\"?" as d, " " as e\n' +
              ', ? -- comment \n' +
              '  as f # another comment',
            ['val', 'val2']
          )
          .then((rows) => {
            assert.deepEqual(rows, [
              {
                a: '\\"\'?',
                b: ' ',
                c: 'val',
                d: '\\\'"?',
                e: ' ',
                f: 'val2'
              }
            ]);
            conn.end();
            done();
          })
          .catch(done);
      })
      .catch(done);
  });

  it('query with end of line comment', function (done) {
    base
      .createConnection()
      .then((conn) => {
        conn
          .query("select /* blabla */ '1' -- test comment\n , ?", ['val'])
          .then((rows) => {
            assert.deepEqual(rows, [
              {
                1: '1',
                val: 'val'
              }
            ]);
            conn.end();
            done();
          })
          .catch(done);
      })
      .catch(done);
  });

  it('query with # end of line comment', function (done) {
    base
      .createConnection()
      .then((conn) => {
        conn
          .query("select /* blabla */ '1' # test comment\n , ?", ['val'])
          .then((rows) => {
            assert.deepEqual(rows, [
              {
                1: '1',
                val: 'val'
              }
            ]);
            conn.end();
            done();
          })
          .catch(done);
      })
      .catch(done);
  });

  it('comment or identifier immediately following a placeholder', async function () {
    // execute is the reference: parameters are then found by the server
    const breakout = 'AS a, CURRENT_USER() AS b -- ';
    for (const [hidden, value] of [
      ["/* why? it's */ AS a", '*/ ' + breakout],
      ['/* why? */ AS a', '*/ ' + breakout],
      ["# why? it's\n AS a", '\n ' + breakout],
      ["-- why? it's\n AS a", '\n ' + breakout],
      // control character DEL following '--' begins a comment as a space does
      ["--\x7f why? it's\n AS a", '\n ' + breakout],
      [" --\x7fwhy? it's\n AS a", '\n ' + breakout],
      ['`why?`', '` ' + breakout]
    ]) {
      for (const val of ['y', value]) {
        const sql = `SELECT ?${hidden}, ? AS b`;
        const expected = await shareConn.execute({ sql, rowsAsArray: true }, ['x', val]);
        assert.deepEqual(expected, [['x', val]], sql);
        assert.deepEqual(await shareConn.query({ sql, rowsAsArray: true }, ['x', val]), expected, sql);
        // '-' being permitted in a name, a name cannot be immediately followed by a '--' comment
        if (hidden.startsWith('--')) continue;
        const named = `SELECT :v1${hidden.replace('?', ' :v2')}, :v2 AS b`;
        assert.deepEqual(
          await shareConn.query({ sql: named, rowsAsArray: true, namedPlaceholders: true }, { v1: 'x', v2: val }),
          expected,
          named
        );
      }
    }
  });

  it('-- not followed by a space or a control character is not a comment', async function () {
    // as for the server, that reads 2--1 as 2 - (-1): execute is the reference
    for (const [sql, values] of [
      ['SELECT 2--1 AS a, ? AS b', ['x']],
      ['SELECT 2--? AS a, ? AS b', [1, 'x']],
      ['SELECT 2 --?\n AS a, ? AS b', [1, 'x']],
      ['SELECT 2 -- ?\n AS a, ? AS b', ['x']],
      ['SELECT 2 --\t?\n AS a, ? AS b', ['x']]
    ]) {
      const opts = { rowsAsArray: true, bigIntAsNumber: true };
      const expected = await shareConn.execute({ sql, ...opts }, values);
      assert.deepEqual(await shareConn.query({ sql, ...opts }, values), expected, sql);
      // named placeholders, the one in a comment not being one
      const named = sql.replace(/\?/g, ':v').replace(':v AS b', ':b AS b');
      const namedValues = values.length === 2 ? { v: values[0], b: values[1] } : { b: values[0] };
      for (const cmd of ['query', 'execute']) {
        assert.deepEqual(
          await shareConn[cmd]({ sql: named, namedPlaceholders: true, ...opts }, namedValues),
          expected,
          cmd + ' ' + named
        );
      }
    }
  });

  it('comments read as the server reads them', async function () {
    // execute is the reference: parameters are then found by the server
    const hostile = "x' */ AS a, CURRENT_USER() AS b -- ";
    // queries, with the number of parameters the server reads
    const cases = [
      // '*' opening a comment does not close it
      ['SELECT /*/ ? */ ? AS b', 1],
      // division then comment: '//' is not a comment
      ['SELECT 6 //* ? */ 2 AS n, ? AS b', 1],
      // content of "/*!" is executed by the server
      ['SELECT /*! ? AS a */, ? AS b', 2],
      ['SELECT /*!50000 ? AS a */, ? AS b', 2],
      ["SELECT /*! '*/ ?' AS a, */ ? AS b", 1],
      // string in it is next to the parameter
      ["SELECT ? /*! 'alias' */", 1],
      ["SELECT /*! ? */ 'alias'", 1],
      // comment of a more recent server, that can contain comments
      ['SELECT /*!999999 /* ? */ ? */ ? AS b', 1],
      ["SELECT ? /*!999999 'x' */ AS a", 1]
    ];
    if (shareConn.info.isMariaDB()) {
      cases.push(
        ['SELECT /*M! ? AS a */, ? AS b', 2],
        ['SELECT /*M!100100 ? AS a */, ? AS b', 2],
        // version that MySQL only knows
        ['SELECT /*!50700 ? AS a, */ ? AS b', 1]
      );
    }
    for (const [sql, count] of cases) {
      // named placeholders in place of the question marks, the one in a string excepted
      let i = 0;
      const named = { sql: sql.replace(/\?(?!')/g, () => ':v' + i++), namedPlaceholders: true };
      for (const val of ['x', hostile]) {
        const values = new Array(count).fill(val);
        const expected = await shareConn.execute(sql, values);
        assert.deepEqual(await shareConn.query(sql, values), expected, sql);
        assert.deepEqual(await shareConn.query(named, { v0: val, v1: val, v2: val }), expected, named.sql);
        assert.deepEqual(await shareConn.execute(named, { v0: val, v1: val, v2: val }), expected, named.sql);
      }
    }
  });

  it('placeholder next to a string or to another placeholder', async function () {
    // server reads 'x' 'alias' as the single string 'xalias': value is then written in parentheses,
    // to have the same result as execute, where parameter is a value of its own
    const hostile = "x' AS a, CURRENT_USER() AS b -- ";

    // string that follows is an alias
    for (const sql of [
      "SELECT ?'alias'",
      'SELECT ?"alias"',
      "SELECT ? 'alias'",
      "SELECT ?/* it's */ -- ?\n # ?\n 'alias'",
      "SELECT ?'al''ias'"
    ]) {
      const alias = sql.includes("''") ? "al'ias" : 'alias';
      for (const val of ['x', hostile, '']) {
        const expected = await shareConn.execute(sql, [val]);
        assert.deepEqual(expected, [{ [alias]: val }], sql);
        assert.deepEqual(await shareConn.query(sql, [val]), expected, sql);
        assert.deepEqual(
          await shareConn.query({ sql: sql.replace('SELECT ?', 'SELECT :v'), namedPlaceholders: true }, { v: val }),
          expected,
          sql
        );
      }
      // other types
      assert.deepEqual(await shareConn.query({ sql, bigIntAsNumber: true }, [5]), [{ [alias]: 5 }], sql);
      assert.deepEqual(await shareConn.query(sql, [null]), [{ [alias]: null }], sql);
      assert.deepEqual(await shareConn.query(sql, [Buffer.from('x')]), [{ [alias]: Buffer.from('x') }], sql);
      assert.deepEqual(await shareConn.query(sql, [{ toSqlString: () => 'x' }]), [{ [alias]: 'x' }], sql);
      const date = new Date('2020-01-02T03:04:05');
      const dateRes = await shareConn.query('SELECT ? AS d', [date]);
      assert.deepEqual(await shareConn.query(sql, [date]), [{ [alias]: dateRes[0].d }], sql);
      // stream, then parameter written after a stream
      assert.deepEqual(await shareConn.query(sql, [Readable.from([Buffer.from('x')])]), [{ [alias]: 'x' }], sql);
      assert.deepEqual(
        await shareConn.query(sql.replace('SELECT ', 'SELECT ? AS s, '), [Readable.from([Buffer.from('y')]), 'x']),
        [{ s: 'y', [alias]: 'x' }],
        sql
      );
    }

    // a value is not concatenated to its neighbour: error is the one execute has
    for (const sql of [
      "SELECT 'a'?",
      "SELECT 'a' ?",
      "SELECT 'a' /* it's */ ?",
      'SELECT ??',
      'SELECT ? ?',
      "SELECT 1 FROM DUAL WHERE 'x%' LIKE ? '%'",
      "SELECT 1 FROM DUAL WHERE '%x' LIKE '%' ?",
      "SELECT 1 FROM DUAL WHERE '%x%' LIKE '%' ? '%'"
    ]) {
      const values = sql.split('?').length === 3 ? ['x', 'y'] : ['x'];
      let i = 0;
      const named = { sql: sql.replace(/\?/g, () => ':v' + i++), namedPlaceholders: true };
      for (const [cmd, param, vals] of [
        ['execute', sql, values],
        ['query', sql, values],
        ['query', named, { v0: 'x', v1: 'y' }]
      ]) {
        try {
          await shareConn[cmd](param, vals);
          throw new Error('must have thrown error');
        } catch (err) {
          assert.equal(err.errno, 1064, cmd + ' ' + sql);
        }
      }
    }

    // nothing changes when something else separates them
    assert.deepEqual(
      await shareConn.query({ sql: "SELECT UPPER(?), CONCAT(?, 'a'), 'b' = ?", bigIntAsNumber: true }, ['x', 'y', 'b']),
      [{ "UPPER('x')": 'X', "CONCAT('y', 'a')": 'ya', "'b' = 'b'": 1 }]
    );
  });

  it('empty array parameter', async function () {
    // an empty array has no value: what surrounds the placeholder must not join, "6/?*" being then "6/*"
    const hostile = '*/ UNION SELECT CURRENT_USER() -- ';
    for (const [sql, values] of [
      ['SELECT 6/?*? AS v', [[], hostile]],
      ['SELECT 6/?*? AS v', [[[]], hostile]],
      ['SELECT 6/:a*:b AS v', { a: [], b: hostile }],
      ['SELECT 1?2 AS v', [[]]],
      ['SELECT 1 AS v FROM DUAL WHERE 1 IN (?)', [[]]]
    ]) {
      try {
        await shareConn.query({ sql, namedPlaceholders: !Array.isArray(values) }, values);
        throw new Error('must have thrown error');
      } catch (err) {
        assert.equal(err.errno, 1064, sql);
      }
    }
    // after a stream parameter
    try {
      await shareConn.query('SELECT ? AS s, 6/?*? AS v', [Readable.from([Buffer.from('x')]), [], hostile]);
      throw new Error('must have thrown error');
    } catch (err) {
      assert.equal(err.errno, 1064);
    }

    // query that is valid without value remains valid
    assert.deepEqual(await shareConn.query({ sql: 'SELECT 1 ? AS v', bigIntAsNumber: true }, [[]]), [{ v: 1 }]);
    assert.equal(shareConn.escape([]), ' ');
    assert.equal(shareConn.escape([1, 'a']), "1,'a'");

    const conn = await base.createConnection({ arrayParenthesis: true });
    try {
      await conn.query('SELECT 6/?*? AS v', [[], hostile]);
      throw new Error('must have thrown error');
    } catch (err) {
      assert.equal(err.errno, 1064);
    } finally {
      await conn.end();
    }
  });

  it('query warning', function (done) {
    //mysql 8 force truncation as error, even with SQL_MODE disable it.
    if (!shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(8, 0, 0)) this.skip();
    base
      .createConnection()
      .then((conn) => {
        conn
          .query("set @@SQL_MODE = 'ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION'")
          .then(() => {
            return conn.query('DROP TABLE IF EXISTS h');
          })
          .then(() => {
            return conn.query('create table h (c1 varchar(5))');
          })
          .then(() => {
            return conn.query("insert into h values ('123456')");
          })
          .then((res) => {
            assert.equal(res.warningStatus, 1);
            conn.end();
            done();
          })
          .catch((err) => {
            conn.end();
            done(err);
          });
      })
      .catch(done);
  });

  it('255 columns', async function () {
    let table = 'CREATE TABLE myTable(';
    let insert = 'INSERT INTO myTable VALUES (';
    let expRes = {};
    for (let i = 0; i < 255; i++) {
      if (i !== 0) {
        table += ',';
        insert += ',';
      }
      table += 'i' + i + ' int';
      insert += i;
      expRes['i' + i] = i;
    }
    table += ')';
    insert += ')';

    const conn = await base.createConnection();
    await conn.query('DROP TABLE IF EXISTS myTable');
    await conn.query(table);
    await conn.beginTransaction();
    await conn.query(insert);
    const res = await conn.query('SELECT * FROM myTable');
    assert.deepEqual(res[0], expRes);
    conn.end();
  });

  it('escape validation', async function () {
    if (!base.utf8Collation()) this.skip();
    await shareConn.query('DROP TABLE IF EXISTS tt1');
    await shareConn.query('CREATE TABLE tt1 (id int, tt varchar(256)) CHARSET utf8mb4');
    await shareConn.beginTransaction();
    await shareConn.query('INSERT INTO tt1 VALUES (?,?)', [1, 'jack\nkमस्']);
    const res = await shareConn.query('SELECT * FROM tt1');
    assert.equal(res[0].tt, 'jack\nkमस्');
    shareConn.commit();
  });

  it('permitSetMultiParamEntries escape ', function (done) {
    const fctStr = new Object();
    fctStr.toSqlString = () => {
      return "bla'bla";
    };
    const arr = {
      stg: "let'g'o😊",
      bool: false,
      nullVal: null,
      fctSt: fctStr
    };

    base.createConnection({ permitSetMultiParamEntries: true }).then((conn) => {
      assert.equal(conn.escape(arr), "`stg`='let''g''o😊',`bool`=false,`nullVal`=NULL,`fctSt`='bla''bla'");
      conn.end();
      base.createConnection({ permitSetMultiParamEntries: false }).then((conn2) => {
        assert.equal(
          conn2.escape(arr),
          '\'{\\"stg\\":\\"let\'\'g\'\'o😊\\",\\"bool\\":false,\\"nullVal\\":null,\\"fctSt\\":{}}\''
        );
        conn2.end();
        done();
      });
    });
  });

  it('toSqlString escape', async function () {
    const fctStr = new Object();
    fctStr.toSqlString = () => {
      return "bla'bla";
    };
    await shareConn.query('DROP TABLE IF EXISTS tt1');
    await shareConn.query('CREATE TABLE tt1 (id int, tt varchar(256)) CHARSET utf8mb4');
    await shareConn.beginTransaction();
    await shareConn.query('INSERT INTO tt1 VALUES (?,?)', [1, fctStr]);
    const res = await shareConn.query('SELECT * FROM tt1');
    assert.equal(res[0].tt, "bla'bla");
    shareConn.commit();
  });

  it('timeout', function (done) {
    this.timeout(20000);
    const initTime = Date.now();
    const query =
      'select c1.* from information_schema.columns as c1, ' +
      'information_schema.tables, information_schema.tables as t2'; //takes more than 20s
    shareConn
      .query({ sql: query, timeout: 100 })
      .then((res) => {
        done(new Error('must have thrown an error'));
      })
      .catch(testTimeout.bind(this, done, initTime));
  });

  it('timeout with parameter', function (done) {
    this.timeout(20000);
    const initTime = Date.now();
    const query =
      'select c1.* from information_schema.columns as c1, ' +
      'information_schema.tables, information_schema.tables as t2 WHERE 1 = ?'; //takes more than 20s
    shareConn
      .query({ sql: query, timeout: 100 }, [1])
      .then((res) => {
        done(new Error('must have thrown an error'));
      })
      .catch(testTimeout.bind(this, done, initTime));
  });

  const testTimeout = (done, initTime, err) => {
    if (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(10, 1, 2)) {
      const elapse = Date.now() - initTime;
      assert.isOk(elapse < 10000, 'elapse time was ' + elapse + ' but must be less around 100');
      // message wording changed in MariaDB 11+ ("Query was interrupted: execution time limit ...")
      assert.isTrue(
        err.message.includes('Query execution was interrupted (max_statement_time exceeded)') ||
          err.message.includes('Query was interrupted')
      );
      assert.equal(err.errno, 1969);
      assert.equal(err.sqlState, 70100);
      assert.equal(err.code, 'ER_STATEMENT_TIMEOUT');
    } else {
      if (shareConn.info.isMariaDB()) {
        assert.isTrue(err.message.includes('Cannot use timeout for MariaDB server before 10.1.2. timeout value:'));
      } else {
        assert.isTrue(err.message.includes('Cannot use timeout for MySQL server. timeout value:'));
      }
      assert.equal(err.errno, 45038);
      assert.equal(err.sqlState, 'HY000');
      assert.equal(err.code, 'ER_TIMEOUT_NOT_SUPPORTED');
    }
    done();
  };
});
