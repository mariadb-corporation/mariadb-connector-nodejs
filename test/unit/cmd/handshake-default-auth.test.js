//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import Crypto from 'node:crypto';

import Authentication from '../../../lib/cmd/handshake/authentication.js';
import ChangeUser from '../../../lib/cmd/change-user.js';
import InitialHandshake from '../../../lib/cmd/handshake/auth/initial-handshake.js';
import NativePasswordAuth from '../../../lib/cmd/handshake/auth/native-password-auth.js';
import ParsecAuth from '../../../lib/cmd/handshake/auth/parsec-auth.js';
import Connection from '../../../lib/connection.js';
import ConnOptions from '../../../lib/config/connection-options.js';
import Packet from '../../../lib/io/packet.js';
import * as Capabilities from '../../../lib/const/capabilities.js';
import * as Errors from '../../../lib/misc/errors.js';
import Collations from '../../../lib/const/collations.js';

// The plugin of the server initial handshake is the one the server expects accounts to use (MDEV-12320), not
// always mysql_native_password: its data may be a 32 bytes nonce (parsec, ed25519) in place of the 20 bytes
// scramble. The session scramble is then the first 20 bytes of that data.
// An account may also have more than one authentication method: a plugin the driver does not know is answered
// an empty packet, for the server to request the next method.
//
// No network here: the connection is given an in-memory socket through the `stream` option.

const PASSWORD = 'SECRET_P@ssw0rd';

const recordingSocket = () =>
  Object.assign(new EventEmitter(), {
    written: [],
    write(buf) {
      this.written.push(Buffer.from(buf));
    },
    destroy() {},
    setTimeout() {},
    setKeepAlive() {},
    setNoDelay() {},
    address: () => ({ address: '127.0.0.1', port: 1234 })
  });

const packet = (sequenceNo, payload) => {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequenceNo;
  return Buffer.concat([header, payload]);
};

const SERVER_VERSION = Buffer.from('13.3.1-MariaDB\0');
const CAPABILITIES =
  Capabilities.SECURE_CONNECTION | Capabilities.PLUGIN_AUTH | Capabilities.PLUGIN_AUTH_LENENC_CLIENT_DATA;

// 32 different bytes, none being 0x00
const NONCE = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x41 + i));

/**
 * Initial handshake payload, as the server writes it: the declared length is the one of the plugin data, that
 * follows without anything added.
 *
 * @param pluginData  plugin data, terminator included when the plugin has one
 * @param pluginName  plugin the server proposes
 */
const initialHandshake = (pluginData, pluginName) => {
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0); // thread id
  pluginData.copy(fixed, 4, 0, 8); // plugin data, first part
  fixed.writeUInt16LE(Number(CAPABILITIES & 0xffffn), 13);
  fixed[15] = 45; // collation
  fixed.writeUInt16LE(2, 16); // status
  fixed.writeUInt16LE(Number((CAPABILITIES >> 16n) & 0xffffn), 18);
  fixed[20] = pluginData.length;
  // 6 filler bytes, then MariaDB extended capabilities (none)
  return Buffer.concat([
    Buffer.from([0x0a]),
    SERVER_VERSION,
    fixed,
    pluginData.subarray(8), // plugin data, second part
    Buffer.from(pluginName + '\0')
  ]);
};

const authSwitchRequest = (sequenceNo, pluginName, pluginData = Buffer.alloc(0)) =>
  packet(sequenceNo, Buffer.concat([Buffer.from([0xfe]), Buffer.from(pluginName + '\0'), pluginData]));

const errPacket = (sequenceNo, errno, sqlState, msg) => {
  const head = Buffer.from([0xff, 0x00, 0x00]);
  head.writeUInt16LE(errno, 1);
  return packet(sequenceNo, Buffer.concat([head, Buffer.from('#' + sqlState + msg)]));
};

const emptyPacket = (sequenceNo) => Buffer.from([0x00, 0x00, 0x00, sequenceNo]);

const settle = () => new Promise(setImmediate); // connection rejects a few ticks after the command

