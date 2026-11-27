//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import fs from 'node:fs';
import tls from 'node:tls';
import net from 'node:net';
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';

import Conf from '../conf.js';
import {
  isMaxscale,
  isMaxscaleMinVersion,
  getHostSuffix,
  getEnv,
  createConnection,
  utf8Collation,
  isWindows,
  isDeno
} from '../base.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';

describe.concurrent('ssl', function () {
  let ca = Conf.baseConfig.ssl && Conf.baseConfig.ssl.ca ? Conf.baseConfig.ssl.ca : null;
  let clientKey = null;
  let clientCert = null;
  let clientKeystore = null;
  let sslEnable = false;
  let sslPort = Conf.baseConfig.port;
  let shareConn;
  beforeAll(async () => {
    shareConn = await createConnection(Conf.baseConfig);
    if (getEnv('TEST_MAXSCALE_TLS_PORT')) sslPort = parseInt(getEnv('TEST_MAXSCALE_TLS_PORT'));
    if (
      !isDeno() &&
      tls.DEFAULT_MIN_VERSION === 'TLSv1.2' &&
      ((isWindows() && shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(10, 4, 0)) ||
        (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(8, 0, 0)))
    ) {
      //TLSv1.2 is supported on windows only since MariaDB 10.4
      //TLSv1.2 is supported in MySQL only since 8.0 (unix/windows)
      //so if testing with Node.js 12, force possible TLS1.1
      if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 0)) {
        //MySQL 5.5 and MySQL 5.6 needs TLSv1
        tls.DEFAULT_MIN_VERSION = 'TLSv1';
      } else {
        tls.DEFAULT_MIN_VERSION = 'TLSv1.1';
      }
    }

    let serverCaFile = Conf.baseConfig.ssl && Conf.baseConfig.ssl.ca ? null : getEnv('TEST_DB_SERVER_CERT');
    let clientKeyFileName = getEnv('TEST_DB_CLIENT_KEY');
    let clientCertFileName = getEnv('TEST_DB_CLIENT_CERT');

    if (!serverCaFile && (Conf.baseConfig.host === 'localhost' || Conf.baseConfig.host === 'mariadb.example.com')) {
      try {
        if (fs.existsSync('../../ssl')) {
          serverCaFile = '../../ssl/ca_server.crt';
          clientKeyFileName = '../../ssl/client.key';
          clientCertFileName = '../../ssl/client.crt';
        }
      } catch (err) {
        console.error(err);
      }
    }

    if (serverCaFile) ca = [fs.readFileSync(serverCaFile, 'utf8')];
    if (clientKeyFileName) clientKey = [fs.readFileSync(clientKeyFileName, 'utf8')];
    if (clientCertFileName) clientCert = [fs.readFileSync(clientCertFileName, 'utf8')];

    await shareConn.query("DROP USER IF EXISTS 'sslTestUser'" + getHostSuffix());
    await shareConn.query("DROP USER IF EXISTS 'X509testUser'" + getHostSuffix());
    await shareConn.query("DROP USER IF EXISTS 'nosslTestUser'" + getHostSuffix());

    await shareConn.query("CREATE USER 'sslTestUser'" + getHostSuffix() + " IDENTIFIED BY 'ytoKS@led5' REQUIRE SSL");
    await shareConn.query("CREATE USER 'nosslTestUser'" + getHostSuffix() + " IDENTIFIED BY 'ytoKS@led5'");
    await shareConn.query("GRANT SELECT ON *.* TO 'sslTestUser'" + getHostSuffix());
    await shareConn.query("GRANT SELECT ON *.* TO 'nosslTestUser'" + getHostSuffix());
    await shareConn.query(
      "CREATE USER 'X509testUser'" + getHostSuffix() + " IDENTIFIED BY 'éà@d684SQpl¨^' REQUIRE X509"
    );
    await shareConn.query("GRANT SELECT ON *.* TO 'X509testUser'" + getHostSuffix());

    await shareConn.query('FLUSH PRIVILEGES');
    const rows = await shareConn.query("SHOW VARIABLES LIKE 'have_ssl'");
    if (rows.length === 0 || rows[0].Value === 'YES') {
      sslEnable = true;
    }
  });
  afterAll(async () => {
    await shareConn.end();
    shareConn = null;
  });

  test('error when server ssl is disable', async ({ skip }) => {
    if (sslEnable) {
      return skip();
    }
    try {
      await base.createConnection({
        ssl: { rejectUnauthorized: false },
        port: sslPort
      });
      throw new Error('Must have thrown an exception !');
    } catch (err) {
      assert.equal(err.errno, 45023);
      assert.equal(err.code, 'ER_SERVER_SSL_DISABLED');
    }
  });

  test('signed certificate error', async ({ skip }) => {
    if (!sslEnable) return skip();
    let conn = null;

    // skip for ephemeral, since will succeed
    if (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(11, 4, 0) && !shareConn.info.hasMinVersion(23, 0, 0))
      return skip();
    if (isMaxscale(shareConn) && isMaxscaleMinVersion(shareConn, 25, 8, 0)) return skip();
    try {
      conn = await createConnection({
        user: 'sslTestUser',
        password: 'ytoKS@led5',
        ssl: true,
        port: sslPort
      });
      await validConnection(conn);
      throw new Error('Must have thrown an exception !');
    } catch (err) {
      assert(
        err.message.includes('Self signed certificate') ||
          err.message.includes('self-signed certificate') ||
          err.message.includes('unable to get local issuer certificate') ||
          err.message.includes('unable to verify the first certificate'),
        err.message
      );
    } finally {
      if (conn != null) conn.end();
    }
  });

  test('signed certificate error with ephemeral', async ({ skip }) => {
    if (!sslEnable) return skip();
    if (isMaxscale(shareConn)) return skip();
    let isMaxscaleEphemeral = false;
    if (isMaxscale(shareConn) && isMaxscaleMinVersion(shareConn, 25, 8, 0)) {
      // MaxScale implements this in the 25.08 release
      isMaxscaleEphemeral = true;
    } else if (
      !shareConn.info.isMariaDB() ||
      !shareConn.info.hasMinVersion(11, 4, 0) ||
      shareConn.info.hasMinVersion(23, 0, 0) ||
      (isMaxscale(shareConn) && !isMaxscaleMinVersion(shareConn, 25, 8, 0))
    )
      return skip();
    let conn = null;
    try {
      conn = await createConnection({
        user: 'sslTestUser',
        password: 'ytoKS@led5',
        ssl: true,
        port: sslPort,
        debug: true,
        debugLen: 1024
      });
      await validConnection(conn);
      // if not ephemeral certificate must throw an error
      if (!isMaxscaleEphemeral && !shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(11, 4, 0)) {
        throw new Error('Must have thrown an exception !');
      }
    } finally {
      if (conn != null) conn.end();
    }
  }, 5000);

  test('signed certificate forcing', async ({ skip }) => {
    if (!sslEnable) return skip();
    const conn = await createConnection({ ssl: { rejectUnauthorized: false }, port: sslPort });
    await validConnection(conn);
    await conn.end();
  });

  test('self signed certificate server before ephemeral', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();

    // test will work either because a server certificate chain is trusted (not done in tests)
    // or using mariadb ephemeral certificate validation
    if (
      !shareConn.info.isMariaDB() ||
      (shareConn.info.hasMinVersion(11, 4, 0) && !shareConn.info.hasMinVersion(23, 0, 0))
    )
      return skip();
    try {
      await createConnection({ ssl: true, port: sslPort });
      throw new Error('must have thrown error');
    } catch (err) {
      // servers taking part in the self-signed certificate validation are rejected by the
      // connector (ER_SELF_SIGNED); the others are rejected earlier, at TLS level
      if (err.code === 'ER_SELF_SIGNED') {
        assert.equal(err.errno, 45056);
      } else {
        assert.equal(err.code, 'SELF_SIGNED_CERT_IN_CHAIN');
      }
    }
  });

  test('self signed certificate forcing no password', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();

    // test will work either because a server certificate chain is trusted (not done in tests)
    // or using mariadb ephemeral certificate validation
    if (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(11, 4, 0) && !shareConn.info.hasMinVersion(23, 0, 0))
      return skip();
    if (Conf.baseConfig.password) return skip();
    try {
      await createConnection({ ssl: true, port: sslPort });
      throw new Error('must have thrown error');
    } catch (err) {
      // servers taking part in the self-signed certificate validation are rejected by the
      // connector (ER_SELF_SIGNED); the others are rejected earlier, at TLS level
      if (err.code === 'ER_SELF_SIGNED') {
        assert.equal(err.errno, 45056);
      } else {
        assert.equal(err.code, 'SELF_SIGNED_CERT_IN_CHAIN');
      }
    }
  });

  test('self signed certificate forcing with password ssl:true', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();

    // test will work either because a server certificate chain is trusted (not don in tests)
    // or using mariadb ephemeral certificate validation
    if (!shareConn.info.isMariaDB() || !shareConn.info.hasMinVersion(11, 4, 0)) return skip();
    if (!Conf.baseConfig.password) return skip();
    const conn = await createConnection({
      user: 'sslTestUser',
      password: 'ytoKS@led5',
      ssl: true,
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();
  });

  test('self signed certificate forcing with password ssl: {rejectUnauthorized: true}', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();

    // test will work either because a server certificate chain is trusted (not done in tests)
    // or using mariadb ephemeral certificate validation
    if (!shareConn.info.isMariaDB() || !shareConn.info.hasMinVersion(11, 4, 0)) return skip();
    if (!Conf.baseConfig.password) return skip();

    const conn = await createConnection({
      user: 'sslTestUser',
      password: 'ytoKS@led5',
      ssl: { rejectUnauthorized: true },
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();
  });

  // Fingerprint validation of a self-signed (ephemeral) certificate asks the plugin for the
  // server-side password hash, so it exercises a code path the plain ed25519 handshake never
  // reaches. CONJS-356: Ed25519PasswordAuth#hash() threw `ReferenceError: seed is not defined`.
  test('self signed certificate forcing with ed25519 password', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    if (!shareConn.info.isMariaDB() || !shareConn.info.hasMinVersion(11, 4, 0)) return skip();

    const res = await shareConn.query('SELECT @@strict_password_validation as a');
    if (res[0].a === 1 && !shareConn.info.hasMinVersion(10, 4, 0)) return skip();

    try {
      await shareConn.query("INSTALL SONAME 'auth_ed25519'").catch(() => {});
      await shareConn.query('DROP USER IF EXISTS sslEd25519User' + getHostSuffix());
      await shareConn.query(
        'CREATE USER sslEd25519User' + getHostSuffix() + " IDENTIFIED VIA ed25519 USING PASSWORD('MySup8%rPassw@ord')"
      );
      await shareConn.query('GRANT SELECT ON *.* TO sslEd25519User' + getHostSuffix());
    } catch (e) {
      // ed25519 plugin not available on this server
      return skip();
    }

    try {
      for (const ssl of [{ rejectUnauthorized: true }, true]) {
        const conn = await createConnection({
          user: 'sslEd25519User',
          password: 'MySup8%rPassw@ord',
          ssl: ssl,
          port: sslPort
        });
        await validConnection(conn);
        await conn.end();
      }
    } finally {
      await shareConn.query('DROP USER IF EXISTS sslEd25519User' + getHostSuffix()).catch(() => {});
    }
  });

  test('ensure connection use SSL ', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    if (!utf8Collation()) return skip();
    const conn = await createConnection({
      user: 'sslTestUser',
      password: 'ytoKS@led5',
      ssl: { rejectUnauthorized: false, checkServerIdentity: () => {} },
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();
  });

  test('ensure connection use NOT SSL ', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    if (!utf8Collation()) return skip();
    const conn = await createConnection({
      user: 'nosslTestUser',
      password: 'ytoKS@led5',
      allowPublicKeyRetrieval: true
    });
    await validConnection(conn);
    await conn.end();
  });

  test('SSLv3 disable', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (isDeno()) return skip();

    if (!sslEnable) return skip();
    try {
      await createConnection({
        ssl: {
          rejectUnauthorized: false,
          secureProtocol: 'SSLv3_client_method'
        },
        port: sslPort
      });
      throw new Error('Must have thrown an exception !');
    } catch (err) {
      assert(err.message.includes('SSLv3 methods disabled'));
    }
  });

  test('SSLv2 disable', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (!sslEnable || isDeno()) return skip();
    try {
      const conn = await createConnection({
        ssl: { rejectUnauthorized: false, secureProtocol: 'SSLv2_method' },
        port: sslPort
      });
      const res = await conn.query("SHOW STATUS LIKE 'Ssl_version'");
      assert.equal(res[0].Value, 'SSLv2');
      await conn.end();
    } catch (err) {
      assert(err.message.includes('SSLv2 methods disabled'));
    }
  });

  test('TLSv1 working', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (isDeno()) return skip();

    if (
      !sslEnable ||
      (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(10, 3, 0)) ||
      (!shareConn.info.isMariaDB() &&
        (shareConn.info.hasMinVersion(8, 0, 0) || shareConn.info.hasMinVersion(5, 7, 43))) ||
      shareConn.info.serverVersion.raw.includes('focal')
    ) {
      return skip();
    }
    const conn = await createConnection({
      ssl: { rejectUnauthorized: false, secureProtocol: 'TLSv1_method' },
      port: sslPort
    });
    await checkProtocol(conn, 'TLSv1');
    await conn.end();
  });

  test('TLSv1.1 working', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (isDeno()) return skip();

    if (
      !sslEnable ||
      (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(10, 3, 0)) ||
      (!shareConn.info.isMariaDB() &&
        (shareConn.info.hasMinVersion(8, 0, 0) || shareConn.info.hasMinVersion(5, 7, 43))) ||
      shareConn.info.serverVersion.raw.includes('focal')
    ) {
      return skip();
    }
    const conn = await createConnection({
      ssl: { rejectUnauthorized: false, secureProtocol: 'TLSv1_1_method' },
      port: sslPort
    });
    await checkProtocol(conn, 'TLSv1.1');
    await conn.end();
  });

  test('TLSv1.1 with permit cipher', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (isDeno()) return skip();

    if (
      !sslEnable ||
      (shareConn.info.isMariaDB() && shareConn.info.hasMinVersion(10, 4, 0)) ||
      (!shareConn.info.isMariaDB() &&
        (shareConn.info.hasMinVersion(8, 0, 0) || shareConn.info.hasMinVersion(5, 7, 43))) ||
      shareConn.info.serverVersion.raw.includes('focal')
    ) {
      return skip();
    }
    const conn = await createConnection({
      ssl: {
        rejectUnauthorized: false,
        secureProtocol: 'TLSv1_1_method',
        ciphers:
          'DHE-RSA-AES256-SHA:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256'
      },
      port: sslPort
    });
    await checkProtocol(conn, 'TLSv1.1');
    await conn.end();
  });

  test('TLSv1.1 no common cipher', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (isDeno()) return skip();
    if (!sslEnable) return skip();
    if (
      !shareConn.info.isMariaDB() &&
      (!shareConn.info.hasMinVersion(5, 7, 10) || shareConn.info.hasMinVersion(8, 0, 0))
    ) {
      return skip();
    }
    try {
      await createConnection({
        ssl: {
          rejectUnauthorized: false,
          secureProtocol: 'TLSv1_1_method',
          ciphers: 'ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256'
        },
        port: sslPort
      });
      throw new Error('Must have thrown an exception !');
    } catch (err) {
      if (err.code !== 'ERR_SSL_NO_PROTOCOLS_AVAILABLE') {
        assert(err.message.includes('no ciphers available'), err);
      }
    }
  });

  test('TLSv1.1 wrong cipher', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (!sslEnable || isDeno()) return skip();

    if (!sslEnable) return skip();
    if (
      !shareConn.info.isMariaDB() &&
      (!shareConn.info.hasMinVersion(5, 7, 10) || shareConn.info.hasMinVersion(8, 0, 0))
    ) {
      return skip();
    }

    try {
      await createConnection({
        ssl: {
          rejectUnauthorized: false,
          secureProtocol: 'TLSv1_1_method',
          ciphers: 'ECDHE-ECDSA-AES256-STRANGE'
        },
        port: sslPort
      });
      throw new Error('Must have thrown an exception !');
    } catch (err) {
      assert(err.message.includes('no ciphers available') || err.message.includes('no cipher match'));
    }
  });

  test('TLSv1.2 working', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (!sslEnable || isDeno()) return skip();

    if (!sslEnable) return skip();
    //MariaDB server doesn't permit TLSv1.2 on windows
    //MySQL community version doesn't support TLSv1.2
    if (isWindows() || !shareConn.info.isMariaDB()) return skip();

    const conn = await createConnection({
      ssl: { rejectUnauthorized: false, secureProtocol: 'TLSv1_2_method' },
      port: sslPort
    });
    await checkProtocol(conn, 'TLSv1.2');
    await conn.end();
  });

  test('TLSv1.2 with cipher working', async ({ skip }) => {
    // deno doesn't support SSL secureProtocol
    if (isDeno()) return skip();

    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    //MariaDB server doesn't permit TLSv1.2 on windows
    //MySQL community version doesn't support TLSv1.2
    if (!shareConn.info.isMariaDB() || (isWindows() && !shareConn.info.hasMinVersion(10, 4, 2))) {
      return skip();
    }

    const conn = await createConnection({
      ssl: {
        rejectUnauthorized: false,
        secureProtocol: 'TLSv1_2_method',
        secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
        ciphers:
          'DHE-RSA-AES256-SHA:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256'
      },
      port: sslPort
    });
    await checkProtocol(conn, 'TLSv1.2');
    await validConnection(conn);
    await conn.end();
  });

  test('CA provided ignoring name verification', async ({ skip }) => {
    if (!sslEnable) return skip();
    if (!ca) return skip();
    if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 10)) return skip();
    if (Conf.baseConfig.host !== 'localhost') return skip();

    let conn = await createConnection({
      ssl: {
        ca: ca,
        checkServerIdentity: (servername, cert) => {}
      },
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();

    let success = false;
    try {
      conn = await createConnection({
        ssl: {
          ca: ca,
          checkServerIdentity: (servername, cert) => {
            throw new Error('test identity');
          }
        },
        port: sslPort
      });
      await validConnection(conn);
      await conn.end();
      success = true;
    } catch (e) {
      // eat
    }
    if (!isDeno() && success && (!shareConn.info.isMariaDB() || !shareConn.info.hasMinVersion(11, 4, 0))) {
      throw new Error('Must have thrown an exception, since server identity must not have been verified !');
    }
  });

  // The certificate identity is validated against the configured host, also when it is an IP address:
  // node.js does not record the IP a socket was connected with, and validated 'localhost' instead,
  // rejecting a certificate issued for that IP.
  test('server identity is validated against the configured host when it is an IP address', async ({ skip }) => {
    if (!sslEnable) return skip();
    if (!ca) return skip();
    if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 10)) return skip();

    // IP address the configured host is reached with
    const ip = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: Conf.baseConfig.host, port: sslPort }, () => {
        const address = socket.remoteAddress;
        socket.destroy();
        resolve(address);
      });
      socket.on('error', reject);
    });

    const validatedNames = [];
    const conn = await createConnection({
      host: ip,
      ssl: {
        ca: ca,
        checkServerIdentity: (servername) => {
          validatedNames.push(servername);
        }
      },
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();

    assert.isAbove(validatedNames.length, 0);
    assert.deepEqual([...new Set(validatedNames)], [ip]);
  });

  // destroy() opens a side connection to issue a KILL. That connection authenticates with the real
  // credentials, so it keeps the caller's TLS options (CONJS-389, CONJS-392): the certificate
  // identity is validated against the configured host name, whether the connection targets the
  // configured host (default) or the IP of the main socket (useIpForKillQuery).
  for (const useIpForKillQuery of [false, true]) {
    test(`destroy() kills a running query with certificate validation, useIpForKillQuery=${useIpForKillQuery}`, async ({
      skip
    }) => {
      if (!sslEnable) return skip();
      if (!ca) return skip();
      if (isDeno() || isMaxscale(shareConn)) return skip();
      if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 10)) return skip();
      if (net.isIP(Conf.baseConfig.host)) return skip();

      const validatedNames = [];
      const conn = await createConnection({
        useIpForKillQuery,
        ssl: {
          ca: ca,
          checkServerIdentity: (servername) => {
            validatedNames.push(servername);
            return servername === Conf.baseConfig.host ? undefined : new Error(`unexpected host ${servername}`);
          }
        },
        port: sslPort
      });
      const mainConnectionValidations = validatedNames.length;
      const threadId = conn.threadId;
      const running = conn.query('SELECT SLEEP(5)');
      await new Promise((resolve) => setTimeout(resolve, 200));
      conn.destroy();
      try {
        await running;
        throw new Error('must have thrown error !');
      } catch (err) {
        assert.equal(err.code, 'ER_CMD_NOT_EXECUTED_DESTROYED');
      }

      let stillRunning = true;
      for (let i = 0; i < 20 && stillRunning; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const rows = await shareConn.query('SELECT COUNT(*) as c FROM information_schema.PROCESSLIST WHERE ID = ?', [
          threadId
        ]);
        stillRunning = rows[0].c > 0;
      }
      assert.isFalse(stillRunning, 'query must have been killed by destroy()');

      // the KILL connection validated the certificate too, and only against the configured host
      assert.isAbove(validatedNames.length, mainConnectionValidations);
      assert.deepEqual([...new Set(validatedNames)], [Conf.baseConfig.host]);
    });

    test(`destroy() KILL connection rejects an untrusted certificate, useIpForKillQuery=${useIpForKillQuery}`, async ({
      skip
    }) => {
      if (!sslEnable) return skip();
      if (!ca) return skip();
      if (isDeno() || isMaxscale(shareConn)) return skip();
      if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 10)) return skip();
      if (net.isIP(Conf.baseConfig.host)) return skip();

      // the main connection goes through to the server; the KILL connection reaches an impostor
      const proxy = await impersonatingProxy(Conf.baseConfig.host, sslPort);
      let threadId;
      try {
        const conn = await createConnection({
          useIpForKillQuery,
          ssl: {
            ca: ca,
            checkServerIdentity: (servername) =>
              servername === Conf.baseConfig.host ? undefined : new Error(`unexpected host ${servername}`)
          },
          port: proxy.port
        });
        threadId = conn.threadId;
        const running = conn.query('SELECT SLEEP(5)');
        await new Promise((resolve) => setTimeout(resolve, 200));
        conn.destroy();
        try {
          await running;
          throw new Error('must have thrown error !');
        } catch (err) {
          assert.equal(err.code, 'ER_CMD_NOT_EXECUTED_DESTROYED');
        }

        assert.equal(proxy.state.connections, 2, 'KILL connection must have reached the impostor');
        assert.equal(
          proxy.state.bytesAfterTls,
          0,
          'nothing, and above all no authentication, must be sent to an untrusted server'
        );

        // control: the impostor does capture the authentication of a connection skipping validation
        await createConnection({ ssl: { rejectUnauthorized: false }, port: proxy.port })
          .then((unchecked) => unchecked.end())
          .catch(() => {});
        assert.isAbove(proxy.state.bytesAfterTls, 0);
      } finally {
        proxy.close();
        if (threadId) await shareConn.query('KILL ' + threadId).catch(() => {});
      }
    });
  }

  test('CA name verification error', async ({ skip }) => {
    if (!sslEnable) return skip();
    if (!ca) return skip();
    if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 10)) return skip();
    if (Conf.baseConfig.host !== 'localhost') return skip();

    try {
      await createConnection({ ssl: { ca: ca } });
      throw new Error('Must have thrown an exception !');
    } catch (err) {
      if (isDeno()) {
        assert(err.message.includes('write UNKNOWN'), 'error was : ' + err.message);
      } else {
        assert(
          err.message.includes("Hostname/IP doesn't match certificate's altnames") ||
            err.message.includes("Hostname/IP does not match certificate's altnames"),
          'error was : ' + err.message
        );
      }
    }
  });

  test('CA provided with matching cn', async ({ skip }) => {
    if (Conf.baseConfig.host !== 'localhost' && Conf.baseConfig.host !== 'mariadb.example.com') return skip();
    if (!sslEnable) return skip();
    if (!ca) return skip();
    if (!shareConn.info.isMariaDB() && !shareConn.info.hasMinVersion(5, 7, 10)) return skip();

    const conn = await createConnection({ host: 'mariadb.example.com', ssl: { ca: ca }, port: sslPort });

    let expectedProtocol = ['TLSv1.2', 'TLSv1.3'];
    if (shareConn.info.isMariaDB()) {
      if (isWindows() && !shareConn.info.hasMinVersion(10, 4, 0)) {
        expectedProtocol = 'TLSv1.1';
      }
    } else if (!shareConn.info.hasMinVersion(5, 7, 28)) {
      expectedProtocol = 'TLSv1.1';
    }
    await checkProtocol(conn, expectedProtocol);
    await validConnection(conn);
    await conn.end();
  });

  test('Mutual authentication without providing client certificate', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    if (!ca) return skip();
    let conn = null;
    try {
      conn = await createConnection({
        user: 'X509testUser',
        password: 'éà@d684SQpl¨^',
        host: '192.168.3.19',
        ssl: { ca: ca },
        port: sslPort
      });
    } catch (err) {
      // skip
    }
    if (conn) {
      await validConnection(conn);
      await conn.end();
      throw new Error('Must have thrown an exception !');
    }
  });

  test('Mutual authentication providing client certificate', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    if (!ca || !clientKey || !clientCert) return skip();
    if (!utf8Collation()) return skip();
    const conn = await createConnection({
      user: 'X509testUser',
      password: 'éà@d684SQpl¨^',
      host: 'mariadb.example.com',
      ssl: {
        ca: ca,
        cert: clientCert,
        key: clientKey
      },
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();
  });

  test('Mutual authentication providing client keystore', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!sslEnable) return skip();
    if (!ca || !clientKeystore) return skip();
    if (!utf8Collation()) return skip();

    if (process) {
      const ver = process.version.substring(1).split('.');
      //on node.js 17+ client keystore won't be supported until installing openssl 3.0
      if (parseInt(ver[0]) >= 17) return skip();
    }

    const conn = await createConnection({
      user: 'X509testUser',
      password: 'éà@d684SQpl¨^',
      host: 'mariadb.example.com',
      ssl: {
        ca: ca,
        pfx: clientKeystore,
        passphrase: 'kspass'
      },
      port: sslPort
    });
    await validConnection(conn);
    await conn.end();
  });

  test('ssl change user', async ({ skip }) => {
    if (isMaxscale(shareConn)) return skip();
    if (!shareConn.info.isMariaDB()) return skip();
    if (!sslEnable) return skip();
    let currUser;
    const conn = await createConnection({
      ssl: { rejectUnauthorized: false },
      port: sslPort
    });
    conn.query('DROP USER ChangeUser' + getHostSuffix()).catch((err) => {});
    conn.query('FLUSH PRIVILEGES');
    conn.query('CREATE USER ChangeUser' + getHostSuffix() + " IDENTIFIED BY 'mySupPassw@rd2'");
    conn.query('GRANT SELECT ON *.* TO ChangeUser' + getHostSuffix() + ' with grant option');
    await conn.query('FLUSH PRIVILEGES');
    let res = await conn.query('SELECT CURRENT_USER');
    currUser = res[0]['CURRENT_USER'];
    try {
      await conn.changeUser({
        user: 'ChangeUser',
        password: 'mySupPassw@rd2',
        connectAttributes: { par1: 'bouh', par2: 'bla' }
      });
      res = await conn.query('SELECT CURRENT_USER');
      const user = res[0]['CURRENT_USER'];
      assert.equal(user, 'ChangeUser' + getHostSuffix().replaceAll("'", ''));
      assert(user !== currUser);
      conn.query('DROP USER ChangeUser' + getHostSuffix());
    } catch (e) {
      if (isDeno() && !e.message.includes('UnsupportedCertVersion')) return;
      throw e;
    } finally {
      await conn.end();
    }
  });

  test('ssl dialog authentication plugin', async ({ skip }) => {
    if (!getEnv('TEST_PAM_USER')) return skip();
    if (isMaxscale(shareConn)) return skip();
    if (!shareConn.info.isMariaDB()) return skip();
    if (!sslEnable) return skip();

    try {
      await shareConn.query("INSTALL PLUGIN pam SONAME 'auth_pam'");
    } catch (error) {}
    try {
      await shareConn.query("DROP USER IF EXISTS '" + getEnv('TEST_PAM_USER') + "'" + getHostSuffix());
    } catch (error) {}

    await shareConn.query(
      "CREATE USER '" + getEnv('TEST_PAM_USER') + "'" + getHostSuffix() + " IDENTIFIED VIA pam USING 'mariadb'"
    );
    await shareConn.query(
      "GRANT SELECT ON *.* TO '" + getEnv('TEST_PAM_USER') + "'" + getHostSuffix() + ' IDENTIFIED VIA pam'
    );
    await shareConn.query('FLUSH PRIVILEGES');

    const conn = await createConnection({
      user: getEnv('TEST_PAM_USER'),
      password: getEnv('TEST_PAM_PWD'),
      ssl: { rejectUnauthorized: false },
      port: sslPort
    });
    await conn.end();
  }, 10000);
});

