import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const hex = () => randomBytes(16).toString('hex');
const loopback = '127.0.0.1';
const windows = { windowsHide: true };
const ownedLeaf = /^[a-z0-9-]+-[0-9a-f]{32}$/;
const journalDirectory = /^25781-journal-lab-[0-9tz]+$/;

export const fail = (code, message) => Object.assign(new Error(message), { code });
const same = (a, b) => relative(a, b) === '';

function listen(port = 0) {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen({ host: loopback, port, exclusive: true }, () => {
      const claimed = socket.address().port;
      socket.close(error => error ? reject(error) : resolve(claimed));
    });
  });
}

function waitExit(child, milliseconds = 10000) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      child.removeListener('exit', finished);
      reject(fail('PORTAL_LAB_CLEANUP', 'MariaDB no terminó dentro del plazo de limpieza.'));
    }, milliseconds);
    function finished() { clearTimeout(timer); resolve(); }
    child.once('exit', finished);
  });
}

function client(mysql, port, password, username = 'root', database) {
  const connection = mysql.createConnection({ host: loopback, port, user: username, password, database,
    multipleStatements: true, charset: 'UTF8MB4_GENERAL_CI', connectTimeout: 1500 });
  return {
    query: (sql, args) => new Promise((resolve, reject) => connection.query({ sql, values: args, timeout: 15000 },
      (error, rows) => error ? reject(error) : resolve(rows))),
    close: () => connection.destroy(),
  };
}

function ownedDirectory(tempRoot, directory) {
  if (same(dirname(directory), tempRoot) && ownedLeaf.test(basename(directory))) return directory;
  const parent = dirname(directory);
  if (same(dirname(parent), tempRoot) && basename(directory) === 'mariadb' && journalDirectory.test(basename(parent))) return parent;
  throw fail('PORTAL_LAB_CLEANUP', 'No se pudo comprobar que el datadir sea descartable y propio.');
}

async function removeDirectory(tempRoot, directory) {
  const root = ownedDirectory(tempRoot, directory);
  const stats = await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!stats) return;
  if (!stats.isDirectory() || stats.isSymbolicLink() || !same(await realpath(root), root))
    throw fail('PORTAL_LAB_CLEANUP', 'No se pudo comprobar que el datadir sea descartable y propio.');
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}

// The process query and termination share a System.Diagnostics handle. A PID
// or port by itself is never authority to stop a database on this machine.
const recoveryCommand = String.raw`
$ErrorActionPreference = 'Stop'
$exe = $env:WORKFLOW_PORTAL_LAB_EXE
$dir = $env:WORKFLOW_PORTAL_LAB_DATA
$argument = '(^|\s)"?--datadir=' + [regex]::Escape($dir) + '"?(\s|$)'
$found = @(Get-CimInstance Win32_Process -Filter "Name = 'mariadbd.exe'" | Where-Object {
  $_.ExecutablePath -and $_.ExecutablePath -ieq $exe -and $_.CommandLine -match $argument
})
if ($found.Count -gt 1) { throw 'Instancias propias ambiguas.' }
if ($found.Count -eq 1) {
  $item = $found[0]
  $process = [Diagnostics.Process]::GetProcessById($item.ProcessId)
  $null = $process.Handle
  if ([math]::Abs(($process.StartTime - $item.CreationDate).TotalSeconds) -gt 1 -or $process.MainModule.FileName -ine $exe) { throw 'Identidad del proceso cambió.' }
  $process.Kill()
  if (!$process.WaitForExit(10000)) { throw 'El MariaDB propio sigue activo.' }
}`;

export async function reconcileWindowsLab({ tempRoot, tool, entries }) {
  const database = await realpath(join(tool.mariaBin, 'mariadbd.exe'));
  for (const entry of entries.filter(item => !item.cleanupVerified)) {
    ownedDirectory(tempRoot, entry.dataDir);
    if (!Number.isInteger(entry.port) || entry.port < 1024 || entry.port === 3306)
      throw fail('PORTAL_LAB_CLEANUP', 'El laboratorio previo no tiene una identidad de recuperación válida.');
    try {
      await exec(tool.powerShell, ['-NoProfile', '-NonInteractive', '-Command', recoveryCommand], {
        ...windows, timeout: 15000, env: { ...process.env, WORKFLOW_PORTAL_LAB_EXE: database, WORKFLOW_PORTAL_LAB_DATA: entry.dataDir },
      });
      await listen(entry.port);
      await removeDirectory(tempRoot, entry.dataDir);
      entry.cleanupVerified = true;
    } catch {
      throw fail('PORTAL_LAB_CLEANUP', 'No se pudo reconciliar el proceso o el puerto de un laboratorio anterior.');
    }
  }
}

