//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test, beforeEach, afterEach, vi } from 'vitest';
import EventEmitter from 'node:events';
import crypto from 'node:crypto';

import Authentication from '../../../lib/cmd/handshake/authentication.js';
import ParsecAuth from '../../../lib/cmd/handshake/auth/parsec-auth.js';
import Connection from '../../../lib/connection.js';
import ConnOptions from '../../../lib/config/connection-options.js';
import * as Capabilities from '../../../lib/const/capabilities.js';
import * as Errors from '../../../lib/misc/errors.js';
import Collations from '../../../lib/const/collations.js';

// Deriving the parsec key is what costs in this authentication. The key is kept with the ext-salt it has been
// derived with: the following connections of the same account do not derive it again, and sign the server nonce at
// once when the server accepts it (MariaDB 13.3, MDEV-34846), in the handshake response when the server proposes
// parsec there (MDEV-12320).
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

const CAPABILITIES =
  Capabilities.SECURE_CONNECTION | Capabilities.PLUGIN_AUTH | Capabilities.PLUGIN_AUTH_LENENC_CLIENT_DATA;

// 32 different bytes, none being 0x00
const NONCE = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x41 + i));
const SCRAMBLE = Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]);
const SALT = Buffer.alloc(18, 0x08);
const OTHER_SALT = Buffer.alloc(18, 0x09);

const initialHandshake = (version, pluginData, pluginName) => {
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0); // thread id
  pluginData.copy(fixed, 4, 0, 8); // plugin data, first part
  fixed.writeUInt16LE(Number(CAPABILITIES & 0xffffn), 13);
  fixed[15] = 45; // collation
  fixed.writeUInt16LE(2, 16); // status
  fixed.writeUInt16LE(Number((CAPABILITIES >> 16n) & 0xffffn), 18);
  fixed[20] = pluginData.length;
  return Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from(version + '-MariaDB\0'),
    fixed,
    pluginData.subarray(8), // plugin data, second part
    Buffer.from(pluginName + '\0')
  ]);
};

const authSwitchRequest = (sequenceNo, pluginName, pluginData) =>
  packet(sequenceNo, Buffer.concat([Buffer.from([0xfe]), Buffer.from(pluginName + '\0'), pluginData]));

// plugin data are escaped with 0x01, then 'P' (PBKDF2), iteration factor 0 (1024 rounds) and the salt
const extSaltPacket = (sequenceNo, salt) => packet(sequenceNo, Buffer.concat([Buffer.from([0x01, 0x50, 0x00]), salt]));

const emptyPacket = (sequenceNo) => Buffer.from([0x00, 0x00, 0x00, sequenceNo]);

const publicKey = (password, salt) =>
  crypto.createPublicKey(
    crypto.createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        crypto.pbkdf2Sync(password, salt, 1024, 32, 'sha512')
      ]),
      format: 'der',
      type: 'pkcs8'
    })
  );

// client nonce (32 bytes) then signature (64 bytes) of the server nonce and of the client nonce
const assertSigned = (response, salt, password = PASSWORD) => {
  assert.equal(response.length, 96);
  assert.isTrue(
    crypto.verify(
      null,
      Buffer.concat([NONCE, response.subarray(0, 32)]),
      publicKey(password, salt),
      response.subarray(32)
    ),
    'signature of the nonces, with the key derived from the password and the salt'
  );
};

