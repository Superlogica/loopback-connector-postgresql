'use strict';

// Runs without a database: lazyConnect + stubbed executeSQL.
var assert = require('assert');
var DataSource = require('loopback-datasource-juggler').DataSource;
var connector = require('..');

var ParameterizedSQL = connector.ParameterizedSQL;

function createDataSource(settings) {
  var ds = new DataSource(Object.assign({
    connector: connector,
    lazyConnect: true,
    host: 'localhost',
    database: 'none',
  }, settings || {}));
  ds.define('Lead', {
    id: {type: Number, id: true},
    imb_id: Number,
    nome: String,
  });
  return ds;
}

function captureExecutions(ds) {
  var executed = [];
  ds.connected = true;
  ds.connector.executeSQL = function(sql, params, options, cb) {
    executed.push({sql: sql, params: params});
    process.nextTick(function() {
      cb(null, {affectedRows: 0, count: 0});
    });
  };
  return executed;
}

function captureEvents(ds, name) {
  var events = [];
  ds.on(name, function(payload) {
    events.push(payload);
  });
  return events;
}

function search(text) {
  return new ParameterizedSQL('AND unaccent(nome) ILIKE unaccent(?)', ['%' + text + '%']);
}

describe('customWHERE / join com ParameterizedSQL', function() {
  var ds, pg;

  beforeEach(function() {
    ds = createDataSource();
    pg = ds.connector;
  });

  it('exporta ParameterizedSQL', function() {
    assert.strictEqual(typeof ParameterizedSQL, 'function');
  });

  it('usa os params de um item ParameterizedSQL no nível de cima', function() {
    var stmt = pg.buildWhere('Lead', {customWHERE: [search('Jardim')]});
    assert.strictEqual(stmt.sql, 'WHERE  TRUE AND unaccent(nome) ILIKE unaccent(?)');
    assert.deepStrictEqual(stmt.params, ['%Jardim%']);
  });

  it('mantém a ordem dos params quando o tenant encapsula o where (gestor)', function() {
    var stmt = pg.buildWhere('Lead', {
      and: [{customWHERE: [search('Jardim')]}, {imb_id: {inq: [23099]}}],
    });
    assert.deepStrictEqual(stmt.params, ['%Jardim%', 23099]);
    assert.ok(stmt.sql.indexOf('ILIKE unaccent(?)') < stmt.sql.indexOf('"imb_id" IN (?)'));
  });

  it('coloca os params do customWHERE depois dos campos do mesmo nível', function() {
    var stmt = pg.buildWhere('Lead', {id: 5, customWHERE: [search('O\'Neil')]});
    assert.strictEqual(stmt.sql, 'WHERE "id"=? AND unaccent(nome) ILIKE unaccent(?)');
    assert.deepStrictEqual(stmt.params, [5, '%O\'Neil%']);
  });

  it('mistura item legado e ParameterizedSQL', function() {
    var stmt = pg.buildWhere('Lead', {
      customWHERE: ['AND imb_id > 0', search('Casa')],
    });
    assert.strictEqual(stmt.sql, 'WHERE  TRUE AND imb_id > 0 AND unaccent(nome) ILIKE unaccent(?)');
    assert.deepStrictEqual(stmt.params, ['%Casa%']);
  });

  it('recusa objeto que não é ParameterizedSQL', function() {
    assert.throws(function() {
      pg.buildWhere('Lead', {customWHERE: [{sql: 'AND 1=1', params: []}]});
    }, /customWHERE/);
  });

  it('numera os placeholders no SELECT final', function() {
    var stmt = pg.buildSelect('Lead', {
      where: {and: [{customWHERE: [search('Jardim')]}, {imb_id: {inq: [1, 2]}}]},
    });
    assert.ok(/ILIKE unaccent\(\$1\)/.test(stmt.sql), stmt.sql);
    assert.ok(/"imb_id" IN \(\$2,\$3\)/.test(stmt.sql), stmt.sql);
    assert.deepStrictEqual(stmt.params, ['%Jardim%', 1, 2]);
  });

  describe('? literal em SQL legado', function() {
    it('não quebra o and aninhado quando a busca tem ?', function() {
      var stmt = pg.buildSelect('Lead', {
        where: {
          and: [
            {customWHERE: ['AND unaccent(nome) ILIKE unaccent(\'%Casa?%\')']},
            {imb_id: {inq: [23099]}},
          ],
        },
      });
      assert.ok(stmt.sql.indexOf('\'%Casa?%\'') !== -1, stmt.sql);
      assert.ok(/"imb_id" IN \(\$1\)/.test(stmt.sql), stmt.sql);
      assert.deepStrictEqual(stmt.params, [23099]);
    });

    it('preserva operador jsonb ? ao lado de ParameterizedSQL', function() {
      var stmt = pg.buildSelect('Lead', {
        where: {customWHERE: ['AND tags ? \'vip\'', search('Ana')]},
      });
      assert.ok(stmt.sql.indexOf('tags ? \'vip\'') !== -1, stmt.sql);
      assert.ok(/ILIKE unaccent\(\$1\)/.test(stmt.sql), stmt.sql);
      assert.deepStrictEqual(stmt.params, ['%Ana%']);
    });

    it('entrega o ? original ao banco também em SQL montado fora do buildSelect', function(done) {
      var executed = captureExecutions(ds);
      var where = pg.buildWhere('Lead', {customWHERE: ['AND nome = \'a?\'']});
      pg.execute('SELECT 1 FROM lead ' + where.sql, [], function(err) {
        if (err) return done(err);
        assert.strictEqual(executed[0].sql, 'SELECT 1 FROM lead WHERE  TRUE AND nome = \'a?\'');
        done();
      });
    });

    it('restaura o ? em params string (literal movido do SQL para params)', function(done) {
      var executed = captureExecutions(ds);
      var where = pg.buildWhere('Lead', {customWHERE: ['AND nome = \'Casa?\'']});
      var literal = where.sql.match(/'(.*)'/)[1];
      pg.execute('SELECT 1 FROM lead WHERE nome = $1', [literal, 7], function(err) {
        if (err) return done(err);
        assert.deepStrictEqual(executed[0].params, ['Casa?', 7]);
        done();
      });
    });
  });

  describe('join', function() {
    it('não altera filter.join', function() {
      var filter = {where: {id: 1}};
      pg.buildSelect('Lead', filter);
      assert.strictEqual(filter.join, undefined);
    });

    it('mantém join string como hoje', function() {
      var stmt = pg.buildSelect('Lead', {join: ' JOIN x ON x.id = "Lead".id', where: {id: 1}});
      assert.ok(/FROM "public"\."lead" JOIN x ON x\.id = "Lead"\.id WHERE "id"=\$1/.test(stmt.sql), stmt.sql);
    });

    it('põe os params do join antes dos do where', function() {
      var stmt = pg.buildSelect('Lead', {
        join: new ParameterizedSQL('JOIN x ON x.lead_id = "Lead".id AND x.tipo = ?', ['a']),
        where: {id: 5},
      });
      assert.ok(/ JOIN x ON .* x\.tipo = \$1 WHERE "id"=\$2/.test(stmt.sql), stmt.sql);
      assert.deepStrictEqual(stmt.params, ['a', 5]);
    });

    it('junta join em array com espaço, não com vírgula', function() {
      var stmt = pg.buildSelect('Lead', {join: ['JOIN a ON TRUE', 'JOIN b ON TRUE']});
      assert.ok(stmt.sql.indexOf(' JOIN a ON TRUE JOIN b ON TRUE') !== -1, stmt.sql);
      assert.strictEqual(stmt.sql.indexOf('TRUE,'), -1, stmt.sql);
    });
  });

  describe('escrita e count com ParameterizedSQL', function() {
    it('count', function(done) {
      var executed = captureExecutions(ds);
      ds.models.Lead.count({and: [{customWHERE: [search('x')]}, {imb_id: 7}]}, function(err) {
        if (err) return done(err);
        assert.deepStrictEqual(executed[0].params, ['%x%', 7]);
        assert.ok(/ILIKE unaccent\(\$1\)\) AND \("imb_id"=\$2\)/.test(executed[0].sql), executed[0].sql);
        done();
      });
    });

    it('destroyAll', function(done) {
      var executed = captureExecutions(ds);
      ds.models.Lead.destroyAll({customWHERE: [search('x')]}, function(err) {
        if (err) return done(err);
        assert.deepStrictEqual(executed[0].params, ['%x%']);
        done();
      });
    });

    it('updateAll', function(done) {
      var executed = captureExecutions(ds);
      ds.models.Lead.updateAll({customWHERE: [search('x')]}, {nome: 'novo'}, function(err) {
        if (err) return done(err);
        assert.deepStrictEqual(executed[0].params, ['novo', '%x%']);
        done();
      });
    });
  });
});