describe('plugin data of the initial handshake', () => {
  let rawSocket, conn, error;

  const connect = (pluginData, pluginName) => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        connectTimeout: 0,
        stream: () => rawSocket
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    rawSocket.emit('data', packet(0, initialHandshake(pluginData, pluginName)));
  };

  // handshake response answers mysql_native_password, with the 20 bytes scramble
  const assertNativeAnswer = (scramble) => {
    assert.isNull(error);
    assert.deepEqual(conn.info.seed, scramble);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    const response = rawSocket.written[0];
    const authToken = NativePasswordAuth.encryptSha1Password(PASSWORD, scramble);
    assert.isTrue(
      response.includes(Buffer.concat([Buffer.from('user\0'), Buffer.from([authToken.length]), authToken])),
      'user, then the mysql_native_password token of the 20 bytes scramble'
    );
    assert.isTrue(response.includes(Buffer.from('mysql_native_password\0')));
  };

  // handshake response answers dummy_fallback_auth, without authentication data
  const assertNothingAnswered = () => {
    assert.isNull(error);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    assert.isTrue(rawSocket.written[0].includes(Buffer.from('user\0\0dummy_fallback_auth\0')));
    assert.isFalse(rawSocket.written[0].includes(Buffer.from('mysql_native_password\0')));
  };

  test('20 bytes scramble and its terminator, for mysql_native_password', async () => {
    connect(Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]), 'mysql_native_password');
    await settle();

    assertNativeAnswer(NONCE.subarray(0, 20));
    assert.equal(conn.info.defaultPluginName, 'mysql_native_password');
  });

  test('32 bytes nonce without terminator, for client_ed25519', async () => {
    connect(NONCE, 'client_ed25519');
    await settle();

    // nonce is not truncated to 31 bytes, and the scramble is not the whole nonce
    assert.deepEqual(conn.info.seed, NONCE.subarray(0, 20));
    assert.equal(conn.info.defaultPluginName, 'client_ed25519', 'plugin name follows the nonce at once');
    // client_ed25519 cannot answer in the handshake response: no mysql_native_password hash is sent in place
    assertNothingAnswered();

    // server requests the plugin of the account
    rawSocket.emit('data', authSwitchRequest(2, 'mysql_native_password', NONCE.subarray(0, 20)));
    await settle();
    assert.isNull(error);
    assert.deepEqual(
      rawSocket.written[1],
      packet(3, NativePasswordAuth.encryptSha1Password(PASSWORD, NONCE.subarray(0, 20)))
    );
  });

  for (const pluginName of ['dialog', 'sha256_password', 'caching_sha2_password']) {
    test(`mysql_native_password is not answered to ${pluginName} proposed by the server`, async () => {
      connect(Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]), pluginName);
      await settle();

      assertNothingAnswered();
      assert.equal(conn.info.defaultPluginName, pluginName);
    });
  }

  test('32 bytes nonce without terminator, for parsec', async () => {
    ParsecAuth.clearKeyCache();
    connect(NONCE, 'parsec');
    await settle();

    assert.isNull(error);
    assert.deepEqual(conn.info.seed, NONCE.subarray(0, 20), 'the scramble is not the whole nonce');
    assert.equal(conn.info.defaultPluginName, 'parsec', 'plugin name follows the nonce at once');
    // parsec answers in the handshake response: nothing, its key not being known
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    assert.isTrue(rawSocket.written[0].includes(Buffer.from('user\0\0parsec\0')));
    assert.deepEqual(conn.receiveQueue.peek().plugin.pluginData, NONCE, 'the 32 bytes are to be signed');
  });

  test('plugin proposed by the server and not permitted by restrictedAuth is not answered', async () => {
    const restricted = (restrictedAuth, pluginData, pluginName) => {
      rawSocket = recordingSocket();
      conn = new Connection(
        new ConnOptions({
          host: 'localhost',
          user: 'user',
          password: PASSWORD,
          connectTimeout: 0,
          restrictedAuth,
          stream: () => rawSocket
        })
      );
      error = null;
      conn.connect().catch((err) => (error = err));
      rawSocket.emit('connect');
      rawSocket.emit('data', packet(0, initialHandshake(pluginData, pluginName)));
    };
    const SCRAMBLE = Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]);

    restricted('mysql_native_password', NONCE, 'parsec');
    await settle();
    assertNothingAnswered();
    assert.equal(conn.info.defaultPluginName, 'parsec');

    restricted('client_ed25519', SCRAMBLE, 'mysql_native_password');
    await settle();
    assertNothingAnswered();

    // restriction applies to the plugin the server then requests
    rawSocket.emit('data', authSwitchRequest(2, 'mysql_native_password', SCRAMBLE));
    await settle();
    assert.equal(error.errno, Errors.client.ER_NOT_SUPPORTED_AUTH_PLUGIN);
    assert.include(
      error.message,
      'Unsupported authentication plugin mysql_native_password. Authorized plugin: client_ed25519'
    );
    assert.equal(rawSocket.written.length, 1);

    restricted('mysql_native_password', SCRAMBLE, 'mysql_native_password');
    await settle();
    assertNativeAnswer(NONCE.subarray(0, 20));
  });

  test('plugin data declared longer than what the packet holds is refused', async () => {
    // 32 bytes declared, 12 sent: what follows in the same chunk is not plugin data
    const payload = initialHandshake(NONCE, 'parsec').subarray(0, 1 + SERVER_VERSION.length + 31 + 4);
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        connectTimeout: 0,
        stream: () => rawSocket
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    // beginning of a following packet, in the same chunk
    const following = Buffer.concat([Buffer.from([0xff, 0x00, 0x00, 0x01]), Buffer.alloc(40, 0x61)]);
    rawSocket.emit('data', Buffer.concat([packet(0, payload), following]));
    await settle();

    assert.isNotNull(error, 'the connection must be refused');
    assert.equal(error.errno, Errors.client.ER_AUTHENTICATION_BAD_PACKET);
    assert.include(error.message, 'initial handshake packet is truncated');
    assert.equal(rawSocket.written.length, 0, 'no handshake response');
  });

  test('mysql_clear_password proposed is answered without data when there is no password', async () => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({ host: 'localhost', user: 'user', connectTimeout: 0, stream: () => rawSocket })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    // in-memory socket standing for a local socket, where mysql_clear_password is permitted
    conn.opts.socketPath = '/tmp/nowhere.sock';
    rawSocket.emit('connect');
    rawSocket.emit(
      'data',
      packet(0, initialHandshake(Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]), 'mysql_clear_password'))
    );
    await settle();

    if (process.platform === 'win32') {
      // a socket path is a named pipe there, that is not a local socket: TLS is required
      assert.equal(error.errno, Errors.client.ER_CLEAR_PASSWORD_WITHOUT_SSL);
      assert.equal(rawSocket.written.length, 0, 'no handshake response');
      return;
    }
    assert.isNull(error);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    assert.isTrue(rawSocket.written[0].includes(Buffer.from('user\0\0mysql_clear_password\0')));
  });

  test('mysql_clear_password proposed and not permitted has no requirement, nothing being answered', async () => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        connectTimeout: 0,
        restrictedAuth: 'mysql_native_password',
        stream: () => rawSocket
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    rawSocket.emit(
      'data',
      packet(0, initialHandshake(Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]), 'mysql_clear_password'))
    );
    await settle();

    // connection is not encrypted: the password would not be sent in clear, it is not sent at all
    assertNothingAnswered();
    assert.isFalse(rawSocket.written[0].includes(Buffer.from(PASSWORD)));
  });

  test('parsec proposed without a 32 bytes nonce is refused', async () => {
    connect(NONCE.subarray(0, 20), 'parsec');
    await settle();

    assert.isNotNull(error, 'the connection must be refused');
    assert.equal(error.errno, Errors.client.ER_AUTHENTICATION_BAD_PACKET);
    assert.isTrue(error.fatal);
    assert.include(error.message, 'parsec authentication requires a 32 bytes nonce, server sent 20 bytes');
    assert.equal(rawSocket.written.length, 0, 'no handshake response');
  });

  test('parsec proposed is not answered without password', async () => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({ host: 'localhost', user: 'user', connectTimeout: 0, stream: () => rawSocket })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    rawSocket.emit('data', packet(0, initialHandshake(NONCE, 'parsec')));
    await settle();

    assert.isNull(error);
    assert.isTrue(rawSocket.written[0].includes(Buffer.from('user\0\0mysql_native_password\0')));
  });

  test('20 bytes without terminator, for a plugin with less data', async () => {
    // server completes to 20 bytes the data of a plugin that has less
    connect(NONCE.subarray(0, 20), 'mysql_native_password');
    await settle();

    assertNativeAnswer(NONCE.subarray(0, 20));
    assert.equal(conn.info.defaultPluginName, 'mysql_native_password', 'first byte of the plugin name is not skipped');
  });

  test('no length declared: 12 bytes and the terminator are read', async () => {
    const payload = initialHandshake(
      Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]),
      'mysql_native_password'
    );
    payload[1 + SERVER_VERSION.length + 20] = 0;
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        connectTimeout: 0,
        stream: () => rawSocket
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    rawSocket.emit('data', packet(0, payload));
    await settle();

    assertNativeAnswer(NONCE.subarray(0, 20));
    assert.equal(conn.info.defaultPluginName, 'mysql_native_password');
  });

  test('parsec requested after the handshake response signs its own nonce', async () => {
    ParsecAuth.clearKeyCache();
    connect(NONCE, 'parsec');
    // account uses parsec: the server requests it, with the nonce of the handshake
    rawSocket.emit('data', authSwitchRequest(2, 'parsec', NONCE));
    await settle();

    assert.isNull(error);
    assert.equal(rawSocket.written.length, 2);
    assert.deepEqual(rawSocket.written[1], emptyPacket(3), 'ext-salt request');
    assert.deepEqual(conn.receiveQueue.peek().plugin.pluginData, NONCE, 'the 32 bytes are signed');
  });
});

