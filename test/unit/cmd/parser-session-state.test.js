//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import Parser from '../../../lib/cmd/parser.js';
import * as Errors from '../../../lib/misc/errors.js';
import * as ServerStatus from '../../../lib/const/server-status.js';
import ConnectionOptions from '../../../lib/config/connection-options.js';
import ConnectionInformation from '../../../lib/misc/connection-information.js';
import Collations from '../../../lib/const/collations.js';
import Packet from '../../../lib/io/packet.js';

// An OK_Packet can carry several session state changes: the schema, the connection id, and the charset of the
// session. The connection is closed when that charset is not UTF-8, but only once the whole packet is read: the
// other changes it announces must not be lost, whatever their order in the packet.

const SYSTEM_VARIABLE = 0;
const SCHEMA = 1;

const lenEnc = (str) => Buffer.concat([Buffer.from([Buffer.byteLength(str)]), Buffer.from(str)]);

const stateChange = (type, ...values) => {
  const data = Buffer.concat(values.map(lenEnc));
  return Buffer.concat([Buffer.from([type, data.length]), data]);
};
const variable = (name, value) => stateChange(SYSTEM_VARIABLE, name, value);
const schema = (name) => stateChange(SCHEMA, name);

const okPacket = (...changes) => {
  const state = Buffer.concat(changes);
  const header = Buffer.alloc(8);
  header.writeUInt16LE(ServerStatus.SESSION_STATE_CHANGED | ServerStatus.STATUS_AUTOCOMMIT, 3);
  // header, affected rows, insert id, status, warnings, empty info
  const buf = Buffer.concat([header, Buffer.from([state.length]), state]);
  return new Packet().update(buf, 0, buf.length);
};

// connection information with the hooks Connection wires in, recording the redirections and the tear-downs it
// would trigger
const newInfo = () => {
  const closed = [];
  const redirected = [];
  const info = new ConnectionInformation(
    { database: 'initial' },
    (url, resolve) => {
      redirected.push({ url, database: info.database, threadId: info.threadId });
      resolve();
    },
    (err) => closed.push(err)
  );
  info.closed = closed;
  info.redirected = redirected;
  // as set by the handshake
  info.collation = Collations.fromIndex(224);
  return info;
};

const newParser = () => {
  const opts = new ConnectionOptions({});
  const result = {};
  const parser = new Parser(
    (res) => (result.resolved = res),
    (err) => (result.rejected = err),
    opts,
    { sql: 'SET NAMES latin1', opts: {} }
  );
  parser.result = result;
  parser.connOpts = opts;
  return parser;
};

const read = async (parser, info, packet) => {
  const next = parser.readOKPacket(packet, null, parser.connOpts, info);
  await new Promise((resolve) => process.nextTick(resolve));
  return next;
};

