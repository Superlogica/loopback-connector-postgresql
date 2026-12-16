// Copyright IBM Corp. 2013,2016. All Rights Reserved.
// Node module: loopback-connector-postgresql
// This file is licensed under the Artistic License 2.0.
// License text available at https://opensource.org/licenses/Artistic-2.0

/*!
 * PostgreSQL connector for LoopBack
 */
'use strict';
var SG = require('strong-globalize');
var g = SG();
var postgresql = require('pg');
var SqlConnector = require('loopback-connector').SqlConnector;
var ParameterizedSQL = SqlConnector.ParameterizedSQL;
var util = require('util');
var debug = require('debug')('loopback:connector:postgresql');
var debugData = require('debug')('loopback:connector:postgresql:data');
var Promise = require('bluebird');

// Set by the HTTP remoting layer on request supplied objects. Symbol.for keeps
// the marker shared between the backend and this separately installed package;
// symbols cannot be created by JSON/query-string input.
var PUBLIC_QUERY_INPUT = Symbol.for('superlogica.public-query-input');

function containsUntrustedSqlExtension(value, visited) {
  if (!value || typeof value !== 'object') return false;
  visited = visited || new WeakSet();
  if (visited.has(value)) return false;
  visited.add(value);

  var publicInput = value[PUBLIC_QUERY_INPUT];
  if (publicInput) {
    if (publicInput.hasJoin &&
        value.join === publicInput.joinValue &&
        value.join !== undefined && value.join !== null &&
        value.join !== '' && value.join !== false) {
      return true;
    }
    if (publicInput.hasCustomWhere && value.customWHERE === publicInput.customWhereValue) {
      var customWhere = value.customWHERE;
      if (Array.isArray(customWhere)) {
        var untrustedCustomWhereLength = Math.min(publicInput.customWhereLength, customWhere.length);
        for (var index = 0; index < untrustedCustomWhereLength; index++) {
          if (!(customWhere[index] instanceof ParameterizedSQL)) return true;
        }
      } else if (
        customWhere !== undefined &&
        customWhere !== null &&
        !(customWhere instanceof ParameterizedSQL)
      ) {
        return true;
      }
    }
  }

  var keys = Object.keys(value);
  for (var keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    if (containsUntrustedSqlExtension(value[keys[keyIndex]], visited)) return true;
  }
  return false;
}

function rejectUntrustedSqlExtensions(value) {
  if (!containsUntrustedSqlExtension(value)) return;
  var error = new Error('Raw SQL extensions are not allowed in public queries');
  error.statusCode = 400;
  error.code = 'INVALID_SQL_EXTENSION';
  throw error;
}

// A "?" inside a legacy customWHERE/join string is literal text (search term,
// jsonb operator), never a placeholder. It is swapped for NUL while statements
// are merged, so ParameterizedSQL does not count it, and restored before the
// query is sent. PostgreSQL rejects NUL in query text, so a leak fails loudly.
var LITERAL_PLACEHOLDER = '\u0000';
var CUSTOM_SQL_MODES = ['allow', 'warn', 'reject'];

function protectLiteralPlaceholders(sql) {
  return sql.split(ParameterizedSQL.PLACEHOLDER).join(LITERAL_PLACEHOLDER);
}

function restoreLiteralPlaceholders(sql) {
  if (typeof sql !== 'string') return sql;
  return sql.split(LITERAL_PLACEHOLDER).join(ParameterizedSQL.PLACEHOLDER);
}

/**
 *
 * Initialize the PostgreSQL connector against the given data source
 *
 * @param {DataSource} dataSource The loopback-datasource-juggler dataSource
 * @callback {Function} [callback] The callback function
 * @param {String|Error} err The error string or object
 * @header PostgreSQL.initialize(dataSource, [callback])
 */
exports.initialize = function initializeDataSource(dataSource, callback) {
  if (!postgresql) {
    return;
  }

  var dbSettings = dataSource.settings || {};
  dbSettings.host = dbSettings.host || dbSettings.hostname || 'localhost';
  dbSettings.user = dbSettings.user || dbSettings.username;

  dataSource.connector = new PostgreSQL(postgresql, dbSettings);
  dataSource.connector.dataSource = dataSource;

  if (callback) {
    if (dbSettings.lazyConnect) {
      process.nextTick(function() {
        callback();
      });
    } else {
      dataSource.connecting = true;
      dataSource.connector.connect(callback);
    }
  }
};