describe('self-signed certificate is validated with the 20 bytes scramble', () => {
  const FINGERPRINT = 'ab'.repeat(32);

  // ending OK packet, with the certificate fingerprint hash the server appends
  const okPacket = (validationHash) => ({
    peek: () => 0x00,
    skip: () => {},
    skipLengthCodedNumber: () => {},
    readUInt16: () => 0,
    remaining: () => validationHash.length,
    readBufferLengthEncoded: () => validationHash
  });

  // sha256(password hash, scramble, certificate fingerprint), as the server computes it
  const serverHash = (scramble) => {
    const stage1 = Crypto.createHash('sha1').update(PASSWORD, 'utf8').digest();
    const pwdHash = Crypto.createHash('sha1').update(stage1).digest();
    const digest = Crypto.createHash('sha256')
      .update(pwdHash)
      .update(scramble)
      .update(Buffer.from(FINGERPRINT, 'hex'))
      .digest();
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(digest.toString('hex').toUpperCase(), 'ascii')]);
  };

  const validate = async (scramble) => {
    const opts = {
      host: 'localhost',
      password: PASSWORD,
      ssl: true,
      restrictedAuth: null,
      collation: Collations.fromIndex(224),
      logger: {}
    };
    // state after the TLS handshake with a server proposing parsec
    const info = { useFingerprintValidation: true, requireValidCert: true, selfSignedCertificate: true };
    const payload = initialHandshake(NONCE, 'parsec');
    new InitialHandshake(new Packet().update(payload, 0, payload.length), info);
    info.tlsFingerprint = FINGERPRINT;

    let error = null;
    let resolved = false;
    const cmd = new Authentication(
      { opts },
      opts.host,
      () => (resolved = true),
      (err) => (error = err),
      () => {},
      () => {}
    );
    cmd.opts = opts;
    cmd.handshakeResult(okPacket(serverHash(scramble)), {}, opts, info);
    await new Promise(process.nextTick);
    return { error, resolved };
  };

  test('hash of the first 20 bytes of a 32 bytes nonce is accepted', async () => {
    const { error, resolved } = await validate(NONCE.subarray(0, 20));
    assert.isNull(error);
    assert.isTrue(resolved);
  });

  test('hash of the whole 32 bytes nonce is refused', async () => {
    const { error, resolved } = await validate(NONCE);
    assert.isFalse(resolved);
    assert.equal(error.errno, Errors.client.ER_SELF_SIGNED);
  });
});

