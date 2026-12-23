//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import Conf from '../conf.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import { isMaxscale, getHostSuffix, createConnection, isDeno } from '../base.js';

// A server proposes in its initial handshake the plugin most accounts use (MDEV-12320), not always
// mysql_native_password. Not concurrent: the plugin the server proposes depends on the connections it receives.
describe('authentication plugin proposed by the server', () => {
  const PASSWORD = 'heyPassw-!*20oRd';
  let shareConn;

  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
  });

  const proposedPlugin = async () => {
    const res = await shareConn.query({ sql: "SHOW GLOBAL STATUS LIKE 'Connection_init_auth'", rowsAsArray: true });
    return res.length > 0 ? res[0][1] : null;
  };

  // installed from its library, or part of the server
  const hasPlugin = async (library, name) => {
    await shareConn.query(`INSTALL SONAME '${library}'`).catch(() => {});
    const res = await shareConn.query(
      "SELECT 1 FROM information_schema.PLUGINS WHERE PLUGIN_NAME = ? AND PLUGIN_STATUS = 'ACTIVE'",
      [name]
    );
    return res.length > 0;
  };

  test('every account connects, whatever the plugin of the server handshake', async ({ skip }) => {
    if (isMaxscale(shareConn) || !shareConn.info.isMariaDB() || !shareConn.info.hasMinVersion(13, 3, 0)) {
      skip();
      return;
    }
    if ((await proposedPlugin()) === null) {
      // server does not choose the plugin of its handshake
      skip();
      return;
    }

    const accounts = [{ user: 'proposedNative', plugin: 'mysql_native_password' }];
    if (await hasPlugin('auth_parsec', 'parsec')) accounts.push({ user: 'proposedParsec', plugin: 'parsec' });
    if (await hasPlugin('auth_ed25519', 'ed25519')) accounts.push({ user: 'proposedEd25519', plugin: 'ed25519' });

    for (const account of accounts) {
      await shareConn.query('drop user IF EXISTS ' + account.user + getHostSuffix());
      await shareConn.query(
        `CREATE USER ${account.user}${getHostSuffix()} IDENTIFIED VIA ${account.plugin} USING PASSWORD('${PASSWORD}')`
      );
      await shareConn.query(
        'GRANT SELECT on `' + Conf.baseConfig.database + '`.* to ' + account.user + getHostSuffix()
      );
    }

    try {
      for (const proposed of accounts) {
        // server counters restart: the plugin of the next connections becomes the one of this account
        await shareConn.query('FLUSH PRIVILEGES');
        for (let i = 0; i < 8; i++) {
          const conn = await createConnection({ user: proposed.user, password: PASSWORD });
          await conn.end();
        }
        assert.equal(await proposedPlugin(), proposed.plugin);

        // every account connects, whether the proposed plugin is its own or not
        for (const account of accounts) {
          let conn = await createConnection({ user: account.user, password: PASSWORD });
          await conn.query('select 1');
          await conn.changeUser({ user: account.user, password: PASSWORD });
          await conn.query('select 1');
          await conn.end();

          try {
            conn = await createConnection({ user: account.user, password: PASSWORD + 'wrong' });
            await conn.end();
            throw new Error('must have thrown error');
          } catch (e) {
            assert.isTrue(e.message.includes('Access denied'), e.message);
          }

          // skipping for deno, see 'parsec authentication plugin' test.
          if (!isDeno()) {
            // self-signed certificate is validated with the 20 first bytes of the data of the proposed plugin
            conn = await createConnection({ user: account.user, password: PASSWORD, ssl: true });
            await conn.query('select 1');
            await conn.end();
          }
        }

        // as the account of the tests, the server requesting its plugin
        const conn = await createConnection();
        await conn.query('select 1');
        await conn.end();

        assert.equal(await proposedPlugin(), proposed.plugin, 'proposed plugin has not changed meanwhile');
      }

      const parsec = accounts.find((account) => account.plugin === 'parsec');
      if (parsec) {
        // parsec key is kept from one connection to the next: an account whose password is set again has another
        // salt, even for the same password, and must still connect
        const connectParsec = async (password) => {
          const conn = await createConnection({ user: parsec.user, password });
          await conn.query('select 1');
          await conn.end();
        };
        await shareConn.query('FLUSH PRIVILEGES');
        for (let i = 0; i < 3; i++) await connectParsec(PASSWORD);
        await shareConn.query(
          `ALTER USER ${parsec.user}${getHostSuffix()} IDENTIFIED VIA parsec USING PASSWORD('${PASSWORD}')`
        );
        for (let i = 0; i < 2; i++) await connectParsec(PASSWORD);

        await shareConn.query(
          `ALTER USER ${parsec.user}${getHostSuffix()} IDENTIFIED VIA parsec USING PASSWORD('an0ther-Passw!ord')`
        );
        try {
          await connectParsec(PASSWORD);
          throw new Error('must have thrown error');
        } catch (e) {
          assert.isTrue(e.message.includes('Access denied'), e.message);
        }
        for (let i = 0; i < 2; i++) await connectParsec('an0ther-Passw!ord');
      }
    } finally {
      for (const account of accounts) {
        await shareConn.query('drop user IF EXISTS ' + account.user + getHostSuffix()).catch(() => {});
      }
      await shareConn.query('FLUSH PRIVILEGES').catch(() => {});
    }
  }, 120000);
});