/**
 * PostgreSQL connector constructor
 *
 * @param {PostgreSQL} postgresql PostgreSQL node.js binding
 * @options {Object} settings An object for the data source settings.
 * See [node-postgres documentation](https://github.com/brianc/node-postgres/wiki/Client#parameters).
 * @property {String} url URL to the database, such as 'postgres://test:mypassword@localhost:5432/devdb'.
 * Other parameters can be defined as query string of the url
 * @property {String} hostname The host name or ip address of the PostgreSQL DB server
 * @property {Number} port The port number of the PostgreSQL DB Server
 * @property {String} user The user name
 * @property {String} password The password
 * @property {String} database The database name
 * @property {Boolean} ssl Whether to try SSL/TLS to connect to server
 *
 * @constructor
 */
function PostgreSQL(postgresql, settings) {
  // this.name = 'postgresql';
  // this._models = {};
  // this.settings = settings;
  this.constructor.super_.call(this, 'postgresql', settings);
  this.clientConfig = settings;
  if (settings.url) {
    // pg-pool doesn't handle string config correctly
    this.clientConfig.connectionString = settings.url;
  }
  this.clientConfig.Promise = Promise;
  this.pg = new postgresql.Pool(this.clientConfig);

  this.settings = settings;
  debug('Settings %j', settings);
}

// Inherit from loopback-datasource-juggler BaseSQL
util.inherits(PostgreSQL, SqlConnector);

// Same class the connector checks with instanceof in customWHERE/join.
exports.ParameterizedSQL = ParameterizedSQL;

PostgreSQL.prototype.getDefaultSchemaName = function() {
  return 'public';
};

/**
 * Connect to PostgreSQL
 * @callback {Function} [callback] The callback after the connection is established
 */
PostgreSQL.prototype.connect = function(callback) {
  var self = this;
  self.pg.connect(function(err, client, done) {
    self.client = client;
    process.nextTick(done);
    callback && callback(err, client);
  });
};

/**
 * Execute the sql statement
 *
 * @param {String} sql The SQL statement
 * @param {String[]} params The parameter values for the SQL statement
 * @param {Object} [options] Options object
 * @callback {Function} [callback] The callback after the SQL statement is executed
 * @param {String|Error} err The error string or object
 * @param {Object[]) data The result from the SQL
 */
// Also covers SQL built from buildWhere outside parameterize() and literals
// that app code moved from that SQL into params. Runs before the `execute`
// observers, so they see the real text.
PostgreSQL.prototype.execute = function(sql, params) {
  var args = Array.prototype.slice.call(arguments);
  args[0] = restoreLiteralPlaceholders(sql);
  if (Array.isArray(params)) args[1] = params.map(restoreLiteralPlaceholders);
  return SqlConnector.prototype.execute.apply(this, args);
};

PostgreSQL.prototype.executeSQL = function(sql, params, options, callback) {
  var self = this;

  if (params && params.length > 0) {
    debug('SQL: %s\nParameters: %j', sql, params);
  } else {
    debug('SQL: %s', sql);
  }

  function executeWithConnection(connection, done) {
    connection.query(sql, params, function(err, data) {
      // if(err) console.error(err);
      if (err) debug(err);
      if (data) debugData('%j', data);
      if (done) {
        process.nextTick(function() {
          // Release the connection in next tick
          done(err);
        });
      }
      var result = null;
      if (data) {
        switch (data.command) {
          case 'DELETE':
          case 'UPDATE':
            result = {affectedRows: data.rowCount, count: data.rowCount};
            break;
          default:
            result = data.rows;
        }
      }
      callback(err ? err : null, result);
    });
  }

  function checkUnaccent(connection, cb) {
    var _test = 'select unaccent(\'test\')';
    connection.query(_test, null, cb);
  }

  var transaction = options.transaction;
  if (transaction && transaction.connector === this) {
    if (!transaction.connection) {
      return process.nextTick(function() {
        callback(new Error(g.f('Connection does not exist')));
      });
    }
    if (transaction.txId !== transaction.connection.txId) {
      return process.nextTick(function() {
        callback(new Error(g.f('Transaction is not active')));
      });
    }
    debug('Execute SQL within a transaction');
    // Do not release the connection
    executeWithConnection(transaction.connection, null);
  } else {
    self.pg.connect(function(err, connection, done) {
      if (err) return callback(err);
      if (options.unaccent && options.queryType) {
        checkUnaccent(connection, function (err, data) {
          if (err) {
            if (err.code == 42883) console.log('No unaccent function enabled on PG schema. Enable to ignore accentuation.');
            else console.log(err);
          }
          else sql = unaccent(sql, options.queryType);
          executeWithConnection(connection, done);
        });
      }
      else executeWithConnection(connection, done);
    });
  }
};

