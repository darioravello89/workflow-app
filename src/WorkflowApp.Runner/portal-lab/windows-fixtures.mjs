import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import seedCatalog from './seed-commercial-catalog.cjs';
import { fail } from './windows-lab.mjs';

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const files = (...names) => names.map(name => `tests/${name}_test.php`);
const randomSecret = () => randomBytes(24).toString('hex');

const groups = [
  { id: 'learning', prefix: 'xgestion-lite-mariadb-', session: 'COMMERCIAL_PLANS_QA_SESSION',
    tests: files('aprendizaje_curriculum', 'aprendizaje_integration', 'commercial_plans_mariadb', 'instructivos_integration') },
  { id: 'audit', prefix: 'xportal-audit-', port: 33628, tests: files('auditoria_configuracion_mysql') },
  { id: 'continuity', prefix: 'xgestion-license-mariadb-roadmap-', session: 'ROADMAP_INSTALLATION_MYSQL_SESSION_FILE',
    tests: files('cliente_continuidad_mariadb') },
  { id: 'multichannel', prefix: 'xportal-cobros-mc-', port: 33386, tests: files('cobros_legales_mariadb') },
  { id: 'legales', prefix: 'xportal-legales-', port: 33387, tests: files('cobros_legales_workflow_mariadb') },
  { id: 'batches', prefix: 'xportal-cobros-tandas-', port: 33381, tests: files('cobros_tanda_avisos_mariadb') },
  { id: 'billing', prefix: 'xportal-billing-', port: 33389, tests: files('empresa_grupo_cobro_mariadb') },
  { id: 'copy', prefix: 'computadoras-sync-mariadb-', session: 'COMPUTADORA_COPIA_MYSQL_SESSION_FILE', tests: files('computadora_copia_ci_mariadb') },
  { id: 'dates', prefix: 'xportal-fechas-v2-mariadb-', session: 'TEST_FECHAS_V2_MARIADB_SESSION', tests: files('computadora_fechas_sync_v2_ci_mariadb') },
  { id: 'resend', prefix: 'xportal-reenvio-mariadb-', session: 'TEST_REENVIO_MARIADB_SESSION',
    tests: files('computadora_reenvio_ci_mariadb', 'computadora_reenvio_movimientos') },
  { id: 'currency', prefix: 'xportal-cmv-moneda-mariadb-', session: 'TEST_CMV_MONEDA_MARIADB_SESSION',
    tests: files('normalizar_moneda_compras_sql', 'normalizar_moneda_compras') },
  { id: 'qr', prefix: 'qr25636-portal-', session: 'QR25636_LISTENER_SESSION', tests: files('pedidoqr_mesa_listener_mariadb') },
  { id: 'ranking', prefix: 'xportal-ranking-mariadb-', session: 'TEST_RANKING_MARIADB_SESSION', tests: files('ranking_productos_descuentos_mariadb') },
  { id: 'prospects', prefix: 'xportal-prospectos-etiquetas-', session: 'PROSPECTOS_ETIQUETAS_TEST_SESSION', tests: files('prospectos_etiquetas_mariadb') },
  { id: 'bank', prefix: 'xportal-bank-hours-mariadb-', session: 'XPORTAL_BANK_TEST_SESSION_FILE',
    tests: files('banco_horas_fixture_contract', 'banco_horas_readonly') },
  { id: 'computer-admin', prefix: 'xgestion-license-mariadb-sync-v1-25264qa3-', tests: files('administracion_computadoras_ci_mariadb') },
];

export const journalTests = new Map([
  ['tests/compra_recepcion_v2_ci_mariadb_test.php', 'portal_purchase_lite_and_stock_capture_verified'],
  ['tests/reenvio_movimientos_recepcion_v2_ci_mariadb_test.php', 'PASS'],
  ['tests/venta_anulacion_recepcion_v2_ci_mariadb_test.php', 'PASS'],
]);

const batchMigrations = [
  'prisma/xsoft/migrations/20260901210000_add_abono_notification_delivery_batches/migration.sql',
  'prisma/xsoft/migrations/20261007180000_abono_delivery_batch_notification_ids/migration.sql',
];
const qrMigrations = ['20261130183000_pedido_qr_mesa_listeners', '20261130183100_app_mozo_mesa_admission_index',
  '20261130183200_pedido_qr_mesa_admission_index'];
export const backendFixtureFiles = ['test/fixtures/cobros-multicanal-mariadb.sql', 'test/fixtures/cobros-tandas-mariadb.sql',
  'test/fixtures/group-billing-mariadb.sql', ...batchMigrations, ...qrMigrations.map(name => `prisma/migrations/${name}/migration.sql`)];

