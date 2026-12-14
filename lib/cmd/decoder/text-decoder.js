//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import * as FieldType from '../../const/field-type.js';
import * as Errors from '../../misc/errors.js';

// Maximum length (in characters) of a server-sent numeric string the driver will parse into a
// BigInt. Comfortably above any legitimate encoding (BIGINT is <= 20 digits), while small enough
// that the O(n^2) cost of accumulating the value stays negligible. Longer values are refused so an
// attacker-controlled text column can't be turned into a CPU-exhaustion vector.
const MAX_NUMERIC_STRING_LENGTH = 1024;

export function parser(col, opts) {
  // Fast path: For most types, we can directly return the default parser
  // This avoids the cost of the switch statement for common types
  const defaultParser = DEFAULT_PARSER_TYPE[col.columnType];
  if (defaultParser) return defaultParser;

  // Parser depending on column info
  switch (col.columnType) {
    case FieldType.DECIMAL:
    case FieldType.NEWDECIMAL:
      // string when not asked as a number: decided here once, not for each row
      if (opts.decimalAsNumber === false || !(opts.decimalAsNumber || opts.supportBigNumbers)) {
        return readDecimalStringLengthCoded;
      }
      return col.scale === 0 ? readDecimalAsIntLengthCoded : readDecimalLengthCoded;

    case FieldType.BIGINT:
      if (opts.bigIntAsNumber || opts.supportBigNumbers) return readBigIntAsNumberLengthCoded;
      return readBigIntLengthCoded;

    case FieldType.DATE:
      if (opts.dateStrings) return readAsciiStringLengthEncoded;
      return opts.utcDates ? readDateUtc : readDate;

    case FieldType.DATETIME:
    case FieldType.TIMESTAMP:
      if (opts.dateStrings) return readAsciiStringLengthEncoded;
      return opts.utcDates ? readTimestampUtc : readTimestamp;

    case FieldType.GEOMETRY:
      const defaultVal = col.__getDefaultGeomVal();
      return function (packet, opts, throwUnexpectedError) {
        return packet.readGeometry(defaultVal);
      };

    case FieldType.BIT:
      if (col.columnLength === 1 && opts.bitOneIsBoolean) {
        return readBitAsBoolean;
      }
      return readBufferLengthEncoded;

    case FieldType.JSON:
      return opts.jsonStrings ? readStringLengthEncoded : readJson;

    default:
      if (col.isDataTypeFormatJson() && opts.autoJsonMap) {
        return readJson;
      }
      if (col.collation.index === 63) {
        return readBufferLengthEncoded;
      }
      if (col.isSet()) {
        return opts.setAsString ? readStringLengthEncoded : readSet;
      }
      return readStringLengthEncoded;
  }
}

/**
 * Set the methods a typeCast function can call on a column (column.string(), ...).
 * Done once for a result-set: methods read the packet of the current row from the context.
 *
 * @param {Object} column - column definition
 * @param {{packet: Packet}} context - context, with the packet of the current row
 * @param {Object} opts - options
 */
export function castWrapper(column, context, opts) {
  column.string = () => context.packet.readStringLengthEncoded();
  column.buffer = () => context.packet.readBufferLengthEncoded();
  column.float = () => context.packet.readFloatLengthCoded();
  column.tiny = column.short = column.int = () => context.packet.readIntLengthEncoded();
  column.long = () => context.packet.readBigIntLengthEncoded();
  column.decimal = () => context.packet.readDecimalLengthEncoded();
  column.date = () => (opts.utcDates ? context.packet.readDateUtc() : context.packet.readDate(opts));
  column.datetime = () => (opts.utcDates ? context.packet.readDateTimeUtc() : context.packet.readDateTime());
  column.geometry = () => context.packet.readGeometry(column.__getDefaultGeomVal());
}

const readIntLengthEncoded = (packet, opts, throwUnexpectedError) => packet.readIntLengthEncoded();
const readStringLengthEncoded = (packet, opts, throwUnexpectedError) => packet.readStringLengthEncoded();
const readFloatLengthCoded = (packet, opts, throwUnexpectedError) => packet.readFloatLengthCoded();
const readBigIntLengthCoded = (packet, opts, throwUnexpectedError) => packet.readBigIntLengthEncoded();
const readAsciiStringLengthEncoded = (packet, opts, throwUnexpectedError) => packet.readAsciiStringLengthEncoded();
const readBitAsBoolean = (packet, opts, throwUnexpectedError) => {
  const val = packet.readBufferLengthEncoded();
  return val == null ? null : val[0] === 1;
};
const readBufferLengthEncoded = (packet, opts, throwUnexpectedError) => packet.readBufferLengthEncoded();

