//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { createConnection } from '../base.js';
import Conf from '../conf.js';

describe.sequential('streaming', () => {
  const fileName = path.join(os.tmpdir(), 'tempBigFile.txt');
  const halfFileName = path.join(os.tmpdir(), 'tempHalfFile.txt');
  const size = 20 * 1024 * 1024;
  let buf = Buffer.alloc(size);
  let buf2 = Buffer.alloc(size / 2);
  let maxAllowedSize;
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
    await shareConn.query('DROP TABLE IF EXISTS Streaming');
    await shareConn.query(
      'CREATE TABLE Streaming (id int NOT NULL AUTO_INCREMENT, b longblob, c varchar(10), d longblob, e varchar(10), ' +
        'PRIMARY KEY (id))'
    );
    const rows = await shareConn.query('SELECT @@max_allowed_packet as t');
    maxAllowedSize = Number(rows[0].t);
    createTmpFiles();
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
    try {
      fs.unlinkSync(fileName);
      fs.unlinkSync(halfFileName);
    } catch (e) {
      // eat
    }
    buf = null;
    buf2 = null;
  });

  test('Streaming url content', async ({ skip }) => {
    const url =
      'https://repo1.maven.org/maven2/org/mariadb/jdbc/mariadb-java-client/2.3.0/mariadb-java-client-2.3.0.jar';

    // the content comes from an external site: ensure it is responding first,
    // skipping the test when there is no network access or the site doesn't answer
    const responding = await new Promise((resolve) => {
      const req = https.request(url, { method: 'HEAD', timeout: 5000 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
      req.end();
    });
    if (!responding) return skip();

    // dedicated connection: if the download stops before the end, the INSERT never completes,
    // and must not block the shared connection used by the following tests
    const conn = await createConnection();
    try {
      await conn.query('DROP TABLE IF EXISTS StreamingContent');
      await conn.query(
        'CREATE TABLE StreamingContent (id int NOT NULL AUTO_INCREMENT, b longblob, c varchar(10), PRIMARY KEY (id))'
      );
      await new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: 10000 }, (readableStream) => {
          if (readableStream.statusCode !== 200) {
            readableStream.resume();
            return reject(new Error(`unexpected HTTP status ${readableStream.statusCode} downloading ${url}`));
          }
          readableStream.on('close', () => {
            if (!readableStream.complete) reject(new Error(`download of ${url} stopped before the end`));
          });
          conn
            .query('INSERT INTO StreamingContent (b, c) VALUE (?, ?)', [readableStream, null])
            .then(() => conn.query('SELECT * FROM StreamingContent'))
            .then((rows) => {
              assert.equal(rows.length, 1);
              assert.equal(rows[0].b.length, Number(readableStream.headers['content-length']));
              resolve();
            })
            .catch(reject);
        });
        req.on('timeout', () => {
          reject(new Error(`download of ${url} stalled`));
          req.destroy();
        });
        req.on('error', reject);
      });
      await conn.end();
    } catch (err) {
      conn.destroy();
      throw err;
    }
  }, 30000);

  test('Streaming single parameter', async ({ skip }) => {
    if (maxAllowedSize <= size) return skip();
    const r = fs.createReadStream(fileName);
    await shareConn.query('truncate Streaming');
    await shareConn.beginTransaction();
    await shareConn.query('insert into Streaming(b) values(?)', [r]);
    const rows = await shareConn.query('SELECT b from Streaming');
    assert.equal(size, rows[0].b.length);
    assert.deepEqual(rows, [{ b: buf }]);
  }, 20000);

  test('Streaming multiple parameter', async ({ skip }) => {
    if (maxAllowedSize <= size) return skip();
    const r = fs.createReadStream(halfFileName);
    const r2 = fs.createReadStream(halfFileName);
    await shareConn.query('truncate Streaming');
    await shareConn.beginTransaction();
    await shareConn.query('insert into Streaming(b, c, d, e) values(?, ?, ?, ?)', [r, 't1', r2, 't2']);
    const rows = await shareConn.query('SELECT * from Streaming');
    assert.equal(size / 2, rows[0].b.length);
    assert.equal(size / 2, rows[0].d.length);
    assert.deepEqual(rows, [{ id: 1, b: buf2, c: 't1', d: buf2, e: 't2' }]);
  }, 20000);

  test('Streaming multiple parameter begin no stream', async ({ skip }) => {
    if (maxAllowedSize <= size) return skip();
    const r = fs.createReadStream(halfFileName);
    const r2 = fs.createReadStream(halfFileName);
    await shareConn.query('truncate Streaming');
    await shareConn.beginTransaction();
    await shareConn.query('insert into Streaming(c, b, e, d) values(?, ?, ?, ?)', ['t1', r, 't2', r2]);
    const rows = await shareConn.query('SELECT * from Streaming');
    assert.equal(size / 2, rows[0].b.length);
    assert.equal(size / 2, rows[0].d.length);
    assert.deepEqual(rows, [{ id: 1, b: buf2, c: 't1', d: buf2, e: 't2' }]);
  }, 20000);

  test('Streaming multiple parameter ensure max callstack', async ({ skip }) => {
    if (maxAllowedSize <= size) return skip();
    const r = fs.createReadStream(halfFileName);

    let createTable = 'CREATE TABLE Streaming2 (b longblob';
    let insertSql = 'insert into Streaming2 values(?';
    const params = [r];
    const max = 200;
    for (let i = 0; i < max; i++) {
      createTable += ',t' + i + ' int';
      insertSql += ',?';
      params.push(i);
    }
    createTable += ')';
    insertSql += ')';

    await shareConn.query('DROP TABLE IF EXISTS Streaming2');
    await shareConn.query(createTable);
    await shareConn.beginTransaction();
    await shareConn.query(insertSql, params);
    const rows = await shareConn.query('SELECT * from Streaming2');
    assert.equal(size / 2, rows[0].b.length);
    assert.deepEqual(rows[0].b, buf2);
    for (let i = 0; i < max; i++) {
      assert.equal(rows[0]['t' + i], i);
    }
  }, 20000);

  function createTmpFiles() {
    for (let i = 0; i < buf.length; i++) {
      buf[i] = 97 + (i % 10);
    }
    //create
    fs.writeFileSync(fileName, buf, 'utf8');

    for (let i = 0; i < buf2.length; i++) {
      buf2[i] = 97 + (i % 10);
    }
    fs.writeFileSync(halfFileName, buf2, 'utf8');
  }
});
