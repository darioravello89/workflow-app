<?php
if (PHP_SAPI !== 'cli' || PHP_OS_FAMILY !== 'Linux') {
    exit(78);
}

foreach (['mysqli', 'zip', 'xmlwriter'] as $extension) {
    if (!extension_loaded($extension)) {
        throw new RuntimeException('Falta una extensión PHP del laboratorio Contable: ' . $extension);
    }
}

$source = $argv[1];
require_once $source . '/tests/fixtures/acceso_contable_mariadb_lab.php';
$config = lab_config();
$db = lab_db('lab_control');
$server = lab_sql($db, 'SELECT VERSION() AS version, @@lower_case_table_names AS lowerCase')->row_array();
if (strpos($server['version'], '10.11.') !== 0 || (int) $server['lowerCase'] !== 0) {
    throw new RuntimeException('MariaDB no tiene la configuración Linux del laboratorio Contable.');
}

lab_prepare_schema($db);
lab_fixture_catalog($db);
$migrationPath = $source . '/application/migrations_sql/20261201160000_add_acceso_contable/migration.sql';
$migration = file_get_contents($migrationPath);
if ($migration === false || trim($migration) === '') {
    throw new RuntimeException('Falta la migración Contable del checkout validado.');
}
$migration = preg_replace('/^[\t ]*--[^\n]*/m', '', $migration);
foreach (explode(';', $migration) as $statement) {
    if (trim($statement) !== '') {
        lab_sql($db, $statement);
    }
}
lab_fixture_data($db);
$tables = lab_sql($db, "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='xgestion2' AND BINARY TABLE_NAME='t_con_AccesoContable'")->row_array();
$profile = lab_sql($db, "SELECT COUNT(*) AS n FROM xsoft.t_sec_TipoUsuarioCliente WHERE Nombre='Consulta contable'")->row_array();
$actors = lab_sql($db, 'SELECT COUNT(*) AS n FROM xsoft.t_sec_Usuario WHERE ID_Usuario IN (1,2,3,8,40)')->row_array();
if ((int) $tables['n'] !== 1 || (int) $profile['n'] !== 1 || (int) $actors['n'] !== 5) {
    throw new RuntimeException('No se verificaron los datos sintéticos de Contable.');
}
$db->close();