describe('customSqlMode', function() {
  it('allow (padrão): não emite evento', function() {
    var ds = createDataSource();
    var events = captureEvents(ds, 'customsql:legacy');
    ds.connector.buildWhere('Lead', {customWHERE: ['AND 1=1']});
    assert.strictEqual(events.length, 0);
  });

  it('warn: emite customsql:legacy com modelo e origem, sem o SQL', function() {
    var ds = createDataSource({customSqlMode: 'warn'});
    var events = captureEvents(ds, 'customsql:legacy');
    ds.connector.buildSelect('Lead', {
      join: ' JOIN x ON TRUE',
      where: {and: [{customWHERE: ['AND 1=1', 'AND 2=2']}, {imb_id: 1}]},
    });
    assert.deepStrictEqual(events, [
      {model: 'Lead', source: 'join', count: 1},
      {model: 'Lead', source: 'customWHERE', count: 2},
    ]);
  });

  it('warn: ParameterizedSQL não emite', function() {
    var ds = createDataSource({customSqlMode: 'warn'});
    var events = captureEvents(ds, 'customsql:legacy');
    ds.connector.buildWhere('Lead', {customWHERE: [search('a')]});
    assert.strictEqual(events.length, 0);
  });

  it('reject: recusa string e aceita ParameterizedSQL', function() {
    var ds = createDataSource({customSqlMode: 'reject'});
    assert.throws(function() {
      ds.connector.buildWhere('Lead', {customWHERE: ['AND 1=1']});
    }, function(err) {
      return err.code === 'LEGACY_CUSTOM_SQL';
    });
    assert.throws(function() {
      ds.connector.buildSelect('Lead', {join: ' JOIN x ON TRUE'});
    }, function(err) {
      return err.code === 'LEGACY_CUSTOM_SQL';
    });
    var stmt = ds.connector.buildWhere('Lead', {customWHERE: [search('a')]});
    assert.deepStrictEqual(stmt.params, ['%a%']);
  });
});