const readJson = (packet, opts, throwUnexpectedError) => {
  const jsonStr = packet.readStringLengthEncoded();
  if (jsonStr === null) return null;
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

const readSet = (packet, opts, throwUnexpectedError) => {
  const string = packet.readStringLengthEncoded();
  return string == null ? null : string === '' ? [] : string.split(',');
};

// DATE, DATETIME and TIMESTAMP: a Date in the timezone of Node.js, or in UTC with option utcDates.
// The reader is chosen once for a column: nothing is checked for each value
const readDate = (packet, opts, throwUnexpectedError) => packet.readDate();
const readDateUtc = (packet, opts, throwUnexpectedError) => packet.readDateUtc();
const readTimestamp = (packet, opts, throwUnexpectedError) => packet.readDateTime();
const readTimestampUtc = (packet, opts, throwUnexpectedError) => packet.readDateTimeUtc();

// Initialize the DEFAULT_PARSER_TYPE array with frequently used types
// Use a typed array for performance when accessing elements
const DEFAULT_PARSER_TYPE = new Array(256);
DEFAULT_PARSER_TYPE[FieldType.TINY] = readIntLengthEncoded;
DEFAULT_PARSER_TYPE[FieldType.SHORT] = readIntLengthEncoded;
DEFAULT_PARSER_TYPE[FieldType.INT] = readIntLengthEncoded;
DEFAULT_PARSER_TYPE[FieldType.INT24] = readIntLengthEncoded;
DEFAULT_PARSER_TYPE[FieldType.YEAR] = readIntLengthEncoded;
DEFAULT_PARSER_TYPE[FieldType.FLOAT] = readFloatLengthCoded;
DEFAULT_PARSER_TYPE[FieldType.DOUBLE] = readFloatLengthCoded;
DEFAULT_PARSER_TYPE[FieldType.TIME] = readAsciiStringLengthEncoded;

const readBigIntAsNumberLengthCoded = (packet, opts, throwUnexpectedError) => {
  const len = packet.readUnsignedLength();
  if (len === null) return null;

  // Fast path for small integers
  if (len < 16) {
    const val = packet._atoi(len);
    // We know we're here because either bigIntAsNumber or supportBigNumbers is true
    if (opts.supportBigNumbers && opts.bigNumberStrings) {
      return `${val}`;
    }
    return val;
  }

  if (len > MAX_NUMERIC_STRING_LENGTH) {
    packet.skip(len); // consume the oversized field so the protocol stream stays in sync
    return throwUnexpectedError(
      `numeric value length (${len}) exceeds maximum of ${MAX_NUMERIC_STRING_LENGTH} characters - refusing to parse`,
      false,
      null,
      '42000',
      Errors.client.ER_PARSING_PRECISION
    );
  }

  // 16 digits or more. More than 16 digits cannot be a safe integer, unless they begin with 0 (ZEROFILL).
  // Else the value is read as a number, that is exact when it is a safe integer: no BigInt nor string is needed.
  const begin = packet.pos;
  const first = packet.buf[begin];
  if (first === 48 || len < (first === 45 ? 18 : 17)) {
    const numVal = packet._atoi(len);
    if (Number.isSafeInteger(numVal)) {
      return opts.supportBigNumbers && opts.bigNumberStrings ? `${numVal}` : numVal;
    }
    packet.pos = begin;
  }

  // not a safe integer
  if (opts.bigIntAsNumber && opts.checkNumberRange) {
    return throwUnexpectedError(
      `value ${packet.readIntegerStringFromLen(len)} can't safely be converted to number`,
      false,
      null,
      '42000',
      Errors.client.ER_PARSING_PRECISION
    );
  }
  // the exact value is the string sent by the server, no BigInt is needed to get it
  if (opts.supportBigNumbers) return packet.readIntegerStringFromLen(len);
  return Number(packet.readBigIntFromLen(len));
};

const readDecimalStringLengthCoded = (packet, opts, throwUnexpectedError) => packet.readDecimalLengthEncoded();

const readDecimalAsIntLengthCoded = (packet, opts, throwUnexpectedError) => {
  const valDec = packet.readDecimalLengthEncoded();
  if (valDec === null) return null;

  // Convert once
  const numValue = Number(valDec);

  // Check number range if required
  if (opts.decimalAsNumber && opts.checkNumberRange && !Number.isSafeInteger(numValue)) {
    return throwUnexpectedError(
      `value ${valDec} can't safely be converted to number`,
      false,
      null,
      '42000',
      Errors.client.ER_PARSING_PRECISION
    );
  }

  // Return string representation for big numbers if needed
  if (opts.supportBigNumbers && (opts.bigNumberStrings || !Number.isSafeInteger(numValue))) {
    return valDec;
  }

  return numValue;
};

const readDecimalLengthCoded = (packet, opts, throwUnexpectedError) => {
  const valDec = packet.readDecimalLengthEncoded();
  if (valDec === null) return null;

  const numberValue = Number(valDec);

  // Handle big numbers specifically
  if (
    opts.supportBigNumbers &&
    (opts.bigNumberStrings || (Number.isInteger(numberValue) && !Number.isSafeInteger(numberValue)))
  ) {
    return valDec;
  }

  return numberValue;
};