describe('parsec key kept from one connection to the next', () => {
  let rawSocket, conn, error, pbkdf2;

  beforeEach(() => {
    ParsecAuth.clearKeyCache();
    pbkdf2 = vi.spyOn(crypto, 'pbkdf2');
  });
  afterEach(() => {
    pbkdf2.mockRestore();
  });

  const connect = (version, pluginData, pluginName, opts = {}) => {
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
    rawSocket.emit('data', packet(0, initialHandshake(version, pluginData, pluginName)));
  };

  // key derivation does not block the event loop: what follows it is written later
  const written = async (count) => {
    for (let i = 0; i < 500 && rawSocket.written.length < count && error === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.isNull(error);
    assert.equal(rawSocket.written.length, count);
  };

  // authentication data of the handshake response: it follows the user, with its length
  const handshakeAuthData = () => {
    const response = rawSocket.written[0];
    const pos = response.indexOf(Buffer.from('user\0')) + 5;
    return response.subarray(pos + 1, pos + 1 + response[pos]);
  };

  // parsec proposed by the server, ext-salt sent to a client that answered nothing in the handshake response
  const firstConnection = async (opts) => {
    connect('13.3.1', NONCE, 'parsec', opts);
    await written(1);
    assert.equal(handshakeAuthData().length, 0, 'key is not known');
    rawSocket.emit('data', extSaltPacket(2, SALT));
    await written(2);
    assertSigned(rawSocket.written[1].subarray(4), SALT, opts ? opts.password : PASSWORD);
    assert.equal(rawSocket.written[1][3], 3, 'sequence number');
  };

  test('nonce is signed in the handshake response when the server proposes parsec', async () => {
    await firstConnection();
    assert.equal(pbkdf2.mock.calls.length, 1);

    connect('13.3.1', NONCE, 'parsec');
    await written(1);
    assertSigned(handshakeAuthData(), SALT);
    assert.isTrue(rawSocket.written[0].includes(Buffer.from('parsec\0')));
    assert.equal(pbkdf2.mock.calls.length, 1, 'key is not derived again');
  });

  test('nonce is signed at once when the server requests parsec', async () => {
    await firstConnection();

    // server proposes mysql_native_password, then requests parsec for this account
    connect('13.3.1', SCRAMBLE, 'mysql_native_password');
    rawSocket.emit('data', authSwitchRequest(2, 'parsec', NONCE));
    await written(2);
    assertSigned(rawSocket.written[1].subarray(4), SALT);
    assert.equal(rawSocket.written[1][3], 3, 'sequence number');
    assert.equal(pbkdf2.mock.calls.length, 1, 'key is not derived again');
  });

  test('server before 13.3 is still asked for the ext-salt, the key not being derived again', async () => {
    await firstConnection();

    connect('12.3.4', SCRAMBLE, 'mysql_native_password');
    rawSocket.emit('data', authSwitchRequest(2, 'parsec', NONCE));
    await written(2);
    assert.deepEqual(rawSocket.written[1], emptyPacket(3), 'ext-salt request');

    rawSocket.emit('data', extSaltPacket(4, SALT));
    await written(3);
    assertSigned(rawSocket.written[2].subarray(4), SALT);
    assert.equal(pbkdf2.mock.calls.length, 1, 'key is not derived again');
  });

  test('server that does not accept the key sends its ext-salt', async () => {
    await firstConnection();

    // password of the account has been set again: another salt, even for the same password
    connect('13.3.1', NONCE, 'parsec');
    await written(1);
    assertSigned(handshakeAuthData(), SALT);
    rawSocket.emit('data', extSaltPacket(2, OTHER_SALT));
    await written(2);
    assertSigned(rawSocket.written[1].subarray(4), OTHER_SALT);
    assert.equal(pbkdf2.mock.calls.length, 2, 'key is derived with the new salt');

    // key of the new salt replaces the previous one
    connect('13.3.1', NONCE, 'parsec');
    await written(1);
    assertSigned(handshakeAuthData(), OTHER_SALT);
    assert.equal(pbkdf2.mock.calls.length, 2);
  });

  test('server answer to a signed nonce is the one of the authentication', async () => {
    await firstConnection();

    // account uses another plugin than the one the server proposes
    connect('13.3.1', NONCE, 'parsec');
    await written(1);
    assertSigned(handshakeAuthData(), SALT);
    rawSocket.emit('data', authSwitchRequest(2, 'mysql_native_password', SCRAMBLE));
    await written(2);
    assert.equal(rawSocket.written[1].length, 4 + 20, 'mysql_native_password answer');

    // wrong password
    connect('13.3.1', NONCE, 'parsec');
    const head = Buffer.from([0xff, 0x00, 0x00]);
    head.writeUInt16LE(1045, 1);
    rawSocket.emit('data', packet(2, Buffer.concat([head, Buffer.from('#28000Access denied')])));
    await new Promise(setImmediate);
    assert.equal(error.errno, 1045);
  });

  test('key is the one of an account and of a password', async () => {
    await firstConnection();

    for (const opts of [{ password: 'other_P@ssw0rd' }, { user: 'other' }, { host: 'other' }, { port: 3307 }]) {
      connect('13.3.1', NONCE, 'parsec', opts);
      await written(1);
      const response = rawSocket.written[0];
      const pos = response.indexOf(Buffer.from((opts.user || 'user') + '\0')) + (opts.user || 'user').length + 1;
      assert.equal(response[pos], 0, `nothing is signed for ${JSON.stringify(opts)}`);
    }
  });

  test('cache key', () => {
    const opts = { host: 'localhost', port: 3306, password: 'pwd' };
    const key = ParsecAuth.cacheKey(opts, 'user');
    assert.equal(key, ParsecAuth.cacheKey({ ...opts }, 'user'));
    assert.notInclude(key, 'pwd', 'password is not kept in clear');
    assert.notEqual(key, ParsecAuth.cacheKey(opts, 'user2'));
    assert.notEqual(key, ParsecAuth.cacheKey({ ...opts, password: 'pwd2' }, 'user'));
    assert.notEqual(key, ParsecAuth.cacheKey({ ...opts, port: 3307 }, 'user'));
    assert.notEqual(key, ParsecAuth.cacheKey({ ...opts, socketPath: '/tmp/mysql.sock' }, 'user'));
    // parts are length prefixed
    assert.notEqual(
      ParsecAuth.cacheKey({ ...opts, password: 'c' }, 'ab'),
      ParsecAuth.cacheKey({ ...opts, password: 'bc' }, 'a')
    );
    // one password per prompt: not for parsec
    assert.isNull(ParsecAuth.cacheKey({ ...opts, password: ['pwd', 'pwd2'] }, 'user'));
  });
});

describe('parsec proposed by the server, with a self-signed certificate', () => {
  const opts = {
    host: 'localhost',
    port: 3306,
    user: 'user',
    password: PASSWORD,
    ssl: true,
    restrictedAuth: null,
    collation: Collations.fromIndex(224),
    logger: {}
  };
  const info = () => ({
    useFingerprintValidation: true,
    requireValidCert: true,
    selfSignedCertificate: true,
    tlsFingerprint: 'ab'.repeat(32),
    seed: NONCE.subarray(0, 20),
    isMariaDB: () => true,
    hasMinVersion: () => true
  });

  const okPacket = (validationHash) => ({
    peek: () => 0x00,
    skip: () => {},
    skipLengthCodedNumber: () => {},
    readUInt16: () => 0,
    remaining: () => validationHash.length,
    readBufferLengthEncoded: () => validationHash
  });

  test('server that ends the authentication without any signature is refused', async () => {
    ParsecAuth.clearKeyCache();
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
    const connInfo = info();
    // handshake response of a client that does not know the key: nothing is answered
    cmd.plugin = new ParsecAuth(1, 0, NONCE, cmd.cmdParam, cmd.reject, cmd.handshakeResult.bind(cmd));
    assert.equal(cmd.plugin.handshakeResponse(opts, connInfo).length, 0);

    const hash = Buffer.concat([Buffer.from([0x01]), Buffer.from('00'.repeat(32), 'ascii')]);
    cmd.plugin.onPacketReceive(okPacket(hash), {}, opts, connInfo);
    await new Promise(process.nextTick);

    assert.isFalse(resolved, 'nothing proves the server knows the password');
    assert.equal(error.errno, Errors.client.ER_SELF_SIGNED);
  });
});
