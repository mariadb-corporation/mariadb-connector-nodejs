//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import Execute from '../../../lib/cmd/execute.js';
import PacketOutputStream from '../../../lib/io/packet-output-stream.js';
import Collations from '../../../lib/const/collations.js';

// COM_STMT_EXECUTE has a null bitmap after its 10 bytes header: one bit for each parameter, set when
// the parameter is null, on (number of parameters + 7) / 8 bytes. It is followed by the 'send type' flag.
describe('execute null bitmap', () => {
  // packet sent for those values, without its 4 bytes header
  const send = (values) => {
    const opts = Object.assign(new EventEmitter(), {
      collation: Collations.fromCharset('utf8mb4'),
      debug: false,
      maxAllowedPacket: 16777216,
      logger: {}
    });
    const out = new PacketOutputStream(opts, { threadId: 0, status: 0 });
    const packets = [];
    out.setStream({ writeBuf: (buf) => packets.push(Buffer.from(buf.subarray(4))), flush: () => {} });
    const count = values === undefined ? 0 : values.length;
    const execute = new Execute(
      () => {},
      () => {},
      opts,
      { sql: 'SELECT ?', values, opts: {} },
      { id: 5, parameterCount: count }
    );
    execute.start(out, opts, { threadId: 0, status: 0 });
    return Buffer.concat(packets);
  };

  const bitmap = (values) => {
    const packet = send(values);
    const len = Math.floor((values.length + 7) / 8);
    assert.equal(packet[0], 0x17);
    assert.equal(packet.readInt32LE(1), 5);
    // flag that follows the bitmap
    assert.equal(packet[10 + len], 1, 'send type flag');
    return [...packet.subarray(10, 10 + len)];
  };

  test('no parameter: no bitmap', () => {
    for (const values of [undefined, []]) {
      const packet = send(values);
      assert.isTrue(packet.equals(Buffer.from([0x17, 5, 0, 0, 0, 0, 1, 0, 0, 0, 1])));
    }
  });

  test('up to 8 parameters: one byte', () => {
    assert.deepEqual(bitmap([1]), [0]);
    assert.deepEqual(bitmap([null]), [1]);
    assert.deepEqual(bitmap([undefined]), [1]);
    assert.deepEqual(bitmap([1, null]), [2]);
    assert.deepEqual(bitmap([null, 1, null]), [5]);
    assert.deepEqual(bitmap([1, 2, 3, 4, 5, 6, 7, null]), [0x80]);
    assert.deepEqual(bitmap([null, null, null, null, null, null, null, null]), [0xff]);
    assert.deepEqual(bitmap([1, 2, 3, 4, 5, 6, 7, 8]), [0]);
  });

  test('more than 8 parameters', () => {
    assert.deepEqual(bitmap([1, 2, 3, 4, 5, 6, 7, 8, null]), [0, 1]);
    assert.deepEqual(bitmap([null, 2, 3, 4, 5, 6, 7, 8, 9]), [1, 0]);
    assert.deepEqual(bitmap([1, 2, 3, 4, 5, 6, 7, null, null, 10]), [0x80, 1]);
    assert.deepEqual(bitmap(new Array(16).fill(null)), [0xff, 0xff]);
    assert.deepEqual(bitmap(new Array(17).fill(null)), [0xff, 0xff, 1]);
  });

  test('each parameter has its own bit', () => {
    for (const count of [1, 7, 8, 9, 16, 17, 64, 65, 300]) {
      for (let nullIdx = 0; nullIdx < count; nullIdx++) {
        const values = Array.from({ length: count }, (_, i) => (i === nullIdx ? null : i));
        const expected = new Array(Math.floor((count + 7) / 8)).fill(0);
        expected[nullIdx >> 3] = 1 << (nullIdx & 7);
        assert.deepEqual(bitmap(values), expected, `${count} parameters, null at ${nullIdx}`);
      }
    }
  });

  test('GeoJSON value that cannot be encoded is null', () => {
    assert.deepEqual(bitmap([1, { type: 'Point', coordinates: 'wrong' }, 3]), [2]);
  });
});
