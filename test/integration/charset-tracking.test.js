//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { createConnection, isMaxscale } from '../base.js';
import Conf from '../conf.js';

// The connector exchanges with the server in UTF-8 only: the SQL it sends is parsed and escaped as UTF-8. With
// another session charset, the server would not read a query as the connector wrote it, and a quote could end a
// string literal. So the connection is closed as soon as the server announces a character_set_client that is not
// UTF-8, whatever changed it ('SET NAMES', 'SET character_set_client', initSql).
// The list of the variables a server announces is a setting that can leave character_set_client out: the connector
// then adds it to the list of the session, in the command that sets the charset.
describe('session charset other than UTF-8 closes the connection, whatever the variables the server announces', () => {
  let shareConn;
  // lists of announced variables set for the session: without character_set_client, or '*' that has to be kept
  const LISTS = ['autocommit,time_zone', '', '*'];
  const MARKER = ', 1 AS broke -- ';
  const VALUES = ["ࠟ\\'" + MARKER, "€\\'" + MARKER, "ࠟ'" + MARKER, "a\\'" + MARKER];

  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
  });

  afterAll(async () => {
    await shareConn.end();
  });

  const unsupported = () =>
    isMaxscale(shareConn) ||
    (shareConn.info.isMariaDB() ? !shareConn.info.hasMinVersion(10, 2, 2) : !shareConn.info.hasMinVersion(5, 7, 0));

  // session is in UTF-8, its charset is announced by the server, and a parameter stays one string literal
  const checkUtf8 = async (conn, expected = 'utf8mb4') => {
    const state = await conn.query('SELECT @@character_set_client AS cs, @@session_track_system_variables AS t');
    assert.equal(state[0].cs.replace('utf8mb3', 'utf8'), expected);
    assert.isTrue(conn.info.collation.isUtf8());
    assert.equal(conn.info.collation.maxLength, expected === 'utf8mb4' ? 4 : 3);
    assert.isTrue(state[0].t === '*' || state[0].t.split(',').includes('character_set_client'), state[0].t);
    for (const value of VALUES) {
      assert.deepEqual(await conn.query('SELECT ? AS v', [value]), [{ v: value }], value);
    }
  };

  const assertUnsupportedCharset = (err, charset) => {
    assert.equal(err.code, 'ER_UNSUPPORTED_CHARSET', err.message);
    assert.equal(err.errno, 45068);
    assert.isTrue(err.fatal);
    assert.include(err.message, `Session charset has been set to '${charset}'`);
  };

  // command changing the charset ends in error, the connection being closed
  const checkClosedBy = async (conn, sql, charset) => {
    try {
      await conn.query(sql);
      assert.fail('must have thrown an error');
    } catch (err) {
      assertUnsupportedCharset(err, charset);
    }
    assert.isFalse(conn.isValid());
    try {
      await conn.query('SELECT 1');
      assert.fail('must have thrown an error');
    } catch (err) {
      assert.isTrue(err.fatal);
    }
  };

  for (const list of LISTS) {
    const sessionVariables = { session_track_system_variables: list };

    test(`list '${list}': charset set by initSql`, async ({ skip }) => {
      if (unsupported()) return skip();
      try {
        const conn = await createConnection({ sessionVariables, initSql: 'SET NAMES sjis' });
        await conn.end();
        assert.fail('must have thrown an error');
      } catch (err) {
        // error of the command setting the charset is the cause of the connection error
        assert.equal(err.code, 'ER_INITIAL_SQL_ERROR', err.message);
        assert.isTrue(err.fatal);
        assert.include(err.message, "Session charset has been set to 'sjis'");
        assert.include(err.message, '45068');
      }
    });

    test(`list '${list}': charset set by a query`, async ({ skip }) => {
      if (unsupported()) return skip();
      for (const [sql, charset] of [
        ['SET NAMES gbk', 'gbk'],
        ['SET NAMES latin1', 'latin1'],
        ['SET NAMES binary', 'binary'],
        ["SET time_zone = '+00:00', character_set_client = cp850", 'cp850'],
        ['SELECT 1; SET NAMES sjis; SELECT 2', 'sjis']
      ]) {
        const conn = await createConnection({ sessionVariables, multipleStatements: true });
        try {
          await checkUtf8(conn);
          await checkClosedBy(conn, sql, charset);
        } finally {
          await conn.end().catch(() => {});
        }
      }
    });

    test(`list '${list}': UTF-8 charset set by a query`, async ({ skip }) => {
      if (unsupported()) return skip();
      const conn = await createConnection({ sessionVariables });
      try {
        // 'utf8' names utf8mb3 or utf8mb4, depending on the server version and on its old_mode
        const utf8 = (await conn.query("SELECT CHARSET(_utf8'a') AS cs"))[0].cs.replace('utf8mb3', 'utf8');
        await conn.query('SET NAMES utf8');
        await checkUtf8(conn, utf8);
        await conn.query('SET NAMES utf8mb4 COLLATE utf8mb4_bin');
        await checkUtf8(conn);
        await conn.query('SET character_set_client = utf8mb3');
        await checkUtf8(conn, 'utf8');
        await conn.query('SET character_set_client = utf8mb4');
        await checkUtf8(conn);
      } finally {
        await conn.end();
      }
    });

    test(`list '${list}': charset or collation option of another charset is ignored`, async ({ skip }) => {
      if (unsupported()) return skip();
      const warnings = [];
      const logger = { warning: (msg) => warnings.push(msg) };
      for (const opts of [{ charset: 'gbk' }, { collation: 'GBK_CHINESE_CI' }, { charsetNumber: 28 }]) {
        const conn = await createConnection({ sessionVariables, logger, ...opts });
        try {
          await checkUtf8(conn);
          await checkClosedBy(conn, 'SET NAMES sjis', 'sjis');
        } finally {
          await conn.end().catch(() => {});
        }
      }
      assert.equal(warnings.length, 3, warnings.join('\n'));
    });
  }

  for (const list of LISTS) {
    const sessionVariables = { session_track_system_variables: list };

    test(`list '${list}': charset set by a query after a reset`, async ({ skip }) => {
      if (unsupported() || (shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(10, 2, 4))) return skip();
      const conn = await createConnection({ sessionVariables });
      try {
        await conn.query('SET NAMES utf8');
        await conn.reset();
        await checkUtf8(conn);
        await checkClosedBy(conn, 'SET NAMES sjis', 'sjis');
      } finally {
        await conn.end().catch(() => {});
      }
    });

    test(`list '${list}': charset set by a query after a change of user`, async ({ skip }) => {
      if (unsupported() || !shareConn.info.isMariaDB()) return skip();
      const conn = await createConnection({ sessionVariables });
      try {
        await conn.query('SET NAMES utf8');
        await conn.changeUser({ user: Conf.baseConfig.user, password: Conf.baseConfig.password });
        await checkUtf8(conn);
        await checkClosedBy(conn, 'SET NAMES sjis', 'sjis');
      } finally {
        await conn.end().catch(() => {});
      }
    });
  }

  test('pool: connection whose charset has been changed is not reused', async ({ skip }) => {
    if (unsupported()) return skip();
    const { createPool } = await import('../base.js');
    const pool = createPool({ connectionLimit: 1 });
    try {
      const conn = await pool.getConnection();
      const threadId = conn.threadId;
      await checkClosedBy(conn, 'SET NAMES sjis', 'sjis');
      await conn.release();
      const rows = await pool.query('SELECT CONNECTION_ID() AS id, @@character_set_client AS cs');
      assert.notEqual(Number(rows[0].id), threadId);
      assert.equal(rows[0].cs, 'utf8mb4');
    } finally {
      await pool.end();
    }
  });

  test('default list is kept', async ({ skip }) => {
    if (unsupported()) return skip();
    const expected = (await shareConn.query('SELECT @@global.session_track_system_variables AS t'))[0].t;
    if (expected !== '*' && !expected.split(',').includes('character_set_client')) return skip();
    const conn = await createConnection();
    try {
      const state = await conn.query('SELECT @@session_track_system_variables AS t');
      assert.deepEqual(state[0].t.split(',').sort(), expected.split(',').sort());
    } finally {
      await conn.end();
    }
  });
});
