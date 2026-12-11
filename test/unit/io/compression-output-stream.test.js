//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import Crypto from 'node:crypto';
import ZLib from 'node:zlib';

import CompressionOutputStream from '../../../lib/io/compression-output-stream.js';

describe.concurrent('compression output stream', () => {
  // compressed packets written to the socket: 3 bytes payload length, sequence, then 3 bytes length of the
  // payload before compression, that is 0 when the payload is not compressed
  const send = (data, events = []) => {
    const written = [];
    const socket = {
      write: (buf) => {
        events.push('write');
        written.push(Buffer.from(buf));
      },
      cork: () => events.push('cork'),
      uncork: () => events.push('uncork')
    };
    const out = new CompressionOutputStream(socket, {}, {});
    const cmd = { compressSequenceNo: -1 };
    for (const part of Array.isArray(data) ? data : [data]) out.writeBuf(part, cmd);
    out.flush(true, cmd);

    const all = Buffer.concat(written);
    const packets = [];
    for (let pos = 0; pos < all.length;) {
      const len = all.readUIntLE(pos, 3);
      packets.push({
        seq: all[pos + 3],
        uncompressedLen: all.readUIntLE(pos + 4, 3),
        payload: all.subarray(pos + 7, pos + 7 + len)
      });
      pos += 7 + len;
    }
    return packets;
  };
  const content = (packets) =>
    Buffer.concat(packets.map((p) => (p.uncompressedLen === 0 ? p.payload : ZLib.inflateSync(p.payload))));

  test('small packet is not compressed', () => {
    const data = Buffer.alloc(1000, 'a');
    const packets = send(data);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].seq, 0);
    assert.equal(packets[0].uncompressedLen, 0);
    assert.deepEqual(packets[0].payload, data);
  });

  test('packet is compressed', () => {
    const data = Buffer.alloc(100000, 'a');
    const packets = send(data);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].uncompressedLen, data.length);
    assert.isTrue(packets[0].payload.length < data.length);
    assert.deepEqual(content(packets), data);
  });

  test('data that compression does not reduce is not compressed', () => {
    const data = Crypto.randomBytes(100000);
    assert.isTrue(ZLib.deflateSync(data).length > data.length);

    const packets = send(data);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].uncompressedLen, 0);
    assert.deepEqual(packets[0].payload, data);
  });

  test('more than 16M of data that compression does not reduce', () => {
    // once compressed, a full packet of such data is longer than the 3 bytes of the header permit
    const data = Crypto.randomBytes(0xffffff + 1000);
    const packets = send(data);
    assert.equal(packets.length, 2);
    assert.deepEqual(
      packets.map((p) => [p.seq, p.uncompressedLen, p.payload.length]),
      [
        [0, 0, 0xffffff],
        [1, 0, 1000]
      ]
    );
    assert.isTrue(content(packets).equals(data));
  });

  test('header and compressed data are sent together', () => {
    // the socket has no delay: without cork, the 7 bytes of the header would be sent alone
    const events = [];
    send(Buffer.alloc(100000, 'a'), events);
    assert.deepEqual(events, ['cork', 'write', 'write', 'uncork']);

    // one write when not compressed
    events.length = 0;
    send(Buffer.alloc(1000, 'a'), events);
    assert.deepEqual(events, ['write']);
  });

  test('Uint8Array that is not a Buffer', () => {
    // a view on a part of an ArrayBuffer: offset and length have to be respected
    const bytes = new Uint8Array(5000).map((v, i) => i % 251);
    const view = bytes.subarray(1000, 4000);
    const packets = send(view);
    assert.isTrue(content(packets).equals(Buffer.from(bytes.slice(1000, 4000))));
  });

  test('data remaining after a full buffer, of nearly the size of a new buffer', () => {
    // the buffer allocated for what remains has to count the 7 bytes of the header: the last bytes were lost
    // when data was 5 or 6 bytes less than the buffer
    const pattern = (len, shift) => {
      const buf = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) buf[i] = 65 + ((i + shift) % 23);
      return buf;
    };
    const first = pattern(0xffffff - 100, 0);
    for (const bufferSize of [2048, 131072, 1048576]) {
      for (const remaining of [bufferSize - 7, bufferSize - 6, bufferSize - 5, bufferSize - 4]) {
        const second = pattern(100 + remaining, 7);
        const packets = send([first, second]);
        assert.equal(packets.length, 2);
        assert.equal(packets[0].uncompressedLen, 0xffffff);
        assert.equal(packets[1].uncompressedLen, remaining, `${remaining} bytes remaining`);
        assert.isTrue(content(packets).equals(Buffer.concat([first, second])), `${remaining} bytes remaining`);
      }
    }
  });

  test('more than 16M of data that compression reduces', () => {
    const data = Buffer.alloc(0xffffff + 1000, 'a');
    const packets = send(data);
    assert.equal(packets.length, 2);
    assert.equal(packets[0].uncompressedLen, 0xffffff);
    assert.equal(packets[1].uncompressedLen, 0);
    assert.isTrue(content(packets).equals(data));
  });
});