PostgreSQL.prototype.buildInsertReturning = function(model, data, options) {
  var idColumnNames = [];
  var idNames = this.idNames(model);
  for (var i = 0, n = idNames.length; i < n; i++) {
    idColumnNames.push(this.columnEscaped(model, idNames[i]));
  }
  return 'RETURNING ' + idColumnNames.join(',');
};

PostgreSQL.prototype.buildInsertDefaultValues = function(model, data, options) {
  return 'DEFAULT VALUES';
};

// FIXME: [rfeng] The native implementation of upsert only works with
// postgresql 9.1 or later as it requres writable CTE
// See https://github.com/strongloop/loopback-connector-postgresql/issues/27
/**
 * Update if the model instance exists with the same id or create a new instance
 *
 * @param {String} model The model name
 * @param {Object} data The model instance data
 * @callback {Function} [callback] The callback function
 * @param {String|Error} err The error string or object
 * @param {Object} The updated model instance
 */
/*
 PostgreSQL.prototype.updateOrCreate = function (model, data, callback) {
 var self = this;
 data = self.mapToDB(model, data);
 var props = self._categorizeProperties(model, data);
 var idColumns = props.ids.map(function(key) {
 return self.columnEscaped(model, key); }
 );
 var nonIdsInData = props.nonIdsInData;
 var query = [];
 query.push('WITH update_outcome AS (UPDATE ', self.tableEscaped(model), ' SET ');
 query.push(self.toFields(model, data, false));
 query.push(' WHERE ');
 query.push(idColumns.map(function (key, i) {
 return ((i > 0) ? ' AND ' : ' ') + key + '=$' + (nonIdsInData.length + i + 1);
 }).join(','));
 query.push(' RETURNING ', idColumns.join(','), ')');
 query.push(', insert_outcome AS (INSERT INTO ', self.tableEscaped(model), ' ');
 query.push(self.toFields(model, data, true));
 query.push(' WHERE NOT EXISTS (SELECT * FROM update_outcome) RETURNING ', idColumns.join(','), ')');
 query.push(' SELECT * FROM update_outcome UNION ALL SELECT * FROM insert_outcome');
 var queryParams = [];
 nonIdsInData.forEach(function(key) {
 queryParams.push(data[key]);
 });
 props.ids.forEach(function(key) {
 queryParams.push(data[key] || null);
 });
 var idColName = self.idColumn(model);
 self.query(query.join(''), queryParams, function(err, info) {
 if (err) {
 return callback(err);
 }
 var idValue = null;
 if (info && info[0]) {
 idValue = info[0][idColName];
 }
 callback(err, idValue);
 });
 };
 */

PostgreSQL.prototype.fromColumnValue = function(prop, val) {
  if (val == null) {
    return val;
  }
  var type = prop.type && prop.type.name;
  if (prop && type === 'Boolean') {
    if (typeof val === 'boolean') {
      return val;
    } else {
      return (val === 'Y' || val === 'y' || val === 'T' ||
      val === 't' || val === '1');
    }
  } else if (prop && type === 'GeoPoint' || type === 'Point') {
    if (typeof val === 'string') {
      // The point format is (x,y)
      var point = val.split(/[\(\)\s,]+/).filter(Boolean);
      return {
        lat: +point[0],
        lng: +point[1],
      };
    } else if (typeof val === 'object' && val !== null) {
      // Now pg driver converts point to {x: lng, y: lat}
      return {
        lng: val.x,
        lat: val.y,
      };
    } else {
      return val;
    }
  } else {
    return val;
  }
};

