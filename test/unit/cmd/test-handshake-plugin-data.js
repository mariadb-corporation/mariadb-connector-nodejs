//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

const { assert } = require('chai');
const EventEmitter = require('events');
const Crypto = require('crypto');

const Authentication = require('../../../lib/cmd/handshake/authentication');
const InitialHandshake = require('../../../lib/cmd/handshake/auth/initial-handshake');
const NativePasswordAuth = require('../../../lib/cmd/handshake/auth/native-password-auth');
const Connection = require('../../../lib/connection');
const ConnOptions = require('../../../lib/config/connection-options');
const Packet = require('../../../lib/io/packet');
const Capabilities = require('../../../lib/const/capabilities');
const Errors = require('../../../lib/misc/errors');

// A server may propose in its initial handshake another plugin than mysql_native_password (MariaDB 13.3,
// MDEV-12320). The plugin data of the handshake is then the one of that plugin: a 32 bytes nonce without
// terminator for parsec or ed25519, in place of the 20 bytes scramble and its 0x00.
// The session scramble stays the first 20 bytes: this is what mysql_native_password and the validation of a
// self-signed certificate use.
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
// 32 different bytes
const NONCE = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x41 + i));

/**
 * Initial handshake payload. The length the server declares is the one of the plugin data, the plugin name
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
  const assertNativeAnswer = (scramble, pluginName) => {
    assert.isNull(error);
    assert.deepEqual(conn.info.seed, scramble);
    assert.equal(conn.info.defaultPluginName, pluginName);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
    const response = rawSocket.written[0];
    const authToken = NativePasswordAuth.encryptSha1Password(PASSWORD, scramble);
    assert.isTrue(
      response.includes(Buffer.concat([Buffer.from('user\0'), Buffer.from([authToken.length]), authToken])),
      'user, then the mysql_native_password token of the 20 bytes scramble'
    );
  };

  it('20 bytes scramble and its terminator, for mysql_native_password', async () => {
    connect(Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]), 'mysql_native_password');
    await settle();
    assertNativeAnswer(NONCE.subarray(0, 20), 'mysql_native_password');
  });

  for (const pluginName of ['parsec', 'client_ed25519']) {
    it(`32 bytes nonce without terminator, for ${pluginName}`, async () => {
      connect(NONCE, pluginName);
      await settle();
      // the scramble is not the nonce truncated to 31 bytes
      assertNativeAnswer(NONCE.subarray(0, 20), pluginName);
    });
  }

  it('20 bytes without terminator, for a plugin with less data', async () => {
    // server completes to 20 bytes the data of a plugin that has less
    connect(NONCE.subarray(0, 20), 'dialog');
    await settle();
    // first byte of the plugin name is not skipped
    assertNativeAnswer(NONCE.subarray(0, 20), 'dialog');
  });

  it('no length declared: 12 bytes and the terminator are read', async () => {
    const payload = initialHandshake(Buffer.concat([NONCE.subarray(0, 20), Buffer.from([0x00])]), 'dialog');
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
    assertNativeAnswer(NONCE.subarray(0, 20), 'dialog');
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
    const opts = { host: 'localhost', password: PASSWORD, ssl: true, restrictedAuth: null, logger: {} };
    // state after the TLS handshake with a server proposing parsec
    const info = { requireValidCert: true, selfSignedCertificate: true };
    const payload = initialHandshake(NONCE, 'parsec');
    new InitialHandshake(new Packet().update(payload, 0, payload.length), info);
    info.tlsFingerprint = FINGERPRINT;

    let error = null;
    let resolved = false;
    const cmd = new Authentication(
      { opts },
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

  it('hash of the first 20 bytes of a 32 bytes nonce is accepted', async () => {
    const { error, resolved } = await validate(NONCE.subarray(0, 20));
    assert.isNull(error);
    assert.isTrue(resolved);
  });

  it('hash of the whole 32 bytes nonce is refused', async () => {
    const { error, resolved } = await validate(NONCE);
    assert.isFalse(resolved);
    assert.equal(error.errno, Errors.ER_SELF_SIGNED);
  });
});
