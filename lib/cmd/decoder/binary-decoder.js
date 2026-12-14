//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as FieldType from '../../const/field-type.js';
import * as Errors from '../../misc/errors.js';

/**
 * Position the packet on the first value of a binary row and return the offset of the row's
 * NULL bitmap in the packet buffer. The bitmap is read in place by the value readers: a Buffer
 * view per row was the largest allocation of a large result set.
 *
 * @param packet  row packet, on the 0x00 header
 * @param columns result set columns
 * @returns {number} offset of the NULL bitmap in packet.buf
 */
export function newRow(packet, columns) {
  packet.skip(1); // skip 0x00 header.
  const nullBitmapPos = packet.pos;
  packet.pos += (columns.length + 9) >> 3;
  return nullBitmapPos;
}

/** NULL bit of a column: the two first bits of the bitmap are reserved */
const isNull = (packet, nullBitmapPos, index) =>
  (packet.buf[nullBitmapPos + ((index + 2) >> 3)] & (1 << ((index + 2) & 7))) !== 0;

const BINARY_FIXED_WIDTH_TYPES = new Set([
  FieldType.TINY,
  FieldType.SHORT,
  FieldType.YEAR,
  FieldType.INT24,
  FieldType.INT,
  FieldType.BIGINT,
  FieldType.FLOAT,
  FieldType.DOUBLE,
  FieldType.DATE,
  FieldType.DATETIME,
  FieldType.TIMESTAMP,
  FieldType.TIME
]);

const DATE_AS_STRING = { dateStrings: true };

const readFixedWidthAsString = (column, packet) => {
  switch (column.columnType) {
    case FieldType.TINY:
      return String(column.signed() ? packet.readInt8() : packet.readUInt8());

    case FieldType.YEAR:
    case FieldType.SHORT:
      return String(column.signed() ? packet.readInt16() : packet.readUInt16());

    case FieldType.INT24: {
      const val = column.signed() ? packet.readInt24() : packet.readUInt24();
      packet.skip(1); // MEDIUMINT is encoded on 4 bytes in exchanges !
      return String(val);
    }

    case FieldType.INT:
      return String(column.signed() ? packet.readInt32() : packet.readUInt32());

    case FieldType.BIGINT:
      return (column.signed() ? packet.readBigInt64() : packet.readBigUInt64()).toString();

    case FieldType.FLOAT:
      return String(packet.readFloat());

    case FieldType.DOUBLE:
      return String(packet.readDouble());

    case FieldType.DATE:
      return packet.readBinaryDate(DATE_AS_STRING);

    case FieldType.DATETIME:
    case FieldType.TIMESTAMP:
      return packet.readBinaryDateTimeAsString(column.scale);

    default: // FieldType.TIME
      return packet.readBinaryTime();
  }
};

/**
 * Set the methods a typeCast function can call on a column (column.string(), ...).
 * Done once for a result-set: methods read the packet and the null bitmap of the current row from the context.
 *
 * @param {Object} column - column definition
 * @param {{packet: Packet, nullBitmap: number}} context - context, with the packet of the current row
 * @param {Object} opts - options
 * @param {number} index - column index
 */
