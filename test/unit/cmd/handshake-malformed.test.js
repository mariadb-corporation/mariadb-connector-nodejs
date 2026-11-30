//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';

import Connection from '../../../lib/connection.js';
import ConnOptions from '../../../lib/config/connection-options.js';
import * as Capabilities from '../../../lib/const/capabilities.js';
import * as Errors from '../../../lib/misc/errors.js';

// Nothing received before authentication ends can be trusted: a malformed packet must end the
// connection in error. An exception escaping from the socket 'data' handler would be uncaught and
// end the whole process.
//
// No network here: the connection is given an in-memory socket through the `stream` option, so an
// exception escaping the 'data' handler is thrown by rawSocket.emit('data', ...).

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

const SERVER_VERSION = Buffer.from('11.4.2-MariaDB\0');
// protocol version, server version, fixed-length fields
const FIXED_LENGTH = 1 + SERVER_VERSION.length + 31;
// with the second part of the seed
const SEED_END = FIXED_LENGTH + 12;

// initial handshake payload of a MariaDB 11.4 server
const DEFAULT_CAPABILITIES =
  Capabilities.SECURE_CONNECTION | Capabilities.PLUGIN_AUTH | Capabilities.PLUGIN_AUTH_LENENC_CLIENT_DATA;

const initialHandshake = (capabilities = DEFAULT_CAPABILITIES) => {
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0); // thread id
  fixed.fill(0x61, 4, 12); // seed, first part
  fixed.writeUInt16LE(Number(capabilities & 0xffffn), 13);
  fixed[15] = 45; // collation
  fixed.writeUInt16LE(2, 16); // status
  fixed.writeUInt16LE(Number((capabilities >> 16n) & 0xffffn), 18);
  fixed[20] = 21; // seed length
  // 6 filler bytes, then MariaDB extended capabilities (none)
  return Buffer.concat([
    Buffer.from([0x0a]),
    SERVER_VERSION,
    fixed,
    Buffer.alloc(12, 0x62), // seed, second part
    Buffer.from([0x00]),
    Buffer.from('mysql_native_password\0')
  ]);
};

const authSwitchRequest = (pluginName) =>
  packet(
    2,
    Buffer.concat([Buffer.from([0xfe]), Buffer.from(pluginName + '\0'), Buffer.alloc(32, 0x63), Buffer.from([0x00])])
  );

const settle = () => new Promise(setImmediate); // connection rejects a few ticks after the command

describe('malformed packet during the handshake ends the connection, not the process', () => {
  let rawSocket, conn, error;

  const connect = () => {
    rawSocket = recordingSocket();
    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: 'SECRET_P@ssw0rd',
        connectTimeout: 0,
        stream: () => rawSocket
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
  };

  // an exception escaping the 'data' handler is the process crash
  const receive = (data, label) => {
    try {
      rawSocket.emit('data', data);
    } catch (err) {
      assert.fail(`exception escaped the socket data handler (${label}): ${err.stack}`);
    }
  };

  const assertBadPacket = (msg) => {
    assert.isNotNull(error, 'the connection must be refused');
    assert.equal(error.errno, Errors.client.ER_AUTHENTICATION_BAD_PACKET);
    assert.equal(error.sqlState, '08S01');
    assert.isTrue(error.fatal);
    assert.include(error.message, msg);
  };

  test('one byte initial handshake', async () => {
    connect();
    receive(Buffer.from([0x01, 0x00, 0x00, 0x00, 0x00]), 'one byte');
    await settle();

    assertBadPacket('initial handshake packet is truncated');
    assert.equal(rawSocket.written.length, 0, 'no handshake response');
  });

  test('initial handshake truncated at any length', async () => {
    const payload = initialHandshake();
    for (let len = 1; len < payload.length; len++) {
      connect();
      receive(packet(0, payload.subarray(0, len)), `length ${len}`);
      await settle();

      if (len < SEED_END) {
        assertBadPacket(
          len < FIXED_LENGTH ? 'initial handshake packet is truncated' : 'initial handshake seed is too short'
        );
        assert.equal(rawSocket.written.length, 0, `no handshake response for length ${len}`);
      }
    }
  });

  test('initial handshake is not completed with the bytes following the packet', async () => {
    const payload = initialHandshake();
    connect();
    // the end of the handshake is in the same chunk, but not in the packet
    receive(Buffer.concat([packet(0, payload.subarray(0, 20)), payload.subarray(20)]), 'split');
    await settle();

    assertBadPacket('initial handshake packet is truncated');
    assert.equal(rawSocket.written.length, 0, 'no handshake response');
  });

  test('initial handshake without a 20 bytes seed', async () => {
    // no second part of the seed is read for those servers
    for (const capabilities of [
      DEFAULT_CAPABILITIES ^ Capabilities.SECURE_CONNECTION,
      Capabilities.SECURE_CONNECTION
    ]) {
      connect();
      receive(packet(0, initialHandshake(capabilities)), `capabilities ${capabilities}`);
      await settle();

      assertBadPacket('initial handshake seed is too short');
      assert.equal(rawSocket.written.length, 0, 'no handshake response');
    }
  });

  test('complete initial handshake is accepted', async () => {
    connect();
    rawSocket.emit('data', packet(0, initialHandshake()));
    await settle();

    assert.isNull(error);
    assert.equal(rawSocket.written.length, 1, 'handshake response');
  });

  test('parsec extended salt with a wrong format', async () => {
    for (const salt of [Buffer.from([0x00]), Buffer.from([0x01, 0x51, 0x00])]) {
      connect();
      rawSocket.emit('data', Buffer.concat([packet(0, initialHandshake()), authSwitchRequest('parsec')]));
      receive(packet(4, salt), `salt ${salt.toString('hex')}`);
      await settle();

      assertBadPacket('Wrong parsec authentication format');
      assert.equal(rawSocket.written.length, 2, 'handshake response and salt request only');
    }
  });

  test('exception raised while handling an authentication packet', async () => {
    connect();
    rawSocket.emit('data', packet(0, initialHandshake()));
    const authentication = conn.receiveQueue.peek();
    authentication.plugin.onPacketReceive = () => {
      throw new TypeError('unexpected value');
    };
    receive(packet(2, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00])), 'OK packet');
    await settle();

    assertBadPacket('Malformed packet received from server during authentication: unexpected value');
  });
});