describe('authentication plugin the driver does not know', () => {
  let rawSocket, conn, error;
  const SCRAMBLE = Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]);

  const connect = (opts = {}) => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        connectTimeout: 0,
        stream: () => rawSocket,
        ...opts
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    rawSocket.emit('data', packet(0, initialHandshake(SCRAMBLE, 'mysql_native_password')));
  };

  const assertNotSupported = (pluginName) => {
    assert.isNotNull(error, 'the connection must be refused');
    assert.equal(error.errno, Errors.client.ER_AUTHENTICATION_PLUGIN_NOT_SUPPORTED);
    assert.equal(error.sqlState, '08004');
    assert.isTrue(error.fatal);
    assert.include(error.message, `Client does not support authentication protocol '${pluginName}'`);
  };

  test('empty packet is answered, then the next method of the account is used', async () => {
    connect();
    rawSocket.emit('data', authSwitchRequest(2, 'unknown_plugin', Buffer.from('some data')));
    await settle();

    assert.isNull(error);
    assert.equal(rawSocket.written.length, 2);
    assert.deepEqual(rawSocket.written[1], emptyPacket(3));

    // IDENTIFIED VIA unknown_plugin OR mysql_native_password
    rawSocket.emit('data', authSwitchRequest(4, 'mysql_native_password', SCRAMBLE));
    await settle();

    assert.isNull(error);
    assert.equal(rawSocket.written.length, 3);
    assert.deepEqual(
      rawSocket.written[2],
      packet(5, NativePasswordAuth.encryptSha1Password(PASSWORD, SCRAMBLE.subarray(0, 20)))
    );
  });

  // server proposes in its initial handshake a plugin the driver does not know
  const connectProposed = (opts = {}) => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        connectTimeout: 0,
        stream: () => rawSocket,
        ...opts
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
    rawSocket.emit('data', packet(0, initialHandshake(NONCE, 'unknown_plugin')));
  };

  // handshake response answers dummy_fallback_auth, without authentication data
  const assertDummyAnswer = () => {
    assert.isNull(error);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    assert.isTrue(
      rawSocket.written[0].includes(
        Buffer.concat([Buffer.from('user\0'), Buffer.from([0x00]), Buffer.from('dummy_fallback_auth\0')])
      )
    );
  };

  test('plugin of the initial handshake is answered without authentication data', async () => {
    connectProposed();
    await settle();
    assertDummyAnswer();

    // server requests the plugin of the account
    rawSocket.emit('data', authSwitchRequest(2, 'mysql_native_password', SCRAMBLE));
    await settle();

    assert.isNull(error);
    assert.equal(rawSocket.written.length, 2);
    assert.deepEqual(
      rawSocket.written[1],
      packet(3, NativePasswordAuth.encryptSha1Password(PASSWORD, SCRAMBLE.subarray(0, 20)))
    );
  });

  test('plugin of the initial handshake is answered mysql_native_password without password', async () => {
    connectProposed({ password: undefined });
    await settle();

    assert.isNull(error);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    assert.isTrue(
      rawSocket.written[0].includes(
        Buffer.concat([Buffer.from('user\0'), Buffer.from([0x00]), Buffer.from('mysql_native_password\0')])
      )
    );
  });

  test('plugin of the initial handshake is not refused by restrictedAuth, nothing being answered', async () => {
    connectProposed({ restrictedAuth: 'client_ed25519' });
    await settle();
    assertDummyAnswer();

    // what the server then requests is
    rawSocket.emit('data', authSwitchRequest(2, 'mysql_native_password', SCRAMBLE));
    await settle();
    assert.equal(error.errno, Errors.client.ER_NOT_SUPPORTED_AUTH_PLUGIN);
    assert.equal(rawSocket.written.length, 1);
  });

  test('error answered to the handshake response is the one of the server', async () => {
    connectProposed();
    await settle();
    rawSocket.emit('data', errPacket(2, 1045, '28000', 'Access denied'));
    await settle();

    assert.equal(error.errno, 1045);
    assert.equal(error.sqlState, '28000');
    assert.equal(rawSocket.written.length, 1);
  });

  test('empty packet of the handshake response counts in the limit', async () => {
    connectProposed();
    await settle();
    // server continues the exchange of the plugin the driver does not know
    for (let i = 0; i < 9; i++) {
      rawSocket.emit('data', packet(2 + 2 * i, Buffer.from([0x01, 0x50, 0x00])));
      await settle();
      assert.isNull(error, `plugin data ${i + 1}`);
      assert.deepEqual(rawSocket.written[1 + i], emptyPacket(3 + 2 * i));
    }
    rawSocket.emit('data', packet(20, Buffer.from([0x01, 0x50, 0x00])));
    await settle();

    assertNotSupported('unknown_plugin');
    assert.equal(rawSocket.written.length, 10, 'handshake response without data and 9 empty packets');
  });

  test('server without any other method ends the authentication', async () => {
    connect();
    rawSocket.emit('data', authSwitchRequest(2, 'unknown_plugin'));
    rawSocket.emit('data', errPacket(4, 1045, '28000', "Access denied for user 'user'@'localhost'"));
    await settle();

    assertNotSupported('unknown_plugin');
    assert.equal(error.cause.errno, 1045, 'server error is the cause');
    assert.deepEqual(rawSocket.written.slice(1), [emptyPacket(3)]);
  });

  test('old authentication switch request is answered an empty packet', async () => {
    connect();
    rawSocket.emit('data', packet(2, Buffer.from([0xfe])));
    await settle();

    assert.isNull(error);
    assert.deepEqual(rawSocket.written.slice(1), [emptyPacket(3)]);
  });

  test('number of empty packets answered to plugin data is limited', async () => {
    connect();
    rawSocket.emit('data', authSwitchRequest(2, 'unknown_plugin'));
    // server continues the exchange of the plugin the driver does not know
    for (let i = 0; i < 9; i++) {
      rawSocket.emit('data', packet(4 + 2 * i, Buffer.from([0x01, 0x50, 0x00])));
      await settle();
      assert.isNull(error, `plugin data ${i + 1}`);
      assert.equal(rawSocket.written.length, 3 + i);
      assert.deepEqual(rawSocket.written[2 + i], emptyPacket(5 + 2 * i));
    }
    rawSocket.emit('data', packet(22, Buffer.from([0x01, 0x50, 0x00])));
    await settle();

    assertNotSupported('unknown_plugin');
    assert.equal(rawSocket.written.length, 11, 'handshake response and 10 empty packets');
  });

  test('number of empty packets is limited for the whole authentication, not for each plugin', async () => {
    connect();
    let seq = 2;
    // 5 empty packets answered to each of 2 plugins the driver does not know
    for (const pluginName of ['unknown_a', 'unknown_b']) {
      rawSocket.emit('data', authSwitchRequest(seq, pluginName));
      seq += 2;
      for (let i = 0; i < 4; i++) {
        rawSocket.emit('data', packet(seq, Buffer.from([0x01, 0x50, 0x00])));
        seq += 2;
      }
      await settle();
      assert.isNull(error, pluginName);
    }
    assert.equal(rawSocket.written.length, 11, 'handshake response and 10 empty packets');
    assert.deepEqual(rawSocket.written[10], emptyPacket(21));

    rawSocket.emit('data', authSwitchRequest(seq, 'unknown_c'));
    await settle();

    assertNotSupported('unknown_c');
    assert.equal(rawSocket.written.length, 11, 'nothing more is answered');
  });

  test('number of authentication switch requests is limited', async () => {
    connect();
    for (let i = 0; i < 10; i++) {
      rawSocket.emit('data', authSwitchRequest(2 + 2 * i, 'mysql_native_password', SCRAMBLE));
      await settle();
      assert.isNull(error, `authentication switch ${i + 1}`);
      assert.equal(rawSocket.written.length, 2 + i);
    }
    rawSocket.emit('data', authSwitchRequest(22, 'mysql_native_password', SCRAMBLE));
    await settle();

    assert.isNotNull(error, 'the connection must be refused');
    assert.equal(error.errno, Errors.client.ER_AUTHENTICATION_BAD_PACKET);
    assert.equal(error.sqlState, '08000');
    assert.isTrue(error.fatal);
    assert.include(error.message, 'Too many authentication switch requests (maximum 10)');
    assert.equal(rawSocket.written.length, 11, 'nothing is answered to the 11th request');
  });

  test('plugin not permitted by restrictedAuth is refused without any answer', async () => {
    connect({ restrictedAuth: 'mysql_native_password' });
    rawSocket.emit('data', authSwitchRequest(2, 'unknown_plugin'));
    await settle();

    assert.equal(error.errno, Errors.client.ER_NOT_SUPPORTED_AUTH_PLUGIN);
    assert.equal(rawSocket.written.length, 1, 'handshake response only');
  });
});

