//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

const { assert } = require('chai');
const EventEmitter = require('events');
const BatchBulk = require('../../../lib/cmd/batch-bulk');
const PacketOutputStream = require('../../../lib/io/packet-output-stream');
const Collations = require('../../../lib/const/collations');
const FieldType = require('../../../lib/const/field-type');
const Capabilities = require('../../../lib/const/capabilities');

// A COM_STMT_BULK_EXECUTE command has the type of each parameter in its header, then the rows.
// When a command reaches max_allowed_packet, it ends at the last row that fits, and the row that does not is
// carried over to a new command that has the same header.
// Every row that follows must still have the types of that header, or start a command with its own header (CONJS-410).
describe('batch bulk command split when reaching max_allowed_packet', () => {
  const STMT_ID = 7;
  // 2 rows fit in a command, the third one is carried over to the next command
  const MAX_ALLOWED_PACKET = 1024;

  // commands sent for those rows, without their 4 bytes header
  const send = (values) => {
    const opts = Object.assign(new EventEmitter(), {
      collation: Collations.fromCharset('utf8mb4'),
      debug: false,
      maxAllowedPacket: MAX_ALLOWED_PACKET,
      logger: {}
    });
    const info = { threadId: 0, status: 0, clientCapabilities: Capabilities.BULK_UNIT_RESULTS };
    const out = new PacketOutputStream(opts, info);
    const packets = [];
    out.setStream({ writeBuf: (buf) => packets.push(Buffer.from(buf.subarray(4))), flush: () => {} });

    const prepare = { id: STMT_ID, parameterCount: values[0].length };
    const bulk = new BatchBulk(
      () => {},
      () => {},
      opts,
      prepare,
      { sql: 'INSERT INTO t VALUES (?, ?)', opts: {}, values }
    );
    bulk.values = values;
    bulk.sendComStmtBulkExecute(out, opts, info);
    return packets;
  };

  const header = (...types) => {
    const buf = Buffer.alloc(7 + 2 * types.length);
    buf[0] = 0xfa;
    buf.writeInt32LE(STMT_ID, 1);
    buf.writeInt16LE(192, 5); // types are sent + unit results
    types.forEach((type, i) => buf.writeInt16LE(type, 7 + 2 * i));
    return buf;
  };
  const int32 = (val) => {
    const buf = Buffer.alloc(4);
    buf.writeInt32LE(val);
    return buf;
  };
  const double = (val) => {
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(val);
    return buf;
  };

  const VALUE = Buffer.from([0x00]);
  const str = 'a'.repeat(400);
  const strData = Buffer.concat([Buffer.from([0xfc, 0x90, 0x01]), Buffer.from(str)]);
  const intRow = (val) => Buffer.concat([VALUE, int32(val), VALUE, strData]);
  const intHeader = header(FieldType.INT, FieldType.VAR_STRING);

  const assertPackets = (packets, expected) => {
    assert.equal(packets.length, expected.length);
    expected.forEach((parts, i) => {
      assert.isTrue(packets[i].equals(Buffer.concat(parts)), `packet ${i}: ${packets[i].toString('hex')}`);
    });
  };

  it('rows of the same types follow the row carried over', () => {
    const packets = send([1, 2, 3, 4].map((id) => [id, str]));
    assertPackets(packets, [
      [intHeader, intRow(1), intRow(2)],
      [intHeader, intRow(3), intRow(4)]
    ]);
  });

  it('a row of other types that follows the row carried over starts a command with a new header', () => {
    const packets = send([
      [1, str],
      [2, str],
      [3, str],
      [4294967297, str],
      [5, str]
    ]);
    assertPackets(packets, [
      [intHeader, intRow(1), intRow(2)],
      [intHeader, intRow(3)],
      [header(FieldType.DOUBLE, FieldType.VAR_STRING), VALUE, double(4294967297), VALUE, strData],
      [intHeader, intRow(5)]
    ]);
  });

  it('a string that follows the row carried over is not sent under an INT header', () => {
    const packets = send([
      [1, str],
      [2, str],
      [3, str],
      ['7', str]
    ]);
    assertPackets(packets, [
      [intHeader, intRow(1), intRow(2)],
      [intHeader, intRow(3)],
      [header(FieldType.VAR_STRING, FieldType.VAR_STRING), VALUE, Buffer.from([0x01, 0x37]), VALUE, strData]
    ]);
  });
});