/*!
 * Convert to the Database name
 * @param {String} name The name
 * @returns {String} The converted name
 */
PostgreSQL.prototype.dbName = function(name) {
  if (!name) {
    return name;
  }
  // PostgreSQL default to lowercase names
  return name.toLowerCase();
};

function escapeIdentifier(str) {
  var escaped = '"';
  for (var i = 0; i < str.length; i++) {
    var c = str[i];
    if (c === '"') {
      escaped += c + c;
    } else {
      escaped += c;
    }
  }
  escaped += '"';
  return escaped;
}

function escapeLiteral(str) {
  var hasBackslash = false;
  var escaped = '\'';
  for (var i = 0; i < str.length; i++) {
    var c = str[i];
    if (c === '\'') {
      escaped += c + c;
    } else if (c === '\\') {
      escaped += c + c;
      hasBackslash = true;
    } else {
      escaped += c;
    }
  }
  escaped += '\'';
  if (hasBackslash === true) {
    escaped = ' E' + escaped;
  }
  return escaped;
}

function unaccent(sql, queryType) {
  // Check REGEX (~*) & SELECT from query and add unaccent custom query
  if (sql.indexOf("~*") !== -1 && sql.indexOf(queryType) !== -1) {
    // Split from " "
    var _sql = sql.split(" ");
    var regexPos = _sql.indexOf("~*");

    // Split left side from ""
    var _sqlLeft = [];
    var leftType = '\"';
    _sqlLeft = _sql[regexPos-1].split(leftType);

    // Get attr index position
    var _attrPos = -1;
    _sqlLeft.forEach(function (_sp, spIndex) {
        if (new RegExp("^[a-zA-Z0-9\_\-]+$").test(_sp)) _attrPos = spIndex;
    });

    // Convert back leftSide
    _sql[regexPos-1] = '';
    _sqlLeft.forEach(function (_sp, spIndex) {
        if (spIndex === _attrPos) _sql[regexPos-1] = _sql[regexPos-1] + 'unaccent(\"' + _sp + '\")';
        else if (spIndex < _attrPos) _sql[regexPos-1] = _sp + _sql[regexPos-1];
        else _sql[regexPos-1] = _sql[regexPos-1] + _sp;
    });

    // Split right side from ) and convert back rightSide
    var _sqlRight = [];
    var rightType = ")";
    var _parenthesisSplit = _sql[regexPos+1].split(rightType);
    if (_parenthesisSplit.length >= 2) {
      _parenthesisSplit.forEach(function (_sp, spIndex) {
           if (spIndex === 0) _sql[regexPos+1] = 'unaccent(' + _sp + ')';
           else _sql[regexPos+1] = _sql[regexPos+1] + ')';
      });
    }

    var _convSql = '';
    _sql.forEach(function (_str) {
        _convSql = _convSql + ' ' + _str;
    });
    // Merge sql splits
    return _convSql;
  }
  else return sql;
}

/*
 * Check if a value is attempting to use nested json keys
 * @param {String} property The property being queried from where clause
 * @returns {Boolean} True of the property contains dots for nested json
 */
function isNested(property) {
  return property.split('.').length > 1;
}

/*
 * Overwrite the loopback-connector column escape
 * to allow querying nested json keys
 * @param {String} model The model name
 * @param {String} property The property name
 * @returns {String} The escaped column name, or column with nested keys for deep json columns
 */
PostgreSQL.prototype.columnEscaped = function(model, property) {
  if (isNested(property)) {
    // Convert column to PostgreSQL json style query: "model"->>'val'
    var self = this;
    return property
      .split('.')
      .map(function(val, idx) { return (idx === 0 ? self.columnEscaped(model, val) : escapeLiteral(val)); })
      .reduce(function(prev, next, idx, arr) {
        return idx == 0 ? next : idx < arr.length - 1 ? prev + '->' + next : prev + '->>' + next;
      });
  } else {
    return this.escapeName(this.column(model, property));
  }
};

/*!
 * Escape the name for PostgreSQL DB
 * @param {String} name The name
 * @returns {String} The escaped name
 */
PostgreSQL.prototype.escapeName = function(name) {
  if (!name) {
    return name;
  }
  return escapeIdentifier(name);
};

