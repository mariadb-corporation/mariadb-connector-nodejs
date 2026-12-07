//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { createConnection, isMaxscale } from '../base.js';
import Conf from '../conf.js';

// The connector knows the NO_BACKSLASH_ESCAPES mode from the status of the last answer it read.
// With pipelining, a query is encoded before the answer to the previous command is read: sent
// right behind a SET sql_mode=...NO_BACKSLASH_ESCAPES, a quote escaped as \' closed the literal
// for the server, already in the new mode. Same for a string returned by escape() and sent after
// the mode changed. The quote is doubled whatever the status, '' being a quote in both modes.
describe('quote escaping does not depend on the session mode', () => {
  let shareConn;
  const SET_NBE = "SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')";
  const INJECTION = "x' OR 1=1 -- ";
  const UNION = "x' UNION SELECT id, secret FROM quoteModeVault -- ";

  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
    await shareConn.query('DROP TABLE IF EXISTS quoteModeUsers');
    await shareConn.query('DROP TABLE IF EXISTS quoteModeVault');
    await shareConn.query('CREATE TABLE quoteModeUsers (id INT, name VARCHAR(64), pin VARBINARY(64))');
    await shareConn.query("INSERT INTO quoteModeUsers VALUES (1,'alice','1234'),(2,'bob','5678')");
    await shareConn.query('CREATE TABLE quoteModeVault (id INT, secret VARCHAR(64))');
    await shareConn.query("INSERT INTO quoteModeVault VALUES (99,'must not leak')");
  });

  afterAll(async () => {
    await shareConn.query('DROP TABLE IF EXISTS quoteModeUsers');
    await shareConn.query('DROP TABLE IF EXISTS quoteModeVault');
    await shareConn.end();
  });

  for (const charset of ['utf8mb4', 'latin1', 'big5', 'gbk', 'sjis']) {
    test(`${charset}: parameters of a query pipelined behind SET sql_mode stay inside the literal`, async ({
      skip
    }) => {
      if (charset !== 'utf8mb4' && isMaxscale(shareConn)) return skip();
      for (const value of [INJECTION, UNION, Buffer.from(INJECTION), Buffer.from(UNION)]) {
        const conn = await createConnection({ charset });
        try {
          // not awaited: the next query is encoded and sent before the answer to the SET is read
          const set = conn.query(SET_NBE);
          const select = conn.query('SELECT id, name FROM quoteModeUsers WHERE pin = ?', [value]);
          const echo = conn.query('SELECT ? AS v', [value]);
          await set;
          assert.deepEqual(await select, [], String(value));
          // no backslash in the value: it is read exactly, the connector being wrong about the mode
          assert.deepEqual((await echo)[0].v, value);
          const mode = await conn.query('SELECT @@sql_mode AS m');
          assert.include(mode[0].m, 'NO_BACKSLASH_ESCAPES');
        } finally {
          await conn.end();
        }
      }
    });

    test(`${charset}: escape() result sent after the mode changed stays inside the literal`, async ({ skip }) => {
      if (charset !== 'utf8mb4' && isMaxscale(shareConn)) return skip();
      const conn = await createConnection({ charset });
      try {
        const escaped = [INJECTION, UNION, "it's", "''", "a'b'c"].map((v) => [v, conn.escape(v)]);
        const escapedBuf = conn.escape(Buffer.from(UNION));
        await conn.query(SET_NBE);
        for (const [value, literal] of escaped) {
          assert.deepEqual(await conn.query(`SELECT id, name FROM quoteModeUsers WHERE pin = ${literal}`), [], value);
          assert.equal((await conn.query(`SELECT ${literal} AS v`))[0].v, value);
        }
        assert.deepEqual(await conn.query(`SELECT id, name FROM quoteModeUsers WHERE pin = ${escapedBuf}`), []);
      } finally {
        await conn.end();
      }
    });

    for (const mode of ['', 'NO_BACKSLASH_ESCAPES']) {
      test(`${charset}: values are read exactly when the mode is known (sql_mode='${mode}')`, async ({ skip }) => {
        if (charset !== 'utf8mb4' && isMaxscale(shareConn)) return skip();
        const conn = await createConnection({ charset });
        try {
          await conn.query(`SET SESSION sql_mode='${mode}'`);
          const values = [
            "'",
            "''",
            "'''",
            "it's",
            "\\'",
            "'\\",
            "\\\\'",
            "a'b\\c'd\\\\e''f",
            INJECTION,
            "\\' OR 1=1 -- ",
            "x'" + 'abcdefghij'.repeat(10) + "'",
            'tab\tnl\ncr\rz\u001anul\0"dq"'
          ];
          for (const value of values) {
            assert.equal((await conn.query('SELECT ? AS v', [value]))[0].v, value, JSON.stringify(value));
            assert.equal((await conn.query(`SELECT ${conn.escape(value)} AS v`))[0].v, value, JSON.stringify(value));
            const buf = Buffer.from(value, 'latin1');
            assert.deepEqual((await conn.query('SELECT ? AS v', [buf]))[0].v, buf, JSON.stringify(value));
            assert.deepEqual((await conn.query(`SELECT ${conn.escape(buf)} AS v`))[0].v, buf, JSON.stringify(value));
            assert.deepEqual(await conn.query('SELECT id FROM quoteModeUsers WHERE pin = ?', [value]), []);
          }
        } finally {
          await conn.end();
        }
      });
    }
  }
});