async function bankFixture(lab) {
  const grants = await lab.query("SELECT Host, User, Db FROM mysql.db WHERE Db IN ('test', 'test\\\\_%')");
  for (const row of grants) await lab.query('DELETE FROM mysql.db WHERE Host=? AND User=? AND Db=?', [row.Host, row.User, row.Db]);
  if (grants.length) await lab.query('FLUSH PRIVILEGES');
  await lab.query(`CREATE DATABASE bank_hours_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
    CREATE TABLE bank_hours_test.__banco_horas_test_instance (marker VARCHAR(80), owner VARCHAR(150));
    INSERT INTO bank_hours_test.__banco_horas_test_instance VALUES ('isolated-bank-hours-only', ?);
    CREATE TABLE bank_hours_test.t_adm_Licencia (ID_Licencia INT PRIMARY KEY, ID_Usuario INT, Fecha_Desde DATE, Fecha_Hasta DATE, ID_LicenciaConcepto INT, Tiempo DECIMAL(10,2), Aprobado BIT, Descripcion VARCHAR(500), ID_Empresa INT);
    CREATE TABLE bank_hours_test.t_adm_LicenciaConcepto (ID_LicenciaConcepto INT PRIMARY KEY, Nombre VARCHAR(80), Necesita_Aprobacion BIT);
    CREATE TABLE bank_hours_test.t_mae_Empresa (ID_Empresa INT PRIMARY KEY, Nombre_Empresa VARCHAR(80), EsActivo_Empresa BIT);
    CREATE TABLE bank_hours_test.t_dev_RegistroTrabajo (ID INT PRIMARY KEY);
    INSERT INTO bank_hours_test.t_adm_LicenciaConcepto VALUES (1,'Guardia',0),(2,'Vacaciones',1),(3,'Enfermedad',1),(4,'Recupero',1);
    INSERT INTO bank_hours_test.t_mae_Empresa VALUES (1,'Fixture activa',1),(2,'Fixture inactiva',0)`, [lab.marker]);
  const rows = Array.from({ length: 63 }, (_, position) => {
    const id = position + 1;
    const day = id % 3 === 0 ? '2026-10-20' : '2026-10-19';
    return [id, id <= 60 ? 330 : 331, day, day, id % 3 === 0 ? 4 : 1, id % 3 === 0 ? 1.25 : 2,
      id % 2, `Caso sintético ${id}`, id % 2 + 1];
  });
  await lab.query('INSERT INTO bank_hours_test.t_adm_Licencia VALUES ?', [rows]);
  const password = randomSecret();
  const user = 'xportal_readonly';
  const schema = 'bank_hours_test';
  await lab.query("CREATE USER 'xportal_readonly'@'127.0.0.1' IDENTIFIED BY ?; GRANT SELECT ON `bank\\_hours\\_test`.* TO 'xportal_readonly'@'127.0.0.1'", [password]);
  await assert.rejects(lab.queryAs('INSERT INTO t_dev_RegistroTrabajo VALUES(999)', [], user, password, schema),
    error => error.code === 'ER_TABLEACCESS_DENIED_ERROR');
  return { host: '127.0.0.1', database: schema, user, password, marker: 'isolated-bank-hours-only', owner: lab.marker };
}

