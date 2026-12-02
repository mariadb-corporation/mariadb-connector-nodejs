//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { createConnection } from '../base.js';
import Conf from '../conf.js';

// Under latin1 / ascii / binary, a character above U+00FF was truncated to its low 8 bits after
// escaping: U+0127 reached the server as a quote, U+015C as a backslash and U+0160 as a backtick
// (CONJS-391). A statement naming only sbEscapeUsers must never return or change a sbEscapeVault
// row, and no column but the named one may be written.
describe('single-byte charset escaping', () => {
  let shareConn;
  const UNION = ' UNION SELECT id, secret FROM sbEscapeVault -- ';
  const SELECT = 'SELECT id, name FROM sbEscapeUsers WHERE name = ';

  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
    await shareConn.query('DROP TABLE IF EXISTS sbEscapeUsers');
    await shareConn.query('DROP TABLE IF EXISTS sbEscapeVault');
    await shareConn.query('CREATE TABLE sbEscapeUsers (id INT, name VARCHAR(128), secret VARCHAR(64))');
    await shareConn.query("INSERT INTO sbEscapeUsers VALUES (1,'alice','alice-secret'),(2,'bob','bob-secret')");
    await shareConn.query('CREATE TABLE sbEscapeVault (id INT, secret VARCHAR(64))');
    await shareConn.query("INSERT INTO sbEscapeVault VALUES (99,'must not leak')");
  });

  afterAll(async () => {
    await shareConn.query('DROP TABLE IF EXISTS sbEscapeUsers');
    await shareConn.query('DROP TABLE IF EXISTS sbEscapeVault');
    await shareConn.end();
  });

  for (const charset of ['latin1', 'ascii', 'binary']) {
    test(`${charset}: string parameter and escape() stay inside the literal`, async () => {
      const conn = await createConnection({ charset });
      try {
        // U+0127 -> quote; U+015C -> backslash, neutralizing the escape of the following quote
        for (const attack of ['ħ' + UNION, "Ŝ'" + UNION, "xħŜ'" + UNION]) {
          assert.deepEqual(await conn.query(SELECT + '?', [attack]), [], JSON.stringify(attack));
          assert.deepEqual(await conn.query(SELECT + conn.escape(attack)), [], `escape(${JSON.stringify(attack)})`);
          assert.deepEqual(await conn.execute(SELECT + '?', [attack]), [], `execute ${JSON.stringify(attack)}`);
        }
      } finally {
        await conn.end();
      }
    });

    test(`${charset}: escapeId() stays inside the identifier`, async () => {
      const conn = await createConnection({ charset });
      try {
        // U+0160 -> backtick
        const id = conn.escapeId('nameŠ FROM sbEscapeUsers UNION SELECT secret FROM sbEscapeVault -- ');
        try {
          await conn.query(`SELECT ${id} FROM sbEscapeUsers`);
          throw new Error('must have thrown error');
        } catch (err) {
          // the whole value is one identifier, so the column simply does not exist
          assert.equal(err.code, 'ER_BAD_FIELD_ERROR', err.message);
        }
      } finally {
        await conn.end();
      }
    });

    test(`${charset}: object key of SET ? stays inside the identifier`, async () => {
      const conn = await createConnection({ charset, permitSetMultiParamEntries: true });
      try {
        const malicious = { ['nameŠ = ħpwnedħ, Šsecret']: 'pwned' };
        try {
          await conn.query('UPDATE sbEscapeUsers SET ? WHERE id = 2', [malicious]);
          throw new Error('must have thrown error');
        } catch (err) {
          assert.equal(err.code, 'ER_BAD_FIELD_ERROR', err.message);
        }
        assert.deepEqual(await shareConn.query('SELECT name, secret FROM sbEscapeUsers WHERE id = 2'), [
          { name: 'bob', secret: 'bob-secret' }
        ]);
      } finally {
        await conn.end();
      }
    });

    test(`${charset}: values are not altered, unencodable characters become '?'`, async () => {
      const conn = await createConnection({ charset });
      try {
        const rows = await conn.query('SELECT ? AS v, ? AS w', ["it's a \\ test", 'aħŜŠb']);
        assert.equal(String(rows[0].v), "it's a \\ test");
        assert.equal(String(rows[0].w), 'a???b');
        const escaped = await conn.query('SELECT ' + conn.escape('aħb') + ' AS v');
        assert.equal(String(escaped[0].v), 'a?b');
      } finally {
        await conn.end();
      }
    });
  }

  test('latin1: characters up to U+00FF are stored unchanged', async () => {
    const conn = await createConnection({ charset: 'latin1' });
    try {
      const rows = await conn.query('SELECT ? AS v', ["éÿ'à"]);
      assert.equal(rows[0].v, "éÿ'à");
    } finally {
      await conn.end();
    }
  });
});