describe('plugin the driver does not know, with a self-signed certificate', () => {
  const opts = {
    host: 'localhost',
    password: PASSWORD,
    ssl: true,
    restrictedAuth: null,
    collation: Collations.fromIndex(224),
    logger: {}
  };
  // peer force-trusted on a fingerprint-capable server
  const info = () => ({
    useFingerprintValidation: true,
    requireValidCert: true,
    selfSignedCertificate: true,
    clientCapabilities: Capabilities.PLUGIN_AUTH,
    status: 0,
    threadId: 1,
    tlsFingerprint: 'ab'.repeat(32),
    seed: Buffer.alloc(20)
  });

  const authSwitchPacket = (pluginName) => {
    let read = false;
    return {
      skip: () => {},
      remaining: () => (read ? 0 : 1),
      readStringNullEnded: () => pluginName,
      readBufferRemaining: () => {
        read = true;
        return Buffer.alloc(0);
      }
    };
  };

  const okPacket = (validationHash) => ({
    peek: () => 0x00,
    skip: () => {},
    skipLengthCodedNumber: () => {},
    readUInt16: () => 0,
    remaining: () => validationHash.length,
    readBufferLengthEncoded: () => validationHash
  });

  test('empty packet is answered, nothing proving the identity of the server', async () => {
    let error = null;
    let resolved = false;
    let emptyPackets = 0;
    const cmd = new Authentication(
      { opts },
      opts.host,
      () => (resolved = true),
      (err) => (error = err),
      () => {},
      () => {}
    );
    cmd.opts = opts;
    const out = { startPacket: () => {}, writeEmptyPacket: () => emptyPackets++ };
    const connInfo = info();

    cmd.dispatchAuthSwitchRequest(authSwitchPacket('unknown_plugin'), out, opts, connInfo);
    await new Promise(process.nextTick);

    assert.isNull(error, 'no password is sent: the plugin is not refused');
    assert.equal(emptyPackets, 1);

    // a server that ends the authentication there has not proven it knows the password
    const hash = Buffer.concat([Buffer.from([0x01]), Buffer.from('00'.repeat(32), 'ascii')]);
    cmd.plugin.onPacketReceive(okPacket(hash), out, opts, connInfo);
    await new Promise(process.nextTick);

    assert.isFalse(resolved);
    assert.equal(error.errno, Errors.client.ER_SELF_SIGNED_NO_PWD);
  });
});

