//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';

import Connection from '../../lib/connection.js';
import ConnOptions from '../../lib/config/connection-options.js';
import * as Capabilities from '../../lib/const/capabilities.js';
import * as ServerStatus from '../../lib/const/server-status.js';
import * as Errors from '../../lib/misc/errors.js';

// A server may not use the collation asked in the handshake (--skip-character-set-client-handshake), and announce
// another charset in the OK_Packet ending the authentication: the command SET NAMES that follows sets the session
// charset. From that command, the charset of the session is the one the connector asked: UTF-8.
//
// No network here: the connection is given an in-memory socket through the `stream` option.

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

// initial handshake payload of a MariaDB 11.4 server
const initialHandshake = () => {
  const capabilities =
    Capabilities.SECURE_CONNECTION |
    Capabilities.PLUGIN_AUTH |
    Capabilities.PLUGIN_AUTH_LENENC_CLIENT_DATA |
    Capabilities.SESSION_TRACK;
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0); // thread id
  fixed.fill(0x61, 4, 12); // seed, first part
  fixed.writeUInt16LE(Number(capabilities & 0xffffn), 13);
  fixed[15] = 8; // collation: latin1_swedish_ci
  fixed.writeUInt16LE(2, 16); // status
  fixed.writeUInt16LE(Number((capabilities >> 16n) & 0xffffn), 18);
  fixed[20] = 21; // seed length
  return Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from('11.4.2-MariaDB\0'),
    fixed,
    Buffer.alloc(12, 0x62), // seed, second part
    Buffer.from([0x00]),
    Buffer.from('mysql_native_password\0')
  ]);
};

const lenEnc = (str) => Buffer.concat([Buffer.from([Buffer.byteLength(str)]), Buffer.from(str)]);

// OK_Packet, announcing character_set_client when a charset is given
const okPacket = (sequenceNo, charset) => {
  const header = Buffer.alloc(8); // header, affected rows, insert id, status, warnings, empty info
  if (!charset) {
    header.writeUInt16LE(ServerStatus.STATUS_AUTOCOMMIT, 3);
    return packet(sequenceNo, header.subarray(0, 7));
  }
  header.writeUInt16LE(ServerStatus.SESSION_STATE_CHANGED | ServerStatus.STATUS_AUTOCOMMIT, 3);
  const data = Buffer.concat([lenEnc('character_set_client'), lenEnc(charset)]);
  const state = Buffer.concat([Buffer.from([0x00, data.length]), data]);
  return packet(sequenceNo, Buffer.concat([header, Buffer.from([state.length]), state]));
};

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
};

// connects to a server announcing latin1 at the end of the authentication, until the command setting the charset
const connectUntilSetNames = async (connOpts) => {
  const rawSocket = recordingSocket();
  const conn = new Connection(
    new ConnOptions({
      host: 'localhost',
      user: 'user',
      password: 'pwd',
      connectTimeout: 0,
      stream: () => rawSocket,
      ...connOpts
    })
  );
  const result = {};
  conn.connect().then(
    () => (result.connected = true),
    (err) => (result.error = err)
  );
  rawSocket.emit('connect');
  rawSocket.emit('data', packet(0, initialHandshake()));
  await settle();
  rawSocket.written.length = 0;
  rawSocket.emit('data', okPacket(2, 'latin1'));
  await settle();
  // COM_QUERY setting the charset
  assert.lengthOf(rawSocket.written, 1);
  const sql = rawSocket.written[0].toString('utf8', 5);
  rawSocket.written.length = 0;
  return { rawSocket, conn, result, sql };
};

describe('session charset when the server does not use the collation asked in the handshake', () => {
  for (const [label, connOpts, expectedSql] of [
    ['without collation option', {}, 'SET NAMES utf8mb4'],
    ['with collation option', { collation: 'UTF8MB4_UNICODE_CI' }, 'SET NAMES utf8mb4 COLLATE UTF8MB4_UNICODE_CI']
  ]) {
    test(`${label}: charset is set after the authentication`, async () => {
      const { rawSocket, conn, result, sql } = await connectUntilSetNames(connOpts);
      assert.equal(sql, expectedSql);
      rawSocket.emit('data', okPacket(1, 'utf8mb4'));
      await settle();
      assert.isTrue(result.connected, String(result.error));
      assert.isTrue(conn.info.collation.isUtf8());
      assert.equal(conn.info.collation.maxLength, 4);
    });

    test(`${label}: charset not announced by the answer to SET NAMES`, async () => {
      const { rawSocket, conn, result } = await connectUntilSetNames(connOpts);
      rawSocket.emit('data', okPacket(1));
      await settle();
      assert.isTrue(result.connected, String(result.error));
      // charset of the session is the one that has been set, and not the one announced before
      assert.isTrue(conn.info.collation.isUtf8(), conn.info.collation.name);
      assert.equal(conn.info.collation.maxLength, 4);
    });

    test(`${label}: charset is set again after a reset`, async () => {
      // session variables are then back to the values of the server
      const { rawSocket, conn, result } = await connectUntilSetNames(connOpts);
      rawSocket.emit('data', okPacket(1, 'utf8mb4'));
      await settle();
      assert.isTrue(result.connected, String(result.error));

      let reset = false;
      conn.reset({}, () => (reset = true), assert.fail);
      await settle();
      assert.lengthOf(rawSocket.written, 1);
      assert.equal(rawSocket.written[0][4], 0x1f); // COM_RESET_CONNECTION
      rawSocket.written.length = 0;
      rawSocket.emit('data', okPacket(1));
      await settle();
      // charset, and its announcement that may not be part anymore of the variables the server announces
      assert.lengthOf(rawSocket.written, 1);
      const sql = rawSocket.written[0].toString('utf8', 5);
      assert.isTrue(sql.startsWith('SET @@session_track_system_variables = '), sql);
      assert.isTrue(sql.endsWith(`, NAMES ${expectedSql.substring('SET NAMES '.length)}`), sql);
      rawSocket.emit('data', okPacket(1, 'utf8mb4'));
      await settle();
      assert.isTrue(reset);
      assert.isTrue(conn.info.collation.isUtf8());
    });

    test(`${label}: connection is closed when the answer to SET NAMES still announces another charset`, async () => {
      const { rawSocket, result } = await connectUntilSetNames(connOpts);
      rawSocket.emit('data', okPacket(1, 'latin1'));
      await settle();
      assert.isUndefined(result.connected);
      assert.isDefined(result.error);
      assert.isTrue(result.error.fatal);
      assert.equal(result.error.errno, Errors.client.ER_UNSUPPORTED_CHARSET, result.error.message);
    });
  }
});
