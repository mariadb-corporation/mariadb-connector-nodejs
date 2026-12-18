//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as ServerStatus from '../../lib/const/server-status.js';
import Conf from '../conf.js';
import { isMaxscale, getHostSuffix, createConnection, createCallbackConnection, isDeno } from '../base.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';

import winston from 'winston';

describe.concurrent('change user', () => {
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
    await shareConn.query('DROP USER ChangeUser' + getHostSuffix()).catch((e) => {});
    await shareConn.query('DROP USER ChangeUser2' + getHostSuffix()).catch((e) => {});
    await shareConn.query('CREATE DATABASE IF NOT EXISTS test');
    await shareConn.query('CREATE USER ChangeUser' + getHostSuffix() + " IDENTIFIED BY 'm1P4ssw0@rd'");
    await shareConn.query(
      'GRANT SELECT,EXECUTE ON `' + Conf.baseConfig.database + '`.* TO ChangeUser' + getHostSuffix()
    );
    await shareConn.query('CREATE USER ChangeUser2' + getHostSuffix() + " IDENTIFIED BY 'm1SecondP@rd'");
    await shareConn.query(
      'GRANT SELECT,EXECUTE ON `' +
        Conf.baseConfig.database +
        '`.* TO ChangeUser2' +
        getHostSuffix() +
        ' with grant option'
    );
    await shareConn.query('FLUSH PRIVILEGES');
  });
  afterAll(async () => {
    await shareConn.query('DROP USER ChangeUser' + getHostSuffix()).catch((e) => {});
    await shareConn.query('DROP USER ChangeUser2' + getHostSuffix()).catch((e) => {});
    await shareConn.end();
    shareConn = null;
  });

  // CONJS-361: changeUser installs the non-pipelined addCommand, which only sends while no command
  // is receiving. A prepare response ends on a column definition packet, i.e. on the last packet of
  // its network chunk, and the reader only drops a finished command when reading the packet that
  // follows: the finished prepare was taken for a running command and COM_CHANGE_USER was never
  // sent - with the default pipelining too.
  test('change user after a prepare', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    try {
      // no query in between: an executed statement ends on an EOF packet, which clears the queue
      await conn.prepare('SELECT ? as a');
      await conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
      assert.equal((await conn.query('SELECT 2 as b'))[0].b, 2);
    } finally {
      await conn.end();
    }
  }, 10000);

  test('mysql change user error', async ({ skip }) => {
    if (shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    let logged = false;
    const conn = await createConnection({
      logger: {
        error: (msg) => {
          logged = true;
        }
      }
    });
    try {
      await conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
      throw new Error('must have thrown error');
    } catch (err) {
      assert.isTrue(logged);
      assert.equal(err.errno, 45003);
      assert.equal(err.code, 'ER_MYSQL_CHANGE_USER_BUG');
      assert.isTrue(err.message.includes('method changeUser not available for MySQL server due to Bug #83472'));
      assert.equal(err.sqlState, '0A000');
    } finally {
      await conn.end();
    }

    const conn2 = await createConnection();
    try {
      await conn2.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
      throw new Error('must have thrown error');
    } catch (err) {
      assert.isTrue(logged);
      assert.equal(err.errno, 45003);
      assert.equal(err.code, 'ER_MYSQL_CHANGE_USER_BUG');
      assert.isTrue(err.message.includes('method changeUser not available for MySQL server due to Bug #83472'));
      assert.equal(err.sqlState, '0A000');
    } finally {
      await conn2.end();
    }
  });

  test('basic change user using callback', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = createCallbackConnection();
    await new Promise((resolve, reject) => {
      conn.connect((err) => {
        if (err) {
          reject(err);
          return;
        }

        conn.query('SELECT CURRENT_USER', (err, res) => {
          const currUser = res[0]['CURRENT_USER'];
          conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' }, (err) => {
            if (err) {
              reject(err);
            } else {
              conn.query('SELECT CURRENT_USER', (err, res) => {
                const user = res[0]['CURRENT_USER'];
                assert.equal(user, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
                assert(user !== currUser);
                conn.end();
                resolve();
              });
            }
          });
        });
      });
    });
  });

  test('charset option, or collation of another charset than UTF-8, is ignored', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const warnings = [];
    const conn = await createConnection({ logger: { warning: (msg) => warnings.push(msg) } });
    try {
      for (const opts of [{ charset: 'big5' }, { charset: 'wrong' }, { collation: 'BIG5_CHINESE_CI' }]) {
        await conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd', ...opts });
        const res = await conn.query('SELECT @@character_set_client AS cs, @@collation_connection AS c');
        assert.equal(res[0].cs, 'utf8mb4');
        assert.isTrue(res[0].c.startsWith('utf8mb4_'), res[0].c);
        assert.isTrue(conn.info.collation.isUtf8());
      }
      assert.deepEqual(warnings, [
        "warning: option 'charset' is ignored ('big5'): connector exchanges in utf8mb4 only.",
        "warning: option 'charset' is ignored ('wrong'): connector exchanges in utf8mb4 only.",
        "warning: collation 'BIG5_CHINESE_CI' is ignored, not being a collation of utf8mb4: " +
          'connector exchanges in utf8mb4 only.'
      ]);
    } finally {
      await conn.end();
    }
  });

  test('wrong collation in charset', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const tmpLogFile = path.join(os.tmpdir(), 'wrongCollation.txt');
    try {
      fs.unlinkSync(tmpLogFile);
    } catch (e) {}
    let logger = winston.createLogger({
      transports: [new winston.transports.File({ filename: tmpLogFile })]
    });
    const conn = await createConnection({
      logger: {
        warning: (msg) => logger.info(msg)
      }
    });
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd',
      charset: 'UTF8MB4_UNICODE_CI'
    });
    logger.end();
    //wait 100ms to ensure the stream has been written
    await new Promise((resolve, reject) => {
      setTimeout(() => {
        conn.end();
        const data = fs.readFileSync(tmpLogFile, 'utf8');
        assert.isTrue(
          data.includes(
            "warning: please use option 'collation' in replacement of 'charset' " +
              "when using a collation name ('UTF8MB4_UNICODE_CI')"
          ),
          data
        );
        try {
          fs.unlinkSync(tmpLogFile);
        } catch (e) {}
        resolve();
      }, 100);
    });
  });

  test('wrong collation', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    try {
      await conn.changeUser({
        user: 'ChangeUser',
        password: 'm1P4ssw0@rd',
        collation: 'wrong_collation'
      });
      throw new Error('must have thrown error!');
    } catch (err) {
      assert(err.message.includes("Unknown collation 'wrong_collation'"));
      conn.end();
    }
  });

  test('wrong collation using callback', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = createCallbackConnection();
    await new Promise((resolve, reject) => conn.connect((err) => (err ? reject(err) : resolve())));
    try {
      // error is given to the callback, and not thrown by the call
      const err = await new Promise((resolve) => {
        conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd', collation: 'wrong_collation' }, resolve);
      });
      assert.isTrue(err instanceof RangeError, String(err));
      assert.include(err.message, "Unknown collation 'wrong_collation'");
      // connection is still usable, with the same user
      const rows = await new Promise((resolve, reject) => {
        conn.query('SELECT 1 AS a', (err, rows) => (err ? reject(err) : resolve(rows)));
      });
      assert.deepEqual(rows, [{ a: 1 }]);
    } finally {
      conn.end();
    }
  });

  test('basic change user using callback no function', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = createCallbackConnection();
    await new Promise((resolve, reject) => {
      conn.connect((err) => {
        if (err) reject(err);
        conn.changeUser({
          user: 'ChangeUser',
          password: 'm1P4ssw0@rd'
        });

        conn.query('SELECT CURRENT_USER', (err, res) => {
          conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
          conn.end(() => {
            resolve();
          });
        });
      });
    });
  });

  // a command sent with pipelining does not send the next command when it ends, and a change of user waits for the
  // answer of the previous command before being sent: it was never sent
  test('change user while a command is waiting for its answer', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    try {
      const waiting = conn.query('SELECT SLEEP(0.2) AS s, CURRENT_USER AS u');
      const changed = conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
      const after = conn.query('SELECT CURRENT_USER AS u');
      assert.notEqual((await waiting)[0].u, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
      await changed;
      assert.equal((await after)[0].u, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    } finally {
      await conn.end();
    }
  });

  // the request of the command is still being sent (stream parameter): the change of user is sent once that command
  // has its answer, and the following command once the user is changed
  test('change user while a command is still sending its request', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    try {
      const stream = new Readable({ read() {} });
      stream.push('abc');
      setTimeout(() => {
        stream.push('def');
        stream.push(null);
      }, 100);
      const sending = conn.query('SELECT SLEEP(0.2) AS s, LENGTH(?) AS l', [stream]);
      const changed = conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
      const after = conn.query('SELECT CURRENT_USER AS u');
      assert.equal(Number((await sending)[0].l), 6);
      await changed;
      assert.equal((await after)[0].u, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    } finally {
      await conn.end();
    }
  });

  // the last command of the queue failed without being sent, a previous one still waiting for its answer
  test('change user after a command that failed before being sent', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    try {
      const waiting = conn.query('SELECT SLEEP(0.2) AS s');
      const failing = conn.query({ namedPlaceholders: true, sql: 'SELECT :a' }, { b: 1 }).then(
        () => null,
        (e) => e
      );
      const changed = conn.changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd' });
      const after = conn.query('SELECT CURRENT_USER AS u');
      await waiting;
      assert.equal((await failing).errno, 45018);
      await changed;
      assert.equal((await after)[0].u, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    } finally {
      await conn.end();
    }
  });

  test('pipelining is kept when the options of a change of user are wrong', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const exchanges = [];
    const conn = await createConnection({
      debug: true,
      logger: { network: (msg) => exchanges.push(msg.substring(0, 3)), query: () => {}, error: () => {} }
    });
    try {
      const err = await conn
        .changeUser({ user: 'ChangeUser', password: 'm1P4ssw0@rd', collation: 'wrong_collation' })
        .then(
          () => null,
          (e) => e
        );
      assert.isTrue(err instanceof RangeError, String(err));
      exchanges.length = 0;
      await Promise.all([conn.query('SELECT SLEEP(0.1)'), conn.query('SELECT 1')]);
      // both requests are sent before the first answer
      assert.deepEqual(exchanges.slice(0, 3), ['==>', '==>', '<==']);
    } finally {
      await conn.end();
    }
  });

  test('callback change user without option', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    await new Promise((resolve, reject) => {
      const conn = createCallbackConnection();
      conn.connect((err) => {
        if (err) {
          reject(err);
        } else {
          conn.changeUser((err) => {
            if (err) {
              reject(err);
            } else {
              conn.end();
              resolve();
            }
          });
        }
      });
    });
  });

  test('basic change user using promise', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd',
      connectAttributes: { par1: 'bouh', par2: 'bla' }
    });
    let res = await conn.query('SELECT CURRENT_USER');
    let user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    await conn.changeUser({
      user: 'ChangeUser2',
      password: 'm1SecondP@rd',
      connectAttributes: true
    });
    res = await conn.query('SELECT CURRENT_USER');
    user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser2' + getHostSuffix().replaceAll("'", ''));
    await conn.end();
  });

  test('basic change user using promise with ssl', async ({ skip }) => {
    if (!shareConn.info.isMariaDB() || !shareConn.info.hasMinVersion(11, 4, 0) || isDeno()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection({ user: 'ChangeUser', password: 'm1P4ssw0@rd', ssl: true });
    await conn.changeUser({
      user: 'ChangeUser2',
      password: 'm1SecondP@rd',
      connectAttributes: { par1: 'bouh', par2: 'bla' }
    });
    let res = await conn.query('SELECT CURRENT_USER');
    let user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser2' + getHostSuffix().replaceAll("'", ''));
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd',
      connectAttributes: true
    });
    res = await conn.query('SELECT CURRENT_USER');
    user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    await conn.end();
  });

  test('change user using connection attributes', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection({ connectAttributes: { param1: 'test' } });
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd',
      connectAttributes: { par1: 'bouh', par2: 'bla' }
    });
    let res = await conn.query('SELECT CURRENT_USER');
    let user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    await conn.changeUser({
      user: 'ChangeUser2',
      password: 'm1SecondP@rd',
      connectAttributes: true
    });

    res = await conn.query('SELECT CURRENT_USER');
    user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser2' + getHostSuffix().replaceAll("'", ''));
    await conn.end();
  });

  test('change user with collation', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd',
      collation: 'UTF8MB4_PERSIAN_CI'
    });
    const res = await conn.query('SELECT CURRENT_USER');
    const user = res[0]['CURRENT_USER'];
    assert.equal(user, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
    assert.equal(conn.__tests.getCollation().name, 'UTF8MB4_PERSIAN_CI');
    await conn.end();
  });

  test('MySQL change user disabled', async ({ skip }) => {
    if (shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    try {
      await shareConn.changeUser({ user: 'ChangeUser' });
      throw new Error('must have thrown an error');
    } catch (err) {
      assert(err.message.includes('method changeUser not available'));
    }
  });

  test('autocommit state after changing user', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip();
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    assert.equal(conn.info.status & ServerStatus.STATUS_AUTOCOMMIT, 2);
    await conn.query('SET autocommit=1');
    assert.equal(conn.info.status & ServerStatus.STATUS_AUTOCOMMIT, 2);
    await conn.query('SET autocommit=0');
    assert.equal(conn.info.status & ServerStatus.STATUS_AUTOCOMMIT, 0);
    assert.equal(conn.info.database, Conf.baseConfig.database);
    await conn.query('USE test');
    assert.equal(conn.info.status & ServerStatus.STATUS_AUTOCOMMIT, 0);
    if (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(10, 2, 2) && !isMaxscale(shareConn)) {
      assert.equal(conn.info.database, 'test');
    }
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd'
    });
    assert.equal(conn.info.status & ServerStatus.STATUS_AUTOCOMMIT, 2);
    assert.equal(conn.info.database, Conf.baseConfig.database);
    await conn.end();
  });

  test('collation index > 255', async ({ skip }) => {
    if (!shareConn.info.isMariaDB()) return skip(); // requires mariadb 10.2+
    if (isMaxscale(shareConn)) return skip();
    const conn = await createConnection();
    const res = await conn.query('SELECT @@COLLATION_CONNECTION as c');
    assert.notEqual(res[0].c, 'utf8mb4_unicode_520_nopad_ci');
    await conn.changeUser({
      user: 'ChangeUser',
      password: 'm1P4ssw0@rd',
      collation: 'UTF8MB4_UNICODE_520_NOPAD_CI'
    });
    const res2 = await conn.query('SELECT @@COLLATION_CONNECTION as c');
    assert.equal(res2[0].c, 'utf8mb4_unicode_520_nopad_ci');
    await conn.end();
  });
});