async function computerAdminFixture({ lab, tools, root, databasePassword }) {
  await mkdir(root);
  await symlink(lab.dataDir, join(root, 'cloud-data'), 'junction');
  const packageRoot = tools.fixturePackage;
  const userPassword = randomSecret();
  const pwHash = await exec(tools.phpExe, ['-n', '-r', "echo password_hash(getenv('WORKFLOW_SYNTHETIC_PASSWORD'), PASSWORD_BCRYPT);"], {
    windowsHide: true, env: { ...process.env, WORKFLOW_SYNTHETIC_PASSWORD: userPassword }, timeout: 10000,
  });
  assert.match(pwHash.stdout, /^\$2y\$/);
  await lab.verify();
  await require(tools.qa25264Setup)({ root, packageRoot, port: lab.port, password: databasePassword, local: false,
    userPassword, portalPasswordHash: pwHash.stdout });
  const catalog = JSON.parse(await readFile(join(packageRoot, 'assets/estructura-sin-datos.json'), 'utf8'));
  assert.equal(catalog.rowsCopied, 0);
  const insert = async (schema, table, row) => {
    const ddl = catalog.tables.find(item => item.schema === schema && item.name === table)?.ddl;
    assert(ddl);
    const columns = new Set([...ddl.matchAll(/^\s*`([A-Za-z0-9_]+)`/gm)].map(match => match[1]));
    const names = Object.keys(row);
    assert(names.every(name => columns.has(name)), `Columnas de fixture incompatibles con ${schema}.${table}.`);
    await lab.query(`INSERT INTO \`${schema}\`.\`${table}\` (${names.map(name => `\`${name}\``).join(',')}) VALUES (${names.map(() => '?').join(',')})`,
      Object.values(row));
  };
  const { encriptar } = require(join(packageRoot, 'backend/build/utils/encriptador'));
  const [{ now }] = await lab.query("SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now");
  await insert('xsoft', 't_mae_Empresa', { ID_Empresa: 900267, Nombre_Empresa: 'Destino QA', Razon_Social: 'Destino QA', EsActivo_Empresa: 1 });
  await insert('xsoft', 't_mae_Sucursal', { ID_Empresa: 900267, ID_Sucursal: 1, Nombre_Sucursal: 'Destino QA' });
  await insert('xgestion2', '_empresa', { idEmp: 900267, Empresa: encriptar('900267'), empNombreLegal: 'Destino QA',
    empNombreFantasia: 'Destino QA', activo: 1, ID_TipoEmpresa: 3, Configuracion: '{}', fecha_insert: now });
  await insert('xgestion2', '_sucursales', { Empresa: 900267, sucId: 1, sucNombre: 'Destino QA', activo: 1, ID_TipoEmpresa: 3 });
  const config = JSON.stringify({ sincronizacionV2: true });
  await insert('xsoft', 't_mae_Computadora', { ID_Empresa: 900266, ID_Sucursal: 1, ID_Computadora: 5,
    Nombre_Computadora: 'V2 QA', Es_Activo: 1, Instalacion_Realizada: '2026-11-18', Instalacion_Origen: 'QA_PREPARADO',
    ID_Rubro: 1, recibe_transaccionales: 1, Configuracion: config });
  await insert('xgestion2', '_computadoras', { Empresa: 900266, Sucursal: 1, cpuId: 5, cpuNombre: 'V2 QA', activo: 1,
    licencia_utilizada: '2026-11-18', recibe_transaccionales: 1, Configuracion: config, fecha_ultima_sincronizacion: '2026-11-18 10:00:00',
    fecha_insert: now, usuario_insert: 'qa25264', version: '2.02.187', intro_version: 'intro-legacy' });
  const [proof] = await lab.query(`SELECT (SELECT COUNT(*) FROM xsoft.t_mae_Empresa WHERE ID_Empresa=900267) company,
    (SELECT COUNT(*) FROM xsoft.t_mae_Sucursal WHERE ID_Empresa=900267 AND ID_Sucursal=1) branch,
    (SELECT COUNT(*) FROM xgestion2._computadoras WHERE Empresa=900266 AND cpuId=5 AND JSON_UNQUOTE(JSON_EXTRACT(Configuracion,'$.sincronizacionV2'))='true'
      AND licencia_utilizada<>'' AND fecha_ultima_sincronizacion IS NOT NULL) historical`);
  assert.deepEqual([proof.company, proof.branch, proof.historical].map(Number), [1, 1, 1]);
}

async function seedGroup(group, lab, context) {
  const { tools, repoRoot, runDir, sessionFile } = context;
  const fromBackend = path => join(tools.backendFixtureRoot, path);
  const env = {};
  switch (group.id) {
    case 'learning':
      await seedCatalog(lab.query, tools.fixturePackage, repoRoot);
      env.APRENDIZAJE_TEST_DB_PORT = String(lab.port);
      break;
    case 'audit':
      await lab.query('CREATE DATABASE xg_25280_qa1');
      env.XG_25280_MYSQL_URL = 'jdbc:mysql://127.0.0.1:33628/xg_25280_qa1?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC';
      break;
    case 'continuity':
      await exec(tools.phpExe, [group.tests[0], 'setup'], { windowsHide: true, cwd: repoRoot, timeout: 30000,
        env: { ...process.env, ROADMAP_INSTALLATION_MYSQL_SESSION_FILE: sessionFile } });
      await lab.query('CREATE TABLE xsoft.t_mae_Empresa(ID_Empresa INT PRIMARY KEY,EsActivo_Empresa INT); INSERT INTO xsoft.t_mae_Empresa VALUES(42,1),(43,1)');
      break;
    case 'legales':
      await lab.query("CREATE DATABASE xsoft; CREATE DATABASE xgestion2; CREATE TABLE xsoft.__legales_test_instance(Marker VARCHAR(80)); INSERT INTO xsoft.__legales_test_instance VALUES('isolated-legales-workflow-only')");
      env.LEGALES_WORKFLOW_TEST = 'local-33387';
      break;
    case 'multichannel':
      await lab.load(fromBackend('test/fixtures/cobros-multicanal-mariadb.sql'));
      await lab.load(join(here, 'mc-history-seed.sql'));
      env.COBROS_MC_TEST_DATABASE_URL = 'mysql://root@127.0.0.1:33386/xgestion2';
      break;
    case 'batches':
      await lab.load(fromBackend('test/fixtures/cobros-tandas-mariadb.sql'));
      for (const migration of batchMigrations) await lab.query('USE xsoft;\n' + await readFile(fromBackend(migration), 'utf8'));
      env.COBROS_TANDAS_TEST_DATABASE_URL = 'mysql://root@127.0.0.1:33381/xgestion2';
      break;
    case 'billing':
      await lab.load(fromBackend('test/fixtures/group-billing-mariadb.sql'));
      env.GROUP_BILLING_TEST_DATABASE_URL = 'mysql://root@127.0.0.1:33389/xgestion2';
      break;
    case 'qr': {
      const migrationRoot = join(runDir, 'qr-migrations');
      for (const name of qrMigrations) {
        const path = join(migrationRoot, name);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, 'migration.sql'), await readFile(fromBackend(`prisma/migrations/${name}/migration.sql`)), { flag: 'wx' });
      }
      env.QR25636_LISTENER_MIGRATIONS = migrationRoot;
      break;
    }
    case 'prospects':
      await lab.query(`CREATE DATABASE prospectos_etiquetas_test CHARACTER SET utf8mb4;
        CREATE TABLE prospectos_etiquetas_test.__prospectos_etiquetas_test (marker VARCHAR(64));
        INSERT INTO prospectos_etiquetas_test.__prospectos_etiquetas_test VALUES (?)`, [lab.marker]);
      break;
    case 'bank':
      env.XPORTAL_BANK_READONLY_TEST = '1';
      return { env, session: await bankFixture(lab) };
    case 'computer-admin':
      await computerAdminFixture({ lab, tools, root: join(runDir, 'computer-admin'), databasePassword: context.password });
      env.QA25264_E13_SESSION_FILE = sessionFile;
      env.QA25264_DB_PASSWORD = context.password;
      return { env, session: { marker: 'isolated-qa25264-e13-only' } };
  }
  return { env, session: {} };
}

export async function prepareWindowsFixtures(windows, context, selected) {
  const env = {};
  for (const group of groups.filter(group => group.tests.some(file => selected.includes(file)))) {
    const password = group.id === 'computer-admin' ? randomSecret() : '';
    const lab = await windows.start({ ...group, password, lowerCase: group.id === 'computer-admin' ? 1 : 2 });
    const sessionFile = join(context.runDir, `${group.id}-session.json`);
    context.ownSessions.push(sessionFile);
    const session = { directory: lab.dataDir, port: lab.port, marker: lab.marker, task: group.id === 'qr' ? 25636 : 25752 };
    if (group.id === 'continuity') await writeFile(sessionFile, JSON.stringify(session), { flag: 'wx', mode: 0o600 });
    const prepared = await seedGroup(group, lab, { ...context, sessionFile, password });
    if (group.id !== 'continuity') await writeFile(sessionFile, JSON.stringify({ ...session, ...prepared.session }), { flag: 'wx', mode: 0o600 });
    Object.assign(env, prepared.env, group.session ? { [group.session]: sessionFile } : {});
  }
  return { env };
}

export async function runJournal(windows, { tools, repoRoot, runDir, execute }, file, log) {
  const id = file.split('/').at(-1).replace('_ci_mariadb_test.php', '');
  const lab = await windows.start({ id, journal: true, lowerCase: 1 });
  const report = join(runDir, `${id}-native.json`);
  try {
    await lab.query('CREATE DATABASE xg_25781_journal_lab; CREATE TABLE xg_25781_journal_lab.owner_marker(marker VARCHAR(32) PRIMARY KEY); INSERT INTO xg_25781_journal_lab.owner_marker VALUES (?)', [lab.marker]);
    const run = await execute(tools.phpExe, [file, String(lab.port), lab.dataDir, lab.marker, report, join(here, 'journal-migration.sql')], { cwd: repoRoot, log });
    const result = JSON.parse(await readFile(report, 'utf8'));
    if (run.sawSkip || result.ticket !== 25781 || ![result.status, result.phase].includes(journalTests.get(file)))
      throw fail('PORTAL_LAB_TEST', `El diario no devolvió un recibo exitoso para ${file}.`);
  } finally { await lab.close(); }
}