export function castWrapper(column, context, opts, index) {
  const isFixedWidth = BINARY_FIXED_WIDTH_TYPES.has(column.columnType);
  const nullByte = (index + 2) >> 3;
  const nullMask = 1 << ((index + 2) & 7);
  const isNull = () => (context.packet.buf[context.nullBitmap + nullByte] & nullMask) !== 0;

  column.string = () =>
    isNull()
      ? null
      : isFixedWidth
        ? readFixedWidthAsString(column, context.packet)
        : context.packet.readStringLengthEncoded();
  column.buffer = () =>
    isNull()
      ? null
      : isFixedWidth
        ? Buffer.from(readFixedWidthAsString(column, context.packet), 'latin1')
        : context.packet.readBufferLengthEncoded();
  column.float = () =>
    isNull() ? null : column.columnType === FieldType.DOUBLE ? context.packet.readDouble() : context.packet.readFloat();
  column.tiny = () => (isNull() ? null : column.signed() ? context.packet.readInt8() : context.packet.readUInt8());
  column.short = () => (isNull() ? null : column.signed() ? context.packet.readInt16() : context.packet.readUInt16());
  column.int = () => (isNull() ? null : column.signed() ? context.packet.readInt32() : context.packet.readUInt32());
  column.long = () =>
    isNull() ? null : column.signed() ? context.packet.readBigInt64() : context.packet.readBigUInt64();
  column.decimal = () => (isNull() ? null : context.packet.readDecimalLengthEncoded());
  column.date = () =>
    isNull()
      ? null
      : opts.utcDates && !opts.dateStrings
        ? context.packet.readBinaryDateUtc()
        : context.packet.readBinaryDate(opts);
  column.datetime = () =>
    isNull() ? null : opts.utcDates ? context.packet.readBinaryDateTimeUtc() : context.packet.readBinaryDateTime();

  column.geometry = () => {
    const defaultVal = column.__getDefaultGeomVal();
    if (isNull()) {
      return defaultVal;
    }
    return context.packet.readGeometry(defaultVal);
  };
}
export function parser(col, opts) {
  // set reader function read (packet, opts, throwUnexpectedError, nullBitmapPos, index)
  // this permit for a multi-row result-set to avoid resolving type parsing each data.

  // return constant parser (function not depending on column info other than type)
  const defaultParser = col.signed()
    ? DEFAULT_SIGNED_PARSER_TYPE[col.columnType]
    : DEFAULT_UNSIGNED_PARSER_TYPE[col.columnType];
  if (defaultParser) return defaultParser;

  // parser depending on column info
  switch (col.columnType) {
    case FieldType.BIGINT:
      if (col.signed()) {
        return opts.bigIntAsNumber || opts.supportBigNumbers ? readBigintAsIntBinarySigned : readBigintBinarySigned;
      }
      return opts.bigIntAsNumber || opts.supportBigNumbers ? readBigintAsIntBinaryUnsigned : readBigintBinaryUnsigned;

    case FieldType.DATE:
      return opts.utcDates && !opts.dateStrings ? readDateUtcBinary : readDateBinary;

    case FieldType.DATETIME:
    case FieldType.TIMESTAMP:
      if (opts.dateStrings) {
        const scale = col.scale;
        return (packet, opts, throwUnexpectedError, nullBitmap, index) =>
          isNull(packet, nullBitmap, index) ? null : packet.readBinaryDateTimeAsString(scale);
      }
      return opts.utcDates ? readTimestampUtcBinary : readTimestampBinary;

    case FieldType.DECIMAL:
    case FieldType.NEWDECIMAL:
      // string when not asked as a number: decided here once, not for each row
      if (opts.decimalAsNumber === false || !(opts.decimalAsNumber || opts.supportBigNumbers)) {
        return readDecimalStringBinary;
      }
      return col.scale === 0 ? readDecimalAsIntBinary : readDecimalBinary;

    case FieldType.GEOMETRY:
      const defaultVal = col.__getDefaultGeomVal();
      return (packet, opts, throwUnexpectedError, nullBitmap, index) =>
        isNull(packet, nullBitmap, index) ? defaultVal : packet.readGeometry(defaultVal);

    case FieldType.BIT:
      if (col.columnLength === 1 && opts.bitOneIsBoolean) {
        return readBitBinaryBoolean;
      }
      return readBinaryBuffer;
    case FieldType.JSON:
      return opts.jsonStrings ? readStringBinary : readJsonBinary;

    default:
      if (col.isDataTypeFormatJson() && opts.autoJsonMap) {
        return readJsonBinary;
      }
      if (col.collation.index === 63) {
        return readBinaryBuffer;
      }
      if (col.isSet()) {
        return opts.setAsString ? readStringBinary : readBinarySet;
      }
      return readStringBinary;
  }
}

const readTinyBinarySigned = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readInt8();
const readTinyBinaryUnsigned = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readUInt8();
const readShortBinarySigned = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readInt16();
const readShortBinaryUnsigned = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readUInt16();
const readMediumBinarySigned = (packet, opts, throwUnexpectedError, nullBitmap, index) => {
  if (isNull(packet, nullBitmap, index)) return null;
  const result = packet.readInt24();
  packet.skip(1); // MEDIUMINT is encoded on 4 bytes in exchanges !
  return result;
};
const readMediumBinaryUnsigned = (packet, opts, throwUnexpectedError, nullBitmap, index) => {
  if (isNull(packet, nullBitmap, index)) return null;
  const result = packet.readUInt24();
  packet.skip(1); // MEDIUMINT is encoded on 4 bytes in exchanges !
  return result;
};
const readIntBinarySigned = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readInt32();
const readIntBinaryUnsigned = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readUInt32();
const readFloatBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readFloat();
const readDoubleBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readDouble();
const readBigintBinaryUnsigned = function (packet, opts, throwUnexpectedError, nullBitmap, index) {
  if (isNull(packet, nullBitmap, index)) return null;
  return packet.readBigUInt64();
};
const readBigintBinarySigned = function (packet, opts, throwUnexpectedError, nullBitmap, index) {
  if (isNull(packet, nullBitmap, index)) return null;
  return packet.readBigInt64();
};

const readBigintAsIntBinaryUnsigned = function (packet, opts, throwUnexpectedError, nullBitmap, index) {
  if (isNull(packet, nullBitmap, index)) return null;
  // value is read as 2 integers of 32 bits: below 2^53, it is a safe integer that needs no BigInt
  const lo = packet.readUInt32();
  const hi = packet.readUInt32();
  if (hi < 0x200000) {
    const num = hi * 0x100000000 + lo;
    return opts.supportBigNumbers && opts.bigNumberStrings ? String(num) : num;
  }
  packet.pos -= 8;
  const val = packet.readBigUInt64();
  if (opts.bigIntAsNumber && opts.checkNumberRange && !Number.isSafeInteger(Number(val))) {
    return throwUnexpectedError(
      `value ${val} can't safely be converted to number`,
      false,
      null,
      '42000',
      Errors.client.ER_PARSING_PRECISION
    );
  }
  if (opts.supportBigNumbers && (opts.bigNumberStrings || !Number.isSafeInteger(Number(val)))) {
    return val.toString();
  }
  return Number(val);
};

