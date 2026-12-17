import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fail } from './windows-lab.mjs';

// Some XPortal contracts compare multiline snippets or snapshot bytes. Use
// Git's exact blobs only where those contracts depend on canonical LF.
const canonicalSources = new Set([
  'application/config/constants.php', 'application/config/routes.php', 'application/controllers/Login.php',
  'application/controllers/Soporte.php', 'application/controllers/Xgestion.php', 'application/libraries/Cliente_integraciones_catalogo.php',
  'application/libraries/Compra_borrador_service.php', 'application/libraries/Navidad150_policy.php', 'application/libraries/Sync_v2_recepcion.php',
  'application/models/Cliente_integraciones_model.php', 'application/models/FacturaElectronicaConfig_Model.php',
  'application/models/Lite_venta_model.php', 'application/models/MovimientoFinanza_model.php', 'application/models/MovimientoStock_model.php',
  'application/models/Producto_model.php', 'application/models/Venta_model.php', 'application/models/Voucher_model.php',
  'application/views/clientes/alta_cliente.php', 'application/views/clientes/partials/requisitos_xgestion.php',
  'application/views/empleados/facturaelectronica-cards.php', 'application/views/empleados/mercadopago-cards.php',
  'application/views/menus/menu-soporte.php', 'application/views/tienda/catalogo_configurable.php', 'assets/js/alta-cliente.js',
  'assets/sitio/css/tienda-catalogo-configurable.css', 'assets/sitio/js/tienda-catalogo-configurable.js',
]);

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], {
  windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024,
});

export function assertPortalCheckout(repoRoot, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '') ||
    relative(resolve(git(repoRoot, 'rev-parse', '--show-toplevel').toString().trim()), repoRoot) !== '' ||
    git(repoRoot, 'rev-parse', '--git-dir').toString().trim() !== '.git' ||
    git(repoRoot, 'rev-parse', '--git-common-dir').toString().trim() !== '.git' ||
    git(repoRoot, 'branch', '--show-current').toString().trim() !== 'master' ||
    git(repoRoot, 'rev-parse', 'HEAD').toString().trim() !== commit || git(repoRoot, 'status', '--porcelain=v1', '-z').length)
    throw fail('PORTAL_LAB_CHECKOUT', 'La validación requiere master limpio en el checkout principal y el commit reservado.');
}

export async function materializeCanonicalSources(repoRoot, commit) {
  assertPortalCheckout(repoRoot, commit);
  const tracked = git(repoRoot, 'ls-files', '--stage', '-z');
  const paths = git(repoRoot, 'ls-files', '--eol', '-z').toString().split('\0').flatMap(row => {
    const match = /^i\/lf\s+w\/crlf\s+attr\/([^\t]*)\t(.+)$/.exec(row);
    return match && !match[1].includes('eol=crlf') && canonicalSources.has(match[2]) ? [match[2]] : [];
  });
  const updates = [];
  for (const path of paths) {
    const file = join(repoRoot, path);
    if (!(await lstat(file)).isFile() || relative(await realpath(file), file) !== '')
      throw fail('PORTAL_LAB_CHECKOUT', 'Un archivo que requiere LF está fuera del checkout.');
    const [before, canonical] = [await readFile(file), git(repoRoot, 'cat-file', 'blob', `${commit}:${path}`)];
    if (!Buffer.from(before.toString('latin1').replace(/\r\n/g, '\n'), 'latin1').equals(canonical))
      throw fail('PORTAL_LAB_CHECKOUT', `El archivo ${path} cambió mientras se verificaba.`);
    updates.push({ file, path, canonical, beforeHash: sha(before), sha256: sha(canonical) });
  }
  assertPortalCheckout(repoRoot, commit);
  for (const entry of updates) {
    if (sha(await readFile(entry.file)) !== entry.beforeHash)
      throw fail('PORTAL_LAB_CHECKOUT', `El archivo ${entry.path} cambió antes de preparar LF.`);
    await writeFile(entry.file, entry.canonical);
  }
  if (updates.length) git(repoRoot, '-c', 'core.autocrlf=input', 'update-index', '-q', '--refresh', '--', ...paths);
  if (!git(repoRoot, 'ls-files', '--stage', '-z').equals(tracked))
    throw fail('PORTAL_LAB_CHECKOUT', 'El contenido indexado cambió durante la preparación de LF.');
  assertPortalCheckout(repoRoot, commit);
  return updates.map(({ path, beforeHash, sha256 }) => ({ path, beforeHash, sha256 }));
}