describe('plugin answered in a COM_CHANGE_USER', () => {
  const SEED = Buffer.from(Array.from({ length: 20 }, (_, i) => 0x41 + i));

  // what ChangeUser writes, reduced to the authentication data and to the strings
  const changeUser = (defaultPluginName, optsOver = {}) => {
    const opts = {
      host: 'localhost',
      user: 'user',
      password: PASSWORD,
      restrictedAuth: null,
      collation: Collations.fromIndex(224),
      connectAttributes: false,
      logger: {},
      ...optsOver
    };
    const cmd = new ChangeUser(
      { opts: { user: 'other', password: PASSWORD } },
      opts,
      () => {},
      () => {},
      () => {}
    );
    const written = { strings: [], buffers: [] };
    const out = {
      pos: 0,
      startPacket: () => {},
      writeInt8: () => {},
      writeInt16: () => {},
      writeInt16AtPos: () => {},
      writeLengthEncodedString: () => {},
      writeString: (str) => written.strings.push(str),
      writeBuffer: (buf, off, len) => written.buffers.push(Buffer.from(buf.subarray(off, off + len))),
      flush: () => {}
    };
    cmd.start(out, opts, {
      seed: SEED,
      defaultPluginName,
      serverCapabilities: Capabilities.SECURE_CONNECTION | Capabilities.PLUGIN_AUTH,
      clientCapabilities: Capabilities.SECURE_CONNECTION | Capabilities.PLUGIN_AUTH
    });
    return written;
  };

  test('mysql_native_password of the server handshake is answered', () => {
    const written = changeUser('mysql_native_password');
    assert.deepEqual(written.strings, ['other', 'mysql_native_password']);
    assert.deepEqual(written.buffers, [NativePasswordAuth.encryptSha1Password(PASSWORD, SEED)]);
  });

  for (const pluginName of ['parsec', 'dialog', 'caching_sha2_password', 'unknown_plugin']) {
    test(`${pluginName} of the server handshake is not claimed without its data`, () => {
      const written = changeUser(pluginName);
      // server then requests the plugin of the account with an authentication switch
      assert.deepEqual(written.strings, ['other', 'dummy_fallback_auth']);
      assert.deepEqual(written.buffers, [Buffer.alloc(0)]);
    });
  }

  test('mysql_native_password is not answered when restrictedAuth does not permit it', () => {
    const written = changeUser('mysql_native_password', { restrictedAuth: ['client_ed25519'] });
    assert.deepEqual(written.strings, ['other', 'dummy_fallback_auth']);
    assert.deepEqual(written.buffers, [Buffer.alloc(0)]);
  });
});
