//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

const base = require('../base.js');
const Conf = require('../conf');
const { assert } = require('chai');

// String parameters are escaped according to the charset of the session. The connector knows a charset changed by a
// query ('SET NAMES', initSql) only when the server announces the change of character_set_client, and the list of
// the variables a server announces is a setting that can leave it out: parameters were then escaped for the previous
// charset, and a quote could end the string literal. When the server does not announce character_set_client for the
// session, the connector adds it to the list of the session, in the command that sets the charset.
describe('charset changed by a query is known whatever the variables the server announces', () => {
  // lists of announced variables set for the session: without character_set_client, or '*' that has to be kept
  const LISTS = ['autocommit,time_zone', '', '*'];
  const MARKER = ', 1 AS broke -- ';
  // last byte of the utf8 form of the first character is a lead byte in sjis or gbk
  const VALUES = ["ࠟ\\'" + MARKER, "€\\'" + MARKER, "ࠟ'" + MARKER, "a\\'" + MARKER];

  const unsupported = () =>
    base.isMaxscale() ||
    (shareConn.info.isMariaDB() ? !shareConn.info.hasMinVersion(10, 2, 2) : !shareConn.info.hasMinVersion(5, 7, 0));

  // connector and server agree on the charset, and a parameter stays one string literal
  const checkCharset = async (conn, expected) => {
    const state = await conn.query('SELECT @@character_set_client AS cs, @@session_track_system_variables AS t');
    assert.equal(state[0].cs, expected);
    assert.equal(conn.info.collation.charset, expected === 'utf8mb4' ? 'utf8' : expected);
    assert.isTrue(state[0].t === '*' || state[0].t.split(',').includes('character_set_client'), state[0].t);
    for (const value of VALUES) {
      const rows = await conn.query('SELECT ? AS v', [value]);
      assert.deepEqual(Object.keys(rows[0]), ['v'], value);
    }
    const ascii = "a\\'b";
    assert.deepEqual(await conn.query('SELECT ? AS v', [ascii]), [{ v: ascii }]);
  };

  for (const list of LISTS) {
    const sessionVariables = { session_track_system_variables: list };

    it(`list '${list}': charset set by initSql`, async function () {
      if (unsupported()) this.skip();
      const conn = await base.createConnection({ sessionVariables, initSql: 'SET NAMES sjis' });
      try {
        await checkCharset(conn, 'sjis');
      } finally {
        await conn.end();
      }
    });

    it(`list '${list}': charset set by a query`, async function () {
      if (unsupported()) this.skip();
      const conn = await base.createConnection({ sessionVariables });
      try {
        await checkCharset(conn, 'utf8mb4');
        await conn.query('SET NAMES gbk');
        await checkCharset(conn, 'gbk');
        await conn.query('SET NAMES sjis');
        await checkCharset(conn, 'sjis');
      } finally {
        await conn.end();
      }
    });

    it(`list '${list}': charset option, then charset set by a query`, async function () {
      if (unsupported()) this.skip();
      const conn = await base.createConnection({ sessionVariables, charset: 'gbk' });
      try {
        await checkCharset(conn, 'gbk');
        await conn.query('SET NAMES sjis');
        await checkCharset(conn, 'sjis');
      } finally {
        await conn.end();
      }
    });

    it(`list '${list}': collation option, then charset set by a query`, async function () {
      if (unsupported()) this.skip();
      const conn = await base.createConnection({ sessionVariables, collation: 'GBK_CHINESE_CI' });
      try {
        await checkCharset(conn, 'gbk');
        await conn.query('SET NAMES sjis');
        await checkCharset(conn, 'sjis');
      } finally {
        await conn.end();
      }
    });
  }

  for (const list of LISTS) {
    const sessionVariables = { session_track_system_variables: list };

    it(`list '${list}': charset set by a query after a reset`, async function () {
      if (unsupported() || (shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(10, 2, 4))) this.skip();
      const conn = await base.createConnection({ sessionVariables });
      try {
        await conn.query('SET NAMES gbk');
        await conn.reset();
        await checkCharset(conn, 'utf8mb4');
        await conn.query('SET NAMES sjis');
        await checkCharset(conn, 'sjis');
      } finally {
        await conn.end();
      }
    });

    it(`list '${list}': charset set by a query after a change of user`, async function () {
      if (unsupported() || !shareConn.info.isMariaDB()) this.skip();
      const conn = await base.createConnection({ sessionVariables });
      try {
        await conn.query('SET NAMES gbk');
        await conn.changeUser({ user: Conf.baseConfig.user, password: Conf.baseConfig.password });
        await checkCharset(conn, 'utf8mb4');
        await conn.query('SET NAMES sjis');
        await checkCharset(conn, 'sjis');
      } finally {
        await conn.end();
      }
    });
  }

  it('default list is kept', async function () {
    if (unsupported()) this.skip();
    const expected = (await shareConn.query('SELECT @@global.session_track_system_variables AS t'))[0].t;
    if (expected !== '*' && !expected.split(',').includes('character_set_client')) this.skip();
    for (const opts of [{}, { charset: 'gbk' }]) {
      const conn = await base.createConnection(opts);
      try {
        const state = await conn.query('SELECT @@session_track_system_variables AS t');
        assert.deepEqual(state[0].t.split(',').sort(), expected.split(',').sort());
      } finally {
        await conn.end();
      }
    }
  });
});