const readBigintAsIntBinarySigned = function (packet, opts, throwUnexpectedError, nullBitmap, index) {
  if (isNull(packet, nullBitmap, index)) return null;
  // value is read as 2 integers of 32 bits: between -2^53 and 2^53, it is a safe integer that needs no BigInt.
  // (-2^53 itself is not safe: a high part of -0x200000 is left to the BigInt implementation)
  const lo = packet.readUInt32();
  const hi = packet.readInt32();
  if (hi < 0x200000 && hi > -0x200000) {
    const num = hi * 0x100000000 + lo;
    return opts.supportBigNumbers && opts.bigNumberStrings ? String(num) : num;
  }
  packet.pos -= 8;
  const val = packet.readBigInt64();
  if (opts.bigIntAsNumber && opts.checkNumberRange && !Number.isSafeInteger(Number(val))) {
    return throwUnexpectedError(
      `value ${val} can't safely be converted to number`,
      false,
      null,
      '42000',
      Errors.client.ER_PARSING_PRECISION
    );
  }
  if (opts.supportBigNumbers && (opts.bigNumberStrings || !Number.isSafeInteger(Number(val)))) {
    return val.toString();
  }
  return Number(val);
};

const readDateBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBinaryDate(opts);
const readDateUtcBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBinaryDateUtc();
const readTimestampBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBinaryDateTime();
const readTimestampUtcBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBinaryDateTimeUtc();
const readTimeBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBinaryTime();
const readDecimalStringBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readDecimalLengthEncoded();
const readDecimalAsIntBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) => {
  // checkNumberRange additional check is only done when
  // the resulting value is an integer
  if (isNull(packet, nullBitmap, index)) return null;
  const valDec = packet.readDecimalLengthEncoded();
  if (valDec === null) return null;
  const checkRange = opts.decimalAsNumber && opts.checkNumberRange;
  // string whatever the value: no conversion when the range is not checked
  if (!checkRange && opts.supportBigNumbers && opts.bigNumberStrings) return valDec;

  // Convert once
  const numValue = Number(valDec);
  if (checkRange && !Number.isSafeInteger(numValue)) {
    return throwUnexpectedError(
      `value ${valDec} can't safely be converted to number`,
      false,
      null,
      '42000',
      Errors.client.ER_PARSING_PRECISION
    );
  }
  if (opts.supportBigNumbers && (opts.bigNumberStrings || !Number.isSafeInteger(numValue))) {
    return valDec;
  }
  return numValue;
};
const readDecimalBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) => {
  if (isNull(packet, nullBitmap, index)) return null;
  const valDec = packet.readDecimalLengthEncoded();
  if (valDec === null) return null;
  const numberValue = Number(valDec);
  if (
    opts.supportBigNumbers &&
    (opts.bigNumberStrings || (Number.isInteger(numberValue) && !Number.isSafeInteger(numberValue)))
  ) {
    return valDec;
  }
  return numberValue;
};
const readJsonBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) => {
  if (isNull(packet, nullBitmap, index)) return null;
  const jsonStr = packet.readStringLengthEncoded();
  try {
    return JSON.parse(jsonStr);
  } catch (e) {
    return throwUnexpectedError(
      `invalid JSON value: ${e.message}`,
      false,
      null,
      '22032',
      Errors.client.ER_PARSING_JSON
    );
  }
};
const readBitBinaryBoolean = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBufferLengthEncoded()[0] === 1;
const readBinaryBuffer = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readBufferLengthEncoded();
const readBinarySet = (packet, opts, throwUnexpectedError, nullBitmap, index) => {
  if (isNull(packet, nullBitmap, index)) return null;
  const string = packet.readStringLengthEncoded();
  return string == null ? null : string === '' ? [] : string.split(',');
};
const readStringBinary = (packet, opts, throwUnexpectedError, nullBitmap, index) =>
  isNull(packet, nullBitmap, index) ? null : packet.readStringLengthEncoded();

const DEFAULT_SIGNED_PARSER_TYPE = Array(256);
DEFAULT_SIGNED_PARSER_TYPE[FieldType.TINY] = readTinyBinarySigned;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.YEAR] = readShortBinarySigned;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.SHORT] = readShortBinarySigned;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.INT24] = readMediumBinarySigned;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.INT] = readIntBinarySigned;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.FLOAT] = readFloatBinary;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.DOUBLE] = readDoubleBinary;
DEFAULT_SIGNED_PARSER_TYPE[FieldType.TIME] = readTimeBinary;

const DEFAULT_UNSIGNED_PARSER_TYPE = Array(256);
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.TINY] = readTinyBinaryUnsigned;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.YEAR] = readShortBinaryUnsigned;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.SHORT] = readShortBinaryUnsigned;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.INT24] = readMediumBinaryUnsigned;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.INT] = readIntBinaryUnsigned;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.FLOAT] = readFloatBinary;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.DOUBLE] = readDoubleBinary;
DEFAULT_UNSIGNED_PARSER_TYPE[FieldType.TIME] = readTimeBinary;
