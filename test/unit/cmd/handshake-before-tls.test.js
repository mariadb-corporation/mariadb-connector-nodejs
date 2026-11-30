//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import EventEmitter from 'node:events';
import tls from 'node:tls';

import Connection from '../../../lib/connection.js';
import ConnOptions from '../../../lib/config/connection-options.js';
import * as Capabilities from '../../../lib/const/capabilities.js';
import * as Errors from '../../../lib/misc/errors.js';

// The server has nothing to send between the SSLRequest and the end of the TLS handshake. A packet
// received in that window was sent in clear, behind the initial handshake packet, and must not be
// handled: the certificate state the authentication guards rely on (info.selfSignedCertificate) is
// only known once TLS is established (CONJS-393).
//
// No network and no TLS here: the connection is given an in-memory socket through the `stream`
// option, and tls.connect is replaced by a recorder whose callback the test fires itself.

const PASSWORD = 'SECRET_P@ssw0rd';

// socket recording what is written to it
const recordingSocket = (over = {}) =>
  Object.assign(new EventEmitter(), {
    written: [],
    destroyed: false,
    write(buf) {
      this.written.push(Buffer.from(buf));
    },
    destroy() {
      this.destroyed = true;
    },
    setTimeout() {},
    setKeepAlive() {},
    setNoDelay() {},
    ...over
  });

const containsPassword = (socket) => Buffer.concat(socket.written).includes(Buffer.from(PASSWORD));

const packet = (sequenceNo, payload) => {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequenceNo;
  return Buffer.concat([header, payload]);
};

// initial handshake packet of a MariaDB 11.4 server supporting TLS
const initialHandshake = () => {
  const capabilities =
    Capabilities.SSL |
    Capabilities.SECURE_CONNECTION |
    Capabilities.PLUGIN_AUTH |
    Capabilities.PLUGIN_AUTH_LENENC_CLIENT_DATA;
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0); // thread id
  fixed.fill(0x61, 4, 12); // seed, first part
  fixed.writeUInt16LE(Number(capabilities & 0xffffn), 13);
  fixed[15] = 45; // collation
  fixed.writeUInt16LE(2, 16); // status
  fixed.writeUInt16LE(Number((capabilities >> 16n) & 0xffffn), 18);
  fixed[20] = 21; // seed length
  // 6 filler bytes, then MariaDB extended capabilities (none)
  return packet(
    0,
    Buffer.concat([
      Buffer.from([0x0a]),
      Buffer.from('11.4.2-MariaDB\0'),
      fixed,
      Buffer.alloc(12, 0x62), // seed, second part
      Buffer.from([0x00]),
      Buffer.from('mysql_native_password\0')
    ])
  );
};

const authSwitchRequest = (pluginName) =>
  packet(
    2,
    Buffer.concat([Buffer.from([0xfe]), Buffer.from(pluginName + '\0'), Buffer.alloc(20, 0x63), Buffer.from([0x00])])
  );

// caching_sha2_password "perform full authentication"
const fullAuthenticationRequest = () => packet(3, Buffer.from([0x01, 0x04]));

const settle = () => new Promise(setImmediate); // connection rejects a few ticks after the command

describe('nothing is handled between the SSLRequest and the end of the TLS handshake', () => {
  let rawSocket, secureSocket, tlsEstablished, tlsOptions, conn, error;

  beforeEach(() => {
    rawSocket = recordingSocket();
    secureSocket = recordingSocket({
      authorized: false,
      authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      getPeerCertificate: () => ({ fingerprint256: 'AB:CD:EF:01' })
    });
    tlsEstablished = null;
    vi.spyOn(tls, 'connect').mockImplementation((options, callback) => {
      tlsOptions = options;
      tlsEstablished = callback;
      return secureSocket;
    });

    conn = new Connection(
      new ConnOptions({
        host: 'localhost',
        user: 'user',
        password: PASSWORD,
        ssl: true,
        connectTimeout: 0,
        stream: () => rawSocket
      })
    );
    error = null;
    conn.connect().catch((err) => (error = err));
    rawSocket.emit('connect');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const assertRefusedBeforeTls = () => {
    assert.isNotNull(error, 'the connection must be refused');
    assert.equal(error.errno, Errors.client.ER_UNEXPECTED_PACKET);
    assert.isTrue(error.fatal);
    assert.isFalse(containsPassword(rawSocket));
    assert.isFalse(containsPassword(secureSocket), 'no credential must be written to the TLS socket');
  };

  test('the handshake response waits for TLS, and the self-signed plugin guard then applies', async () => {
    rawSocket.emit('data', initialHandshake());
    await settle();

    assert.isNull(error);
    assert.isFalse(tlsOptions.rejectUnauthorized, 'fingerprint mode: self-signed certificate accepted at TLS level');
    assert.equal(rawSocket.written.length, 1, 'only the SSLRequest is sent in clear');
    assert.equal(secureSocket.written.length, 0, 'nothing is sent before TLS is established');

    tlsEstablished();
    assert.equal(secureSocket.written.length, 1, 'handshake response');
    assert.isTrue(conn.info.selfSignedCertificate);

    secureSocket.emit('data', authSwitchRequest('mysql_clear_password'));
    await settle();

    assert.isNotNull(error);
    assert.equal(error.errno, Errors.client.ER_SELF_SIGNED_BAD_PLUGIN);
    assert.isFalse(containsPassword(secureSocket));
  });

  for (const pluginName of ['mysql_clear_password', 'dialog', 'sha256_password']) {
    test(`${pluginName} switch pipelined behind the initial handshake is refused`, async () => {
      rawSocket.emit('data', Buffer.concat([initialHandshake(), authSwitchRequest(pluginName)]));
      await settle();

      assertRefusedBeforeTls();
    });
  }

  test('caching_sha2_password full authentication pipelined behind the initial handshake is refused', async () => {
    rawSocket.emit(
      'data',
      Buffer.concat([initialHandshake(), authSwitchRequest('caching_sha2_password'), fullAuthenticationRequest()])
    );
    await settle();

    assertRefusedBeforeTls();
  });

  test('a packet received in a later chunk, still before TLS, is refused', async () => {
    rawSocket.emit('data', initialHandshake());
    // the clear socket is not read any more, the packet reader being handed to the TLS socket
    assert.equal(rawSocket.listenerCount('data'), 0);
    conn.streamIn.onData(authSwitchRequest('mysql_clear_password'));
    await settle();

    assertRefusedBeforeTls();
  });

  test('an incomplete packet left in clear is refused once TLS is established', async () => {
    const incomplete = authSwitchRequest('mysql_clear_password').subarray(0, 10);
    rawSocket.emit('data', Buffer.concat([initialHandshake(), incomplete]));
    await settle();
    assert.isNull(error, 'nothing to dispatch yet');

    tlsEstablished();
    await settle();

    assertRefusedBeforeTls();
    assert.equal(secureSocket.written.length, 0, 'no handshake response for a refused connection');
  });

  test('TLS completing after the refusal sends nothing', async () => {
    rawSocket.emit('data', Buffer.concat([initialHandshake(), authSwitchRequest('mysql_clear_password')]));
    await settle();
    assertRefusedBeforeTls();

    tlsEstablished();
    await settle();

    assert.equal(secureSocket.written.length, 0);
  });
});