describe('blockUpdateWithoutWhere', function() {
  function run(settings, op, where, cb) {
    var ds = createDataSource(settings);
    var executed = captureExecutions(ds);
    var events = captureEvents(ds, 'sql:unbounded-write');
    var Lead = ds.models.Lead;
    var done = function(err) {
      cb(err, executed, events);
    };
    if (op === 'update') Lead.updateAll(where, {nome: 'x'}, done);
    else Lead.destroyAll(where, done);
  }

  ['update', 'destroy'].forEach(function(op) {
    it(op + ' sem where com reject: erro e nada executado', function(done) {
      run({blockUpdateWithoutWhere: 'reject'}, op, {}, function(err, executed) {
        assert.ok(err, 'esperava erro');
        assert.strictEqual(err.code, 'UNBOUNDED_WRITE');
        assert.strictEqual(executed.length, 0);
        done();
      });
    });
  });

  it('where que vira vazio (propriedade desconhecida) conta como sem where', function(done) {
    run({blockUpdateWithoutWhere: 'reject'}, 'destroy', {naoExiste: 1}, function(err, executed) {
      assert.strictEqual(err && err.code, 'UNBOUNDED_WRITE');
      assert.strictEqual(executed.length, 0);
      done();
    });
  });

  it('customWHERE vazio conta como sem where', function(done) {
    run({blockUpdateWithoutWhere: 'reject'}, 'update', {customWHERE: []}, function(err, executed) {
      assert.strictEqual(err && err.code, 'UNBOUNDED_WRITE');
      assert.strictEqual(executed.length, 0);
      done();
    });
  });

  it('com where executa normalmente em reject', function(done) {
    run({blockUpdateWithoutWhere: 'reject'}, 'destroy', {id: 1}, function(err, executed) {
      if (err) return done(err);
      assert.strictEqual(executed.length, 1);
      done();
    });
  });

  it('customWHERE com condição conta como where', function(done) {
    run({blockUpdateWithoutWhere: 'reject'}, 'update', {customWHERE: [search('a')]}, function(err, executed) {
      if (err) return done(err);
      assert.strictEqual(executed.length, 1);
      done();
    });
  });

  [true, 'warn'].forEach(function(flag) {
    it('flag ' + JSON.stringify(flag) + ': executa e emite sql:unbounded-write', function(done) {
      run({blockUpdateWithoutWhere: flag}, 'update', {}, function(err, executed, events) {
        if (err) return done(err);
        assert.strictEqual(executed.length, 1);
        assert.deepStrictEqual(events, [{model: 'Lead', operation: 'UPDATE'}]);
        done();
      });
    });
  });

  it('sem a flag: executa e não emite', function(done) {
    run({}, 'destroy', {}, function(err, executed, events) {
      if (err) return done(err);
      assert.strictEqual(executed.length, 1);
      assert.strictEqual(events.length, 0);
      done();
    });
  });

  it('warn de customSql não conta duas vezes no guard de escrita', function(done) {
    var ds = createDataSource({blockUpdateWithoutWhere: 'warn', customSqlMode: 'warn'});
    captureExecutions(ds);
    var events = captureEvents(ds, 'customsql:legacy');
    ds.models.Lead.destroyAll({customWHERE: ['AND id = 1']}, function(err) {
      if (err) return done(err);
      assert.strictEqual(events.length, 1);
      done();
    });
  });
});
