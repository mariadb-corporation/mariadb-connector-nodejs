//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import ColumnDef from '../../../lib/cmd/column-definition.js';
import Packet from '../../../lib/io/packet-node-encoded.js';
import * as FieldType from '../../../lib/const/field-type.js';

// A column reads its names when asked, from the buffer received from the socket. Columns of a prepared statement
// are kept in the cache of the connection: they have a buffer of their own, not to retain the socket ones.
describe.concurrent('column definition own buffer', () => {
  const info = { clientCapabilities: 0n };

  // length is on 1 byte below 251, else 0xfc and 2 bytes
  const lenStr = (str) => {
    const data = Buffer.from(str);
    return data.length < 0xfb
      ? Buffer.concat([Buffer.from([data.length]), data])
      : Buffer.concat([Buffer.from([0xfc, data.length & 0xff, data.length >> 8]), data]);
  };

  const columnBytes = ({ db, table, orgTable, name, orgName }) =>
    Buffer.concat([
      lenStr('def'),
      lenStr(db),
      lenStr(table),
      lenStr(orgTable),
      lenStr(name),
      lenStr(orgName),
      Buffer.from([0x0c, 224, 0, 0x0a, 0, 0, 0, FieldType.VAR_STRING, 0, 0, 0, 0, 0])
    ]);

  const definitions = [
    { db: 'testn', table: 't', orgTable: 'some_table', name: 'alias', orgName: 'col' },
    { db: '', table: '', orgTable: '', name: 'n', orgName: '' },
    { db: 'schéma', table: 'tâble', orgTable: 'tàble', name: '名前', orgName: 'ｃｏｌ' },
    // alias of more than 250 bytes
    { db: 'testn', table: 'a'.repeat(300), orgTable: 't', name: 'é'.repeat(200), orgName: 'c' },
    { db: 'd', table: 't', orgTable: 't', name: 'last', orgName: 'last_col' }
  ];

  // columns read from one buffer, like a chunk received from the socket that contains other data
  const readColumns = (skipName, bigChunk = true) => {
    const parts = [Buffer.alloc(1000, 0x61)];
    const filler = bigChunk ? 2000 : 100;
    const positions = [];
    let pos = 1000;
    for (const def of definitions) {
      const bytes = columnBytes(def);
      positions.push([pos, pos + bytes.length]);
      parts.push(bytes, Buffer.alloc(filler, 0x62));
      pos += bytes.length + filler;
    }
    const chunk = Buffer.concat(parts);
    const packet = new Packet('utf8');
    const columns = positions.map(([start, end]) => new ColumnDef(packet.update(chunk, start, end), info, skipName));
    return { chunk, columns };
  };

  const checkNames = (columns) => {
    for (let i = 0; i < definitions.length; i++) {
      const def = definitions[i];
      const col = columns[i];
      assert.equal(col.db(), def.db, `db ${i}`);
      assert.equal(col.schema(), def.db, `schema ${i}`);
      assert.equal(col.table(), def.table, `table ${i}`);
      assert.equal(col.orgTable(), def.orgTable, `orgTable ${i}`);
      assert.equal(col.name(), def.name, `name ${i}`);
      assert.equal(col.orgName(), def.orgName, `orgName ${i}`);
      assert.equal(col.columnType, FieldType.VAR_STRING);
    }
  };

  for (const skipName of [false, true]) {
    const mode = skipName ? 'name read when asked' : 'name read at once';
    test(`names do not depend on the received buffer anymore (${mode})`, () => {
      const { chunk, columns } = readColumns(skipName);
      checkNames(columns);

      ColumnDef.keepOwnBuffer(columns);
      // what was received is not used anymore
      chunk.fill(0xff);
      checkNames(columns);

      // can be done again, when metadata are changed
      ColumnDef.keepOwnBuffer(columns);
      checkNames(columns);
    });

    test(`names depend on the received buffer when not asked to have their own (${mode})`, () => {
      const { chunk, columns } = readColumns(skipName);
      chunk.fill(0);
      assert.equal(columns[0].db(), '');
      assert.equal(columns[0].orgName(), '');
    });
  }

  test('small received buffer is kept, without copy', () => {
    const { chunk, columns } = readColumns(false, false);
    assert.isBelow(chunk.length, 4096);
    ColumnDef.keepOwnBuffer(columns);
    checkNames(columns);
    // still read from the received buffer
    chunk.fill(0);
    assert.equal(columns[0].db(), '');
    assert.equal(columns[0].orgName(), '');
  });

  test('no column', () => {
    assert.doesNotThrow(() => ColumnDef.keepOwnBuffer([]));
  });
});