PostgreSQL.prototype.escapeValue = function(value) {
  if (typeof value === 'string') {
    return escapeLiteral(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  // Can't send functions, objects, arrays
  if (typeof value === 'object' || typeof value === 'function') {
    return null;
  }
  return value;
};

PostgreSQL.prototype.tableEscaped = function(model) {
  var schema = this.schema(model) || 'public';
  return this.escapeName(schema) + '.' +
    this.escapeName(this.table(model));
};

function buildLimit(limit, offset) {
  var clause = [];
  if (isNaN(limit)) {
    limit = 0;
  }
  if (isNaN(offset)) {
    offset = 0;
  }
  if (!limit && !offset) {
    return '';
  }
  if (limit) {
    clause.push('LIMIT ' + limit);
  }
  if (offset) {
    clause.push('OFFSET ' + offset);
  }
  return clause.join(' ');
}

PostgreSQL.prototype.applyPagination = function(model, stmt, filter) {
  var limitClause = buildLimit(filter.limit, filter.offset || filter.skip);
  return stmt.merge(limitClause);
};

PostgreSQL.prototype.buildExpression = function(columnName, operator,
    operatorValue, propertyDefinition) {
  switch (operator) {
    case 'like':
      return new ParameterizedSQL(columnName + "::TEXT LIKE ? ESCAPE E'\\\\'",
          [operatorValue]);
    case 'ilike':
      return new ParameterizedSQL(columnName + "::TEXT ILIKE ? ESCAPE E'\\\\'",
          [operatorValue]);
    case 'nlike':
      return new ParameterizedSQL(columnName + "::TEXT NOT LIKE ? ESCAPE E'\\\\'",
          [operatorValue]);
    case 'nilike':
      return new ParameterizedSQL(columnName + "::TEXT NOT ILIKE ? ESCAPE E'\\\\'",
          [operatorValue]);
    case 'regexp':
      if (operatorValue.global)
        g.warn('{{PostgreSQL}} regex syntax does not respect the {{`g`}} flag');

      if (operatorValue.multiline)
        g.warn('{{PostgreSQL}} regex syntax does not respect the {{`m`}} flag');

      var regexOperator = operatorValue.ignoreCase ? ' ~* ?' : ' ~ ?';
      return new ParameterizedSQL(columnName + regexOperator,
          [operatorValue.source]);
    default:
      // invoke the base implementation of `buildExpression`
      return this.invokeSuper('buildExpression', columnName, operator,
          operatorValue, propertyDefinition);
  }
};

/**
 * Disconnect from PostgreSQL
 * @param {Function} [cb] The callback function
 */
PostgreSQL.prototype.disconnect = function disconnect(cb) {
  if (this.pg) {
    debug('Disconnecting from ' + this.settings.hostname);
    var pg = this.pg;
    this.pg = null;
    pg.end();  // This is sync
  }

  if (cb) {
    process.nextTick(cb);
  }
};

PostgreSQL.prototype.ping = function(cb) {
  this.execute('SELECT 1 AS result', [], cb);
};

PostgreSQL.prototype.getInsertedId = function(model, info) {
  var idColName = this.idColumn(model);
  var idValue;
  if (info && info[0]) {
    idValue = info[0][idColName];
  }
  return idValue;
};

/**
 * Build the SQL WHERE clause for the where object
 * @param {string} model Model name
 * @param {object} where An object for the where conditions
 * @returns {ParameterizedSQL} The SQL WHERE clause
 */
PostgreSQL.prototype.buildWhere = function(model, where) {
  var whereClause = this._buildWhere(model, where);
  if (whereClause.sql) {
    whereClause.sql = 'WHERE ' + whereClause.sql;
  }
  return whereClause;
};

/**
 * @private
 * @param model
 * @param where
 * @returns {ParameterizedSQL}
 */
PostgreSQL.prototype._buildWhere = function(model, where) {
  rejectUntrustedSqlExtensions(where);
  var columnValue, sqlExp;
  if (!where) {
    return new ParameterizedSQL('');
  }
  if (typeof where !== 'object' || Array.isArray(where)) {
    debug('Invalid value for where: %j', where);
    return new ParameterizedSQL('');
  }
  var self = this;
  var props = self.getModelDefinition(model).properties;

  var whereStmts = [];
  for (var key in where) {
    var stmt = new ParameterizedSQL('', []);
    // Handle and/or operators
    if (key === 'and' || key === 'or') {
      var branches = [];
      var branchParams = [];
      var clauses = where[key];
      if (Array.isArray(clauses)) {
        for (var i = 0, n = clauses.length; i < n; i++) {
          var stmtForClause = self._buildWhere(model, clauses[i]);
          if (stmtForClause.sql) {
            stmtForClause.sql = '(' + stmtForClause.sql + ')';
            branchParams = branchParams.concat(stmtForClause.params);
            branches.push(stmtForClause.sql);
          }
        }
        stmt.merge({
          sql: branches.join(' ' + key.toUpperCase() + ' '),
          params: branchParams,
        });
        whereStmts.push(stmt);
        continue;
      }
      // The value is not an array, fall back to regular fields
    }
    var p = props[key];

    if (p == null && isNested(key)) {
      // See if we are querying nested json
      p = props[key.split('.')[0]];
    }

    if (p == null) {
      // Unknown property, ignore it
      debug('Unknown property %s is skipped for model %s', key, model);
      continue;
    }
    // eslint-disable one-var
    var expression = where[key];
    var columnName = self.columnEscaped(model, key);
    // eslint-enable one-var
    if (expression === null || expression === undefined) {
      stmt.merge(columnName + ' IS NULL');
    } else if (expression && expression.constructor === Object) {
      var operator = Object.keys(expression)[0];
      // Get the expression without the operator
      expression = expression[operator];
      if (operator === 'inq' || operator === 'nin' || operator === 'between') {
        columnValue = [];
        if (Array.isArray(expression)) {
          // Column value is a list
          for (var j = 0, m = expression.length; j < m; j++) {
            columnValue.push(this.toColumnValue(p, expression[j]));
          }
        } else {
          columnValue.push(this.toColumnValue(p, expression));
        }
        if (operator === 'between') {
          // BETWEEN v1 AND v2
          var v1 = columnValue[0] === undefined ? null : columnValue[0];
          var v2 = columnValue[1] === undefined ? null : columnValue[1];
          columnValue = [v1, v2];
        } else {
          // IN (v1,v2,v3) or NOT IN (v1,v2,v3)
          if (columnValue.length === 0) {
            if (operator === 'inq') {
              columnValue = [null];
            } else {
              // nin () is true
              continue;
            }
          }
        }
      } else if (operator === 'regexp' && expression instanceof RegExp) {
        // do not coerce RegExp based on property definitions
        columnValue = expression;
      } else {
        columnValue = this.toColumnValue(p, expression);
      }
      sqlExp = self.buildExpression(columnName, operator, columnValue, p);
      stmt.merge(sqlExp);
    } else {
      // The expression is the field value, not a condition
      columnValue = self.toColumnValue(p, expression);
      if (columnValue === null) {
        stmt.merge(columnName + ' IS NULL');
      } else {
        if (columnValue instanceof ParameterizedSQL) {
          if (p.type.name === 'GeoPoint')
            stmt.merge(columnName + '~=').merge(columnValue);
          else
            stmt.merge(columnName + '=').merge(columnValue);
        } else {
          stmt.merge({
            sql: columnName + '=?',
            params: [columnValue],
          });
        }
      }
    }
    whereStmts.push(stmt);
  }
  var params = [];
  var sqls = [];
  for (var k = 0, s = whereStmts.length; k < s; k++) {
    sqls.push(whereStmts[k].sql);
    params = params.concat(whereStmts[k].params);
  }
  var whereStmt = new ParameterizedSQL({
    sql: sqls.join(' AND '),
    params: params,
  });

  if (Array.isArray(where.customWHERE)) {
    var customStmt = self._buildCustomSql(model, where.customWHERE, 'customWHERE');
    whereStmt.sql = whereStmt.sql ?
      whereStmt.sql + ' ' + customStmt.sql :
      ' TRUE ' + customStmt.sql;
    whereStmt.params = whereStmt.params.concat(customStmt.params);
  }

  return whereStmt;
};

PostgreSQL.prototype._customSqlMode = function() {
  var mode = this.settings && this.settings.customSqlMode;
  return CUSTOM_SQL_MODES.indexOf(mode) === -1 ? 'allow' : mode;
};

PostgreSQL.prototype._emit = function(event, payload) {
  var ds = this.dataSource;
  if (ds && typeof ds.emit === 'function') ds.emit(event, payload);
};

/**
 * Joins customWHERE/join items with a space. Items may be ParameterizedSQL
 * (params kept in place) or legacy strings, controlled by `customSqlMode`:
 * allow (default), warn (emits `customsql:legacy`) or reject.
 * @private
 * @returns {ParameterizedSQL}
 */
PostgreSQL.prototype._buildCustomSql = function(model, items, source) {
  var stmts = [];
  var legacyCount = 0;
  for (var i = 0, n = items.length; i < n; i++) {
    var item = items[i];
    if (item instanceof ParameterizedSQL) {
      stmts.push(new ParameterizedSQL(item.sql, item.params.slice()));
    } else if (item === null || item === undefined) {
      stmts.push(new ParameterizedSQL(''));
    } else if (typeof item === 'object') {
      throw new TypeError(g.f(
        '%s items must be strings or ParameterizedSQL instances', source));
    } else {
      legacyCount++;
      stmts.push(new ParameterizedSQL(protectLiteralPlaceholders(String(item))));
    }
  }

  if (legacyCount > 0) {
    var mode = this._customSqlMode();
    if (mode === 'reject') {
      var error = new Error(g.f(
        'Raw SQL strings in %s are disabled; use ParameterizedSQL', source));
      error.code = 'LEGACY_CUSTOM_SQL';
      throw error;
    }
    if (mode === 'warn' && !this._muteCustomSqlEvents) {
      this._emit('customsql:legacy', {model: model, source: source, count: legacyCount});
    }
  }

  return ParameterizedSQL.join(stmts, ' ');
};

/**
 * @private
 * @returns {ParameterizedSQL} JOIN fragment placed right after FROM <table>
 */
PostgreSQL.prototype._buildJoin = function(model, join) {
  if (join === undefined || join === null || join === '' || join === false) {
    return new ParameterizedSQL('');
  }
  if (typeof join === 'string') {
    // Legacy: concatenated as is, callers already start it with a space.
    return this._buildCustomSql(model, [join], 'join');
  }
  var stmt = this._buildCustomSql(model, Array.isArray(join) ? join : [join], 'join');
  if (stmt.sql && !/^\s/.test(stmt.sql)) stmt.sql = ' ' + stmt.sql;
  return stmt;
};

PostgreSQL.prototype.parameterize = function(ps) {
  var stmt = SqlConnector.prototype.parameterize.call(this, ps);
  stmt.sql = restoreLiteralPlaceholders(stmt.sql);
  return stmt;
};

/**
 * True when the where object produces a real condition. Unknown properties
 * are skipped by _buildWhere and an empty customWHERE yields only "TRUE".
 * @private
 */
PostgreSQL.prototype._hasWhereCondition = function(model, where) {
  this._muteCustomSqlEvents = (this._muteCustomSqlEvents || 0) + 1;
  var sql;
  try {
    sql = this._buildWhere(model, where).sql.trim();
  } finally {
    this._muteCustomSqlEvents--;
  }
  return sql !== '' && sql.toUpperCase() !== 'TRUE';
};

/**
 * `blockUpdateWithoutWhere`: 'reject' fails UPDATE/DELETE without a condition;
 * true or 'warn' only emits `sql:unbounded-write`. Checked on the where object
 * (not by matching the SQL text, which PRB-1740 removed).
 * @private
 * @returns {Error|null}
 */
PostgreSQL.prototype._checkUnboundedWrite = function(model, where, operation) {
  var flag = this.settings && this.settings.blockUpdateWithoutWhere;
  if (!flag) return null;
  if (this._hasWhereCondition(model, where)) return null;
  if (flag === 'reject') {
    var error = new Error(g.f('%s without WHERE on %s is blocked', operation, model));
    error.code = 'UNBOUNDED_WRITE';
    return error;
  }
  this._emit('sql:unbounded-write', {model: model, operation: operation});
  return null;
};

PostgreSQL.prototype._guardWrite = function(model, where, operation, cb) {
  var error;
  try {
    error = this._checkUnboundedWrite(model, where, operation);
  } catch (err) {
    error = err;
  }
  if (error && cb) {
    process.nextTick(function() {
      cb(error);
    });
  }
  return error;
};

PostgreSQL.prototype.update = function(model, where, data, options, cb) {
  if (typeof options === 'function' && cb === undefined) {
    cb = options;
    options = {};
  }
  if (this._guardWrite(model, where, 'UPDATE', cb)) return;
  return SqlConnector.prototype.update.call(this, model, where, data, options, cb);
};

PostgreSQL.prototype.destroyAll = function(model, where, options, cb) {
  if (typeof options === 'function' && cb === undefined) {
    cb = options;
    options = {};
  }
  if (this._guardWrite(model, where, 'DELETE', cb)) return;
  return SqlConnector.prototype.destroyAll.call(this, model, where, options, cb);
};

/*!
 * Convert property name/value to an escaped DB column value
 * @param {Object} prop Property descriptor
 * @param {*} val Property value
 * @returns {*} The escaped value of DB column
 */
PostgreSQL.prototype.toColumnValue = function(prop, val) {
  if (val == null) {
    // PostgreSQL complains with NULLs in not null columns
    // If we have an autoincrement value, return DEFAULT instead
    if (prop.autoIncrement || prop.id) {
      return new ParameterizedSQL('DEFAULT');
    } else {
      return null;
    }
  }
  if (prop.type === String) {
    return String(val);
  }
  if (prop.type === Number) {
    if (isNaN(val)) {
      // Map NaN to NULL
      return val;
    }
    return val;
  }

  if (prop.type === Date || prop.type.name === 'Timestamp') {
    if (!val.toISOString) {
      val = new Date(val);
    }
    var iso = val.toISOString();

    // Pass in date as UTC and make sure Postgresql stores using UTC timezone
    return new ParameterizedSQL({
      sql: '?::TIMESTAMP WITH TIME ZONE',
      params: [iso],
    });
  }

  // PostgreSQL support char(1) Y/N
  if (prop.type === Boolean) {
    if (val) {
      return true;
    } else {
      return false;
    }
  }

  if (prop.type.name === 'GeoPoint' || prop.type.name === 'Point') {
    return new ParameterizedSQL({
      sql: 'point(?,?)',
      // Postgres point is point(lng, lat)
      params: [val.lng, val.lat],
    });
  }

  return val;
};

/**
 * Get the place holder in SQL for identifiers, such as ??
 * @param {String} key Optional key, such as 1 or id
 * @returns {String} The place holder
 */
PostgreSQL.prototype.getPlaceholderForIdentifier = function(key) {
  throw new Error(g.f('{{Placeholder}} for identifiers is not supported'));
};

/**
 * Get the place holder in SQL for values, such as :1 or ?
 * @param {String} key Optional key, such as 1 or id
 * @returns {String} The place holder
 */
PostgreSQL.prototype.getPlaceholderForValue = function(key) {
  return '$' + key;
};

PostgreSQL.prototype.getCountForAffectedRows = function(model, info) {
  return info && info.affectedRows;
};


PostgreSQL.prototype.buildSelect = function(model, filter, options) {
  rejectUntrustedSqlExtensions(filter);
  if (!filter.order) {
    const idNames = this.idNames(model);
    if (idNames && idNames.length) {
      filter.order = idNames;
    }
  }

  let selectStmt = new ParameterizedSQL('SELECT ' +
    this.buildColumnNames(model, filter) +
    ' FROM ' + this.tableEscaped(model));
  const joinStmt = this._buildJoin(model, filter.join);
  selectStmt.sql += joinStmt.sql;
  selectStmt.params = selectStmt.params.concat(joinStmt.params);

  if (filter) {
    if (filter.where) {
      const whereStmt = this.buildWhere(model, filter.where);
      selectStmt.merge(whereStmt);
    }

    if (filter.order) {
      selectStmt.merge(this.buildOrderBy(model, filter.order));
    }

    if (filter.limit || filter.skip || filter.offset) {
      selectStmt = this.applyPagination(
        model, selectStmt, filter,
      );
    }
  }
  return this.parameterize(selectStmt);
};

require('./discovery')(PostgreSQL);
require('./migration')(PostgreSQL);
require('./transaction')(PostgreSQL);