async function checkProtocol(conn, protocol) {
  let currentProtocol = isDeno() ? conn.__tests.getSocket().protocol : conn.__tests.getSocket().getProtocol();
  if (!currentProtocol) {
    const res = await conn.query("SHOW STATUS LIKE 'Ssl_version'");
    currentProtocol = res[0].Value;
  }
  if (Array.isArray(protocol)) {
    for (let i = 0; i < protocol.length; i++) {
      if (currentProtocol === protocol[i]) return;
    }
    //throw error
    assert.equal(currentProtocol, protocol);
    return;
  }
  assert.equal(currentProtocol, protocol);
}

async function validConnection(conn) {
  let rows = await conn.query("SELECT 'a' t");
  assert.deepEqual(rows, [{ t: 'a' }]);
}

/**
 * TCP proxy that relays its first connection to the server untouched, and impersonates the server
 * on the following ones: the server greeting is relayed, then, once the client asks for TLS, the
 * proxy answers itself with a certificate the client does not trust, and records how much the
 * client sends over that TLS session.
 *
 * @param host server host
 * @param port server port
 * @returns {Promise<{port: number, state: object, close: function}>} proxy
 */
function impersonatingProxy(host, port) {
  // SSLRequest packet: 4 bytes header + 32 bytes payload, the last packet sent in clear
  const SSL_REQUEST_LENGTH = 36;
  const untrustedContext = tls.createSecureContext({
    key: fs.readFileSync(new URL('../certificats/server.key', import.meta.url)),
    cert: fs.readFileSync(new URL('../certificats/server.crt', import.meta.url))
  });
  const state = { connections: 0, bytesAfterTls: 0 };
  const sockets = [];

  const server = net.createServer((client) => {
    const impersonate = ++state.connections > 1;
    const upstream = net.createConnection({ host, port });
    sockets.push(client, upstream);
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.on('close', () => upstream.destroy());
    upstream.pipe(client);
    if (!impersonate) {
      upstream.on('close', () => client.destroy());
      client.pipe(upstream);
      return;
    }

    let received = Buffer.alloc(0);
    let tlsInput = null;
    client.on('data', (chunk) => {
      if (tlsInput) return tlsInput.push(chunk);
      received = Buffer.concat([received, chunk]);
      if (received.length < SSL_REQUEST_LENGTH) return;

      // client asked for TLS: the real server is left aside, the proxy answers in its place
      upstream.unpipe(client);
      upstream.destroy();
      tlsInput = new Duplex({
        read() {},
        write(data, encoding, callback) {
          client.write(data, callback);
        }
      });
      tlsInput.push(received.subarray(SSL_REQUEST_LENGTH));
      const secure = new tls.TLSSocket(tlsInput, { isServer: true, secureContext: untrustedContext });
      secure.on('error', () => {});
      secure.on('data', (data) => {
        // what follows TLS is the authentication: record it, then hang up
        state.bytesAfterTls += data.length;
        client.destroy();
      });
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, () => {
      resolve({
        port: server.address().port,
        state,
        close: () => {
          server.close();
          sockets.forEach((socket) => socket.destroy());
        }
      });
    });
  });
}