export async function createWindowsLabs({ tools, tempRoot, runDir, onEntry }) {
  const mysql = require(join(tools.fixturePackage, 'backend/node_modules/mysql'));
  const bin = await realpath(tools.mariaBin);
  const database = await realpath(join(bin, 'mariadbd.exe'));
  const installer = await realpath(join(bin, 'mariadb-install-db.exe'));
  const active = [];
  return {
    async start({ id, prefix, port: requestedPort, password = '', lowerCase = 2, journal = false }) {
      let port;
      try { port = await listen(requestedPort); }
      catch { throw fail('PORTAL_LAB_PORT_BUSY', `El puerto local del laboratorio ${id} está ocupado o no disponible.`); }
      if (port === 3306 || (!requestedPort && port < 49152))
        throw fail('PORTAL_LAB_PORT_BUSY', `No se obtuvo un puerto descartable para ${id}.`);
      const suffix = hex();
      const dataDir = journal ? join(tempRoot, `25781-journal-lab-${Date.now()}`, 'mariadb') : join(tempRoot, prefix + suffix);
      const directory = ownedDirectory(tempRoot, dataDir);
      const entry = { id, dataDir, port, cleanupVerified: false };
      const marker = suffix;
      let child;
      let spawnError;
      let marked = false;
      let closed = false;
      const queryAs = async (sql, args, username = 'root', secret = password, schema) => {
        const connection = client(mysql, port, secret, username, schema);
        try { return await connection.query(sql, args); } finally { connection.close(); }
      };
      const verify = async (verifyMarker = marked) => {
        const [identity] = await queryAs('SELECT @@datadir AS directory, @@port AS port, @@event_scheduler AS events, @@log_bin AS logBin, @@lower_case_table_names AS lowerCase');
        if (!same(await realpath(identity.directory), dataDir) || Number(identity.port) !== port ||
            identity.events !== 'OFF' || Number(identity.logBin) !== 0 || Number(identity.lowerCase) !== lowerCase)
          throw fail('PORTAL_LAB_IDENTITY', `Datadir, puerto o configuración inválidos en ${id}.`);
        if (verifyMarker) {
          const rows = await queryAs('SELECT marker FROM workflow_fixture_owner.identity');
          if (rows.length !== 1 || rows[0].marker !== marker)
            throw fail('PORTAL_LAB_IDENTITY', `MariaDB ${id} perdió el marcador de la ejecución vigente.`);
        }
      };
      const close = async () => {
        if (closed) return;
        try {
          if (child?.pid && child.exitCode === null && child.signalCode === null) {
            try {
              await verify();
              await queryAs('SHUTDOWN').catch(error => {
                if (!['PROTOCOL_CONNECTION_LOST', 'ECONNRESET'].includes(error.code)) throw error;
              });
              await waitExit(child);
            } catch {
              // This handle is only ever the child spawned by this run.
              if (child.exitCode === null && child.signalCode === null) child.kill();
              await waitExit(child);
            }
          }
          await listen(port);
          await removeDirectory(tempRoot, dataDir);
          entry.cleanupVerified = true;
          await onEntry(entry);
          closed = true;
        } catch {
          throw fail('PORTAL_LAB_CLEANUP', `El cierre del laboratorio ${id} quedó sin verificar.`);
        }
      };
      active.push(close);
      await onEntry(entry);
      await mkdir(directory);
      if (journal) await mkdir(dataDir);
      const ini = join(runDir, `${id}-mariadb.ini`);
      await writeFile(ini, `[mysqld]\nlower_case_table_names=${lowerCase}\n`, { flag: 'wx' });
      try {
        const args = [`--datadir=${dataDir}`, `--port=${port}`, `--config=${ini}`, '--silent'];
        if (password) args.push(`--password=${password}`);
        await exec(installer, args, { ...windows, timeout: 60000 });
      } catch {
        throw fail('PORTAL_LAB_PREPARATION', `No se inicializó MariaDB para ${id}.`);
      }
      const log = openSync(join(runDir, `${id}-mariadb.log`), 'wx');
      try {
        child = spawn(database, ['--no-defaults', `--basedir=${dirname(bin)}`, `--datadir=${dataDir}`, `--port=${port}`,
          '--bind-address=127.0.0.1', '--event-scheduler=OFF', '--skip-log-bin', '--skip-slave-start',
          `--lower-case-table-names=${lowerCase}`, '--innodb-buffer-pool-size=32M', '--key-buffer-size=8M',
          '--aria-pagecache-buffer-size=8M', '--max-connections=16', '--table-open-cache=128', '--console'],
        { ...windows, stdio: ['ignore', log, log] });
        child.on('error', error => { spawnError = error; });
      } finally { closeSync(log); }
      entry.pid = child.pid;
      await onEntry(entry);
      const deadline = Date.now() + 30000;
      while (true) {
        if (spawnError || child.exitCode !== null || child.signalCode !== null)
          throw fail('PORTAL_LAB_PREPARATION', `MariaDB finalizó al iniciar ${id}.`);
        try { await verify(false); break; }
        catch (error) {
          if (error.code === 'PORTAL_LAB_IDENTITY' || Date.now() >= deadline) throw error;
          await setTimeout(200);
        }
      }
      await queryAs('CREATE DATABASE workflow_fixture_owner; CREATE TABLE workflow_fixture_owner.identity(marker VARCHAR(32) PRIMARY KEY); INSERT INTO workflow_fixture_owner.identity VALUES (?)', [marker]);
      marked = true;
      await verify();
      return {
        dataDir, port, marker, close, verify,
        query: async (sql, args) => { await verify(); return queryAs(sql, args); },
        queryAs,
        load: async path => { await verify(); return queryAs(await readFile(path, 'utf8')); },
      };
    },
    async close() {
      const failures = [];
      for (const close of active.reverse()) try { await close(); } catch (error) { failures.push(error); }
      if (failures.length) throw failures[0];
    },
  };
}
