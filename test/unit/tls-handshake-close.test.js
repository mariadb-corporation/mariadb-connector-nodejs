//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import net from 'node:net';

import mariadb from '../../promise.js';

// When the connection fails during the TLS handshake, fatalError() used to remove every listener
// from the TLS socket before destroying it. A TLS socket reports the failure of the connection it
// wraps on the next tick, so that error had no listener left and ended the process (#372).

const packet = (payload) => {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  return Buffer.concat([header, payload]);
};

// initial handshake of a server offering TLS
const initialHandshake = () => {
  const fixed = Buffer.alloc(31);
  fixed.writeUInt32LE(1, 0); // thread id
  fixed.fill(0x61, 4, 12); // seed, first part
  fixed.writeUInt16LE(0x0200 | 0x0800 | 0xf7ff, 13); // capabilities, low 16 bits, with CLIENT_SSL
  fixed[15] = 45; // collation
  fixed.writeUInt16LE(0x0002, 16); // status
  fixed.writeUInt16LE(0x81ff, 18); // capabilities, high 16 bits
  fixed[20] = 21; // seed length
  return packet(
    Buffer.concat([
      Buffer.from([0x0a]),
      Buffer.from('11.4.1-MariaDB\0'),
      fixed,
      Buffer.alloc(12, 0x62), // seed, second part
      Buffer.from([0x00]),
      Buffer.from('mysql_native_password\0')
    ])
  );
};

const nextTicks = () => new Promise((resolve) => setTimeout(resolve, 100));

// runs fn while recording uncaught exceptions instead of letting them end the process
const uncaughtDuring = async (fn) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    await fn();
    await nextTicks();
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
  return uncaught;
};

describe('a connection failing during the TLS handshake', () => {
  test('the server closing after the SSLRequest rejects the connection without an uncaught error', async () => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.write(initialHandshake());
      socket.once('data', () => socket.end());
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    let rejection = null;
    const uncaught = await uncaughtDuring(async () => {
      try {
        await mariadb.createConnection({
          host: '127.0.0.1',
          port: server.address().port,
          user: 'root',
          ssl: { rejectUnauthorized: false }
        });
      } catch (err) {
        rejection = err;
      }
    });
    server.close();

    assert.isNotNull(rejection, 'the connection must be rejected');
    assert.deepEqual(
      uncaught.map((err) => err.code),
      []
    );
  });

  test('a failed SSLRequest write rejects the connection without an uncaught error', async () => {
    const socket = new net.Socket();
    socket._read = () => {};
    socket._write = (chunk, encoding, done) => {
      process.nextTick(done, Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET', syscall: 'write' }));
    };

    let rejection = null;
    const uncaught = await uncaughtDuring(async () => {
      const connecting = mariadb
        .createConnection({ stream: () => socket, user: 'root', ssl: { rejectUnauthorized: false } })
        .catch((err) => (rejection = err));
      socket.emit('connect');
      socket.emit('data', initialHandshake());
      await connecting;
    });

    assert.isNotNull(rejection, 'the connection must be rejected');
    assert.deepEqual(
      uncaught.map((err) => err.code),
      []
    );
  });
});