describe.concurrent('session state changes of an OK_Packet', () => {
  test('all changes are read when the charset stays UTF-8', async () => {
    for (const [charset, maxLength] of [
      ['utf8mb4', 4],
      ['utf8mb3', 3],
      ['utf8', 3]
    ]) {
      const parser = newParser();
      const info = newInfo();
      const next = await read(
        parser,
        info,
        okPacket(variable('character_set_client', charset), schema('other'), variable('connection_id', '42'))
      );
      assert.isNull(next);
      assert.equal(info.collation.maxLength, maxLength);
      assert.isTrue(info.collation.isUtf8());
      assert.equal(info.database, 'other');
      assert.equal(info.threadId, 42);
      assert.deepEqual(info.closed, []);
      assert.isUndefined(parser.result.rejected);
      assert.isDefined(parser.result.resolved);
    }
  });

  test('all changes are read before the connection is closed for a charset that is not UTF-8', async () => {
    for (const changes of [
      [variable('character_set_client', 'latin1'), schema('other'), variable('connection_id', '42')],
      [schema('other'), variable('connection_id', '42'), variable('character_set_client', 'latin1')],
      [variable('connection_id', '42'), variable('character_set_client', 'latin1'), schema('other')]
    ]) {
      const parser = newParser();
      const info = newInfo();
      const next = await read(parser, info, okPacket(...changes));
      assert.isNull(next);
      assert.equal(info.database, 'other');
      assert.equal(info.threadId, 42);
      assert.equal(info.collation.charset, 'latin1');
      assert.isNull(parser.onPacketReceive);

      const err = parser.result.rejected;
      assert.isDefined(err);
      assert.equal(err.errno, Errors.client.ER_UNSUPPORTED_CHARSET);
      assert.equal(err.code, 'ER_UNSUPPORTED_CHARSET');
      assert.equal(err.sqlState, '08S01');
      assert.isTrue(err.fatal);
      assert.include(err.message, "Session charset has been set to 'latin1'");
      assert.deepEqual(info.closed, [err]);
      assert.isUndefined(parser.result.resolved);
    }
  });

  test('unknown charset closes the connection', async () => {
    const parser = newParser();
    const info = newInfo();
    await read(parser, info, okPacket(variable('character_set_client', 'unknown_cs'), schema('other')));
    assert.equal(info.database, 'other');
    assert.equal(parser.result.rejected.errno, Errors.client.ER_UNSUPPORTED_CHARSET);
    assert.include(parser.result.rejected.message, "Session charset has been set to 'unknown'");
    assert.lengthOf(info.closed, 1);
  });

  test('charset announced twice: the last one is the charset of the session', async () => {
    const parser = newParser();
    const info = newInfo();
    await read(
      parser,
      info,
      okPacket(variable('character_set_client', 'latin1'), variable('character_set_client', 'utf8mb4'))
    );
    assert.equal(info.collation.maxLength, 4);
    assert.deepEqual(info.closed, []);
    assert.isUndefined(parser.result.rejected);
  });

  test('redirection is asked once all changes are read', async () => {
    const url = 'mariadb://other:3306';
    for (const changes of [
      [variable('redirect_url', url), schema('other'), variable('connection_id', '42')],
      [schema('other'), variable('connection_id', '42'), variable('redirect_url', url)]
    ]) {
      const parser = newParser();
      const info = newInfo();
      await read(parser, info, okPacket(...changes));
      assert.deepEqual(info.redirected, [{ url, database: 'other', threadId: 42 }]);
      assert.deepEqual(info.closed, []);
      assert.isDefined(parser.result.resolved);
    }
  });

  test('no redirection when the connection is closed for a charset that is not UTF-8', async () => {
    const url = 'mariadb://other:3306';
    for (const changes of [
      [variable('redirect_url', url), variable('character_set_client', 'latin1')],
      [variable('character_set_client', 'latin1'), variable('redirect_url', url)]
    ]) {
      const parser = newParser();
      const info = newInfo();
      await read(parser, info, okPacket(...changes));
      assert.deepEqual(info.redirected, []);
      assert.lengthOf(info.closed, 1);
      assert.equal(parser.result.rejected.errno, Errors.client.ER_UNSUPPORTED_CHARSET);
      assert.isUndefined(parser.result.resolved);
    }
  });

  test('empty redirection url is not a redirection', async () => {
    const parser = newParser();
    const info = newInfo();
    await read(parser, info, okPacket(variable('redirect_url', ''), schema('other')));
    assert.deepEqual(info.redirected, []);
    assert.equal(info.database, 'other');
    assert.isDefined(parser.result.resolved);
  });

  test('server not using the charset asked in the handshake: commands before SET NAMES are not refused', async () => {
    const info = newInfo();
    // charset announced by the OK_Packet ending the authentication
    info.collation = Collations.fromCharset('latin1');
    let parser = newParser();
    await read(parser, info, okPacket(variable('autocommit', 'ON'), schema('other')));
    assert.equal(info.database, 'other');
    assert.deepEqual(info.closed, []);
    assert.isDefined(parser.result.resolved);

    // SET NAMES utf8mb4
    parser = newParser();
    await read(parser, info, okPacket(variable('character_set_client', 'utf8mb4')));
    assert.isTrue(info.collation.isUtf8());
    assert.deepEqual(info.closed, []);
    assert.isDefined(parser.result.resolved);

    parser = newParser();
    await read(parser, info, okPacket(variable('character_set_client', 'latin1')));
    assert.lengthOf(info.closed, 1);
    assert.equal(parser.result.rejected.errno, Errors.client.ER_UNSUPPORTED_CHARSET);
  });

  test('other changes without charset', async () => {
    const parser = newParser();
    const info = newInfo();
    await read(parser, info, okPacket(schema('other'), variable('autocommit', 'ON')));
    assert.equal(info.database, 'other');
    assert.equal(info.collation, Collations.fromIndex(224));
    assert.deepEqual(info.closed, []);
    assert.isDefined(parser.result.resolved);
  });
});
