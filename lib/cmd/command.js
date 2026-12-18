//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import EventEmitter from 'node:events';
import * as Errors from '../misc/errors.js';

/**
 * Default command interface.
 */
class Command extends EventEmitter {
  constructor(cmdParam, resolve, reject) {
    super();
    this.cmdParam = cmdParam;
    this.sequenceNo = -1;
    this.compressSequenceNo = -1;
    this.resolve = resolve;
    this.reject = reject;
    this.sending = false;
  }

  displaySql() {
    return null;
  }

  /**
   * Throw an unexpected error.
   * server exchange will still be read to keep the connection in a good state, but the promise will be rejected.
   * The command then ends with this error, which is how a command without promise (streaming) reports it.
   *
   * @param msg message
   * @param fatal is error fatal for connection
   * @param info current server state information
   * @param sqlState error sqlState
   * @param errno error number
   */
  throwUnexpectedError(msg, fatal, info, sqlState, errno) {
    const err = Errors.createError(
      msg,
      errno,
      info,
      sqlState,
      this.opts && this.opts.logParam ? this.displaySql() : this.sql,
      fatal,
      this.cmdParam ? this.cmdParam.stack : null,
      false
    );
    if (this.reject) {
      process.nextTick(this.reject, err);
      this.resolve = null;
      this.reject = null;
      this.successEnd = () => {
        this.onPacketReceive = null;
        this.emit('end', err);
      };
    }
    return err;
  }

  /**
   * Create and throw new Error from error information
   * only first called throwing an error or successfully end will be executed.
   *
   * @param msg message
   * @param fatal is error fatal for connection
   * @param info current server state information
   * @param sqlState error sqlState
   * @param errno error number
   */
  throwNewError(msg, fatal, info, sqlState, errno) {
    this.onPacketReceive = null;
    const err = this.throwUnexpectedError(msg, fatal, info, sqlState, errno);
    this.emit('end');
    return err;
  }

  /**
   * When command cannot be sent due to an error.
   * (this is only on the start command)
   *
   * @param msg error message
   * @param errno error number
   * @param info connection information
   */
  sendCancelled(msg, errno, info) {
    const err = Errors.createError(msg, errno, info, 'HY000', this.opts.logParam ? this.displaySql() : this.sql);
    this.emit('send_end');
    this.throwError(err, info);
  }

  /**
   * Throw Error
   *  only first call throw an error or the successful end will be executed.
   *
   * @param err error to be thrown
   * @param info current server state information
   */
  throwError(err, info) {
    this.onPacketReceive = null;
    if (this.reject) {
      if (this.cmdParam && this.cmdParam.stack) {
        err = Errors.createError(
          err.text ? err.text : err.message,
          err.errno,
          info,
          err.sqlState,
          err.sql,
          err.fatal,
          this.cmdParam.stack,
          false
        );
      }
      this.resolve = null;
      process.nextTick(this.reject, err);
      this.reject = null;
    }
    this.emit('end', err);
  }

  /**
   * Server announces a session charset (character_set_client) that is not UTF-8, after a command like SET NAMES.
   * The connector exchanges in UTF-8 only: the server would not read queries as the connector writes them, so the
   * connection is closed and the command ends with this error.
   *
   * @param info      connection information
   * @returns {null} no packet being expected anymore
   */
  unsupportedCharset(info) {
    const err = Errors.createFatalError(
      `Session charset has been set to '${info.collation ? info.collation.charset : 'unknown'}', ` +
        'connector only supporting utf8: connection is closed',
      Errors.client.ER_UNSUPPORTED_CHARSET,
      info,
      '08S01',
      this.opts && this.opts.logParam ? this.displaySql() : this.sql,
      this.cmdParam ? this.cmdParam.stack : null
    );
    this.onPacketReceive = null;
    info.fatalError(err, true);
    this.throwError(err, info);
    return null;
  }

  /**
   * Successfully end command.
   * only the first call throwing an error or successful end will be executed.
   *
   * @param val return value.
   */
  successEnd(val) {
    this.onPacketReceive = null;
    if (this.resolve) {
      this.reject = null;
      process.nextTick(this.resolve, val);
      this.resolve = null;
    }
    this.emit('end');
  }
}

export default Command;
