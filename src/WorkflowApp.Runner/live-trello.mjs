import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const origin = 'https://api.trello.com';
const pageSize = 100;
const maxPages = 20;
const maxBodyBytes = 2_097_152;
const maxEvidenceBytes = 16_384;
const maxHistoricalEvidenceBytes = 6 * 1024;
const trelloId = /^[a-f0-9]{24}$/;
const qaImageName = /\.(?:png|jpe?g|webp|gif)$/iu;
const secretPattern = /^[A-Za-z0-9_.=\-]{1,512}$/;
const cardFields = 'id,name,shortLink,idList,idBoard,closed,labels,desc';
const creationTypes = new Set(['createCard', 'copyCard', 'convertToCardFromCheckItem', 'emailCard']);
const actionFilter = [...creationTypes, 'updateCard:idList', 'moveCardFromBoard', 'moveCardToBoard',
  'commentCard', 'addAttachmentToCard', 'deleteAttachmentFromCard'].join(',');
const qaGuide = /^\s*(?:```(?:text)?\s*)?[#*\s]*QA\s+Manual\b/iu;
const qaHeading = /^\s*(?:```(?:text)?\s*)?[#*\s]*QA(?:\s*[:#-]?\s*\d+\b|\s*[:—–-]\s*(?:resultado|devoluci[oó]n|observaci[oó]n|evidencia|retest|iteraci[oó]n[ \t]+[1-9]\d*)\b|\s+devoluci[oó]n\b)/iu;
const attributedQaReport = /^[ \t]*Relevo de informaci[oó]n[ \t]+[-–—][ \t]+[\p{L}][\p{L} .’'-]{0,59}[ \t]+\(\d{1,3}(?:[.,]\d{1,2})?[ \t]+hs?\)[ \t]*\n[ \t]*\n(?=[ \t]*#{1,6}[ \t]+QA[ \t]*\d+\b)/iu;
const correction = /\b(?:fail(?:ed)?|falla(?:do|da|s)?|fall[oó]|error(?:es)?|inconsistencia(?:s)?|pendiente(?:s)?|reproduc(?:e|ible)|defecto|incidencia|no\s+(?:ok|pasa|funciona|qued[oó]|corrige|concili[aó]|se\s+(?:corrigi[oó]|puede)))(?![\p{L}\p{N}_])/iu;
const negatedCorrection = /\b(?:sin|ning[uú]n[ao]?|no\s+(?:hay|quedan?|se\s+(?:detectaron|encontraron|observan)))\s+(?:errores?|fall[ao]s?|inconsistencias?|pendientes?|defectos?|incidencias?)(?:\s+(?:ni|o|y)\s+(?:errores?|fall[ao]s?|inconsistencias?|pendientes?|defectos?|incidencias?))*\b/giu;
const incompleteRetest = /(?:^|[.!?\n])[ \t]*sin resultados completos[ \t]*(?=$|[.!?\n])/iu;
const missingOriginalExtraction = /\brespuesta original de extracci[oó]n de IA\b[\s\S]{0,600}?\bEstado QA:\*{0,2}[ \t]+no pude obtenerla\b/iu;
const workflowReference = /^[ \t]*Referencia(?::[ \t]*|[ \t]+)WORKFLOW\b/imu;
const workflowEvidenceRequest = /^Referencia(?::\s*|\s+)WORKFLOW\s+QA-EVIDENCIA:(\d{4,8}):([a-f0-9]{24})(?::([a-z0-9_-]{1,80}))?\s*$/imu;
const reportedChecksum = /\bSHA(?:[ -]?256)?\b[^\n]{0,60}\b[a-f0-9]{64}\b/iu;
const testEnvironment = /\b(?:PC[ \t-]*\d{1,4}|(?:JAR|versi[oó]n)[ \t:]*(?:\d{1,3}\.){1,3}\d{1,4})\b/iu;
const observedResult = /\b(?:reproduje|reprodujimos|reprodujo|observ[eé]|observamos|observ[oó]|fall[oó]|devolvi[oó]|mostr[oó]|apareci[oó]|arroj[oó]|quedaron)(?![\p{L}\p{N}_])/iu;
const documentRequested = /\b(?:adjunt\w*|envi\w*|compart\w*|pas[áa]\w*)\b[^\n]{0,220}\b(?:pdf|comprobante|documento|archivo)\b/iu;
const attachedPdfReply = /\b(?:adjunt(?:[oó]|a(?:ron)?|amos|é)|sub(?:[ií]|ieron|imos)|envi(?:[eé]|[oó]|amos))(?![\p{L}\p{N}])[^\n]{0,100}\bpdf\b/iu;
const screenshotReproduction = /\b(?:al|cuando)\s+(?:carg\w*|import\w*|proces\w*|le[ée]\w*|abr\w*)\b[^\n]{0,160}\b(?:sale|aparece|se\s+muestra)\s+(?:lo\s+siguiente|esto|as[ií])\b/iu;
const versionRoutes = new Map([['189-lts', 'release/189-lts'], ['v189', 'release/189'], ['v190', 'release/190']]);
const command = promisify(execFile);

// The installed desktop uses the same generic credential. The child sends it
// through a captured pipe. The command line contains only this fixed reader.
const windowsCredentialScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkflowAppTrelloCredential {
    [StructLayout(LayoutKind.Sequential)]
    private struct Credential {
        public int Flags, Type;
        public IntPtr Target, Comment;
        public long LastWritten;
        public int BlobSize;
        public IntPtr Blob;
        public int Persist, AttributeCount;
        public IntPtr Attributes, TargetAlias, UserName;
    }
    [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode)]
    private static extern bool CredRead(string target, int type, int flags, out IntPtr pointer);
    [DllImport("Advapi32.dll")]
    private static extern void CredFree(IntPtr pointer);
    public static string[] Read() {
        IntPtr pointer;
        if (!CredRead("WorkflowApp/Trello", 1, 0, out pointer)) return null;
        try {
            var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
            if (credential.Blob == IntPtr.Zero || credential.BlobSize < 2 || credential.BlobSize > 2560 || credential.BlobSize % 2 != 0)
                return null;
            return new[] { Marshal.PtrToStringUni(credential.UserName),
                Marshal.PtrToStringUni(credential.Blob, credential.BlobSize / 2).TrimEnd('\0') };
        } finally { CredFree(pointer); }
    }
}
'@
$secret = [WorkflowAppTrelloCredential]::Read()
if ($null -eq $secret) { exit 1 }
[Console]::Write((ConvertTo-Json -InputObject $secret -Compress))
`;

function matches(value, pattern) {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function invalidResponse() {
  return new Error('Trello devolvió una respuesta incompatible con la lectura verificada.');
}

async function readConfig(configPath) {
  const value = await readFile(configPath, 'utf8').then(raw => JSON.parse(raw.replace(/^\uFEFF/, '')))
    .catch(() => { throw new Error('No se pudo leer la configuración local de Trello.'); });
  if (!matches(value?.boardId, trelloId) || !matches(value?.laneId, trelloId) || !Array.isArray(value.qaLaneIds) ||
    !value.qaLaneIds.every(id => matches(id, trelloId) && id !== value.laneId) ||
    (value.routes !== undefined && !Array.isArray(value.routes))) {
    throw new Error('Configuración de tablero, columna o rutas de Trello inválida.');
  }

  const routes = new Map();
  for (const route of value.routes ?? []) {
    if (!matches(route?.labelId, trelloId) || routes.has(route.labelId) ||
      !matches(route.source, /^[a-z0-9][a-z0-9_-]{0,40}$/) ||
      !matches(route.branch, /^[A-Za-z0-9][A-Za-z0-9_/-]{0,119}$/) || /\/\/|\/$/.test(route.branch)) {
      throw new Error('Ruta por etiqueta de Trello inválida.');
    }
    routes.set(route.labelId, { branch: route.branch, source: route.source });
  }
  const selections = value.branchSelections ?? [];
  if (!Array.isArray(selections) || selections.length > 50)
    throw new Error('Configuración de selección de ramas de Trello inválida.');
  const branchSelections = new Map();
  for (const selection of selections) {
    const { cardId, entryActionId, branch, pendingValidation } = selection ?? {};
    const key = `${cardId}:${entryActionId}`;
    if (![cardId, entryActionId].every(id => matches(id, trelloId)) || branchSelections.has(key) ||
        !matches(branch, /^release\/\d{3}(?:-lts)?$/) ||
        (pendingValidation !== undefined && ![pendingValidation?.reason, pendingValidation?.next].every(line =>
          matches(line, /^[^\u0000-\u001f\u007f]{1,260}$/u) && line.trim()))) {
      throw new Error('Selección de rama por ingreso de Trello inválida.');
    }
    branchSelections.set(key, { branch, source: 'xgestion', ...(pendingValidation && {
      pendingValidation: { reason: pendingValidation.reason, next: pendingValidation.next },
    }) });
  }
  return { boardId: value.boardId, laneId: value.laneId, qaLanes: new Set(value.qaLaneIds), routes, branchSelections };
}

export async function trelloAuthorization() {
  let key = process.env.WORKFLOWAPP_TRELLO_KEY;
  let token = process.env.WORKFLOWAPP_TRELLO_TOKEN;
  if (!matches(key, secretPattern) || !matches(token, secretPattern)) {
    if (process.platform !== 'win32' || !matches(process.env.SystemRoot, /^[A-Za-z]:\\[^\r\n]+$/))
      throw new Error('No se encontró la credencial de Trello de Workflow App.');
    try {
      const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const encodedScript = Buffer.from(windowsCredentialScript, 'utf16le').toString('base64');
      const { stdout } = await command(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
        { windowsHide: true, timeout: 20_000, maxBuffer: 16_384 });
      [key, token] = JSON.parse(stdout);
    } catch {
      throw new Error('No se pudo leer la credencial de Trello de Workflow App en Windows.');
    }
  }
  if (!matches(key, secretPattern) || !matches(token, secretPattern))
    throw new Error('La credencial de Trello de Workflow App es inválida.');
  return `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`;
}

async function trelloJson(fetchImpl, path, query, authorization) {
  const url = new URL(path, origin);
  url.search = new URLSearchParams(query);
  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', authorization } });
  } catch {
    throw new Error('No se pudo completar la conexión de lectura con Trello.');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Trello rechazó la lectura (HTTP ${response.status}).`);
  }

  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      bytes += chunk.byteLength;
      if (bytes > maxBodyBytes) throw invalidResponse();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    throw invalidResponse();
  }
}

async function pages(readRows, project) {
  const rows = new Map();
  let before;
  for (let page = 0; page < maxPages; page++) {
    const data = await readRows({ limit: pageSize, ...(before ? { before } : {}) });
    if (!Array.isArray(data) || data.length > pageSize) throw invalidResponse();
    const priorSize = rows.size;
    for (const row of data) {
      if (!matches(row?.id, trelloId)) throw invalidResponse();
      if (!rows.has(row.id)) rows.set(row.id, project(row));
    }
    if (data.length < pageSize) return [...rows.values()];
    if (priorSize === rows.size || before === data.at(-1).id)
      throw new Error('La paginación de Trello dejó de avanzar.');
    before = data.at(-1).id;
  }
  throw new Error('La paginación de Trello superó el límite verificable.');
}

function safeText(value, limit) {
  if (typeof value !== 'string' || value.length > limit) throw invalidResponse();
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]+/gu, ' ').replace(/ {2,}/g, ' ').trim();
}

// Keep source text for the isolated worker, including line breaks. Truncate
// at a UTF-8 character boundary and omit characters that can obscure content.
function evidenceText(value, maximum = maxEvidenceBytes) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/gu, '');
  if (!clean.trim()) return null;
  const bytes = Buffer.from(clean, 'utf8');
  if (bytes.length <= maximum) return clean;
  let end = maximum;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

function redactBearer(value) {
  return value.replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=\-]{8,}/giu, 'Bearer [credencial omitida]');
}

function redactEvidence(value) {
  return redactBearer(value).replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>\])]+/giu, '[enlace omitido]');
}

function priorQaHistory(events, pending, selectedEvidence = pending?.qaEvidence) {
  if (!selectedEvidence) return {};
  const distinct = new Set([evidenceText(redactEvidence(selectedEvidence), maxHistoricalEvidenceBytes)]);
  const qaHistory = [];
  for (let index = events.indexOf(pending) - 1; index >= 0 && qaHistory.length < 2; index--) {
    const { id, at, qaEvidence } = events[index];
    if (!qaEvidence || workflowReference.test(qaEvidence)) continue;
    const evidence = evidenceText(redactEvidence(qaEvidence), maxHistoricalEvidenceBytes);
    if (!evidence || distinct.has(evidence)) continue;
    const body = evidence.replace(/^\s*(?:```(?:text)?[ \t]*\n)?[^\n]*(?:\n|$)/iu, '');
    if (!body.split('\n').some(line => /\p{L}/u.test(line) && !/^[ \t]*[_*]*Autor portal\b/iu.test(line))) continue;
    distinct.add(evidence);
    qaHistory.unshift({ id, at, evidence });
  }
  return qaHistory.length ? { qaHistory } : {};
}

function cardData(card, config) {
  if (card.idBoard !== config.boardId || card.idList !== config.laneId || card.closed !== false ||
    !matches(card.shortLink, /^[A-Za-z0-9]{8}$/) || !Array.isArray(card.labels)) throw invalidResponse();
  const name = safeText(card.name, 4096);
  if (!name) throw invalidResponse();
  const labels = card.labels.map(label => {
    if (!matches(label?.id, trelloId)) throw invalidResponse();
    return { id: label.id, name: safeText(label.name, 512) };
  });
  const explicit = labels.map(label => config.routes.get(label.id)).filter(Boolean);
  const routes = explicit.length ? explicit : labels.flatMap(label => {
    const branch = versionRoutes.get(label.name.toLowerCase());
    return branch ? [{ branch, source: 'xgestion' }] : [];
  });
  const route = routes[0] && routes.every(item => item.branch === routes[0].branch && item.source === routes[0].source)
    ? routes[0] : { branch: null, source: null };
  const ticket = name.match(/^#?(\d{4,8})(?=\s|[-–—:])/u)?.[1];
  return { cardId: card.id, name, shortLink: card.shortLink, ticket: ticket ? Number(ticket) : null,
    labels, ...route, requirement: evidenceText(card.desc) };
}

function selectedDesktopRoute(card, entryActionId, config) {
  if (card.branch || card.source || card.labels.some(label => config.routes.has(label.id))) return null;
  const chosen = config.branchSelections.get(`${card.cardId}:${entryActionId}`);
  if (!chosen) return null;
  const versions = card.labels.map(label => versionRoutes.get(label.name.toLowerCase())).filter(Boolean);
  return versions.includes(chosen.branch) && new Set(versions).size > 1 ? chosen : null;
}

function oneList(primary, secondary) {
  if (primary != null && !matches(primary, trelloId) || secondary != null && !matches(secondary, trelloId) ||
    primary != null && secondary != null && primary !== secondary) throw invalidResponse();
  return primary ?? secondary ?? null;
}

function canonicalAttachment(data, cardId) {
  const attachment = data?.attachment;
  if (!matches(attachment?.id, trelloId) || typeof attachment.name !== 'string' ||
      typeof attachment.url !== 'string') return null;
  const kind = /\.pdf$/iu.test(attachment.name) ? 'pdf' :
    qaImageName.test(attachment.name) ? 'image' : null;
  if (!kind) return null;
  try {
    const url = new URL(attachment.url);
    const route = `/1/cards/${cardId}/attachments/${attachment.id}/download/`;
    if (url.origin !== 'https://trello.com' || url.username || url.password || url.search || url.hash ||
        !url.pathname.startsWith(route) || url.pathname.length <= route.length) return null;
  } catch { return null; }
  return { id: attachment.id, kind };
}

function linkedQaImages(comment, cardId) {
  const body = evidenceText(comment) ?? '';
  const markdownImage = /!\[[^\]\n]{0,256}\]\((https:\/\/[^\s<>)]+)\)/gu;
  const images = [];
  const unlinked = body.replace(markdownImage, (link, target) => {
    let url;
    try { url = new URL(target); } catch { return link; }
    if (url.origin !== 'https://trello.com' || url.username || url.password || url.search || url.hash) return link;
    const [empty, version, cards, linked, attachments, file, kind, ...rest] = url.pathname.split('/');
    const original = kind === 'download' && rest.length === 1;
    const preview = kind === 'previews' && rest.length === 3 && matches(rest[0], trelloId) && rest[1] === 'download';
    if (empty !== '' || version !== '1' || cards !== 'cards' || linked !== cardId || attachments !== 'attachments' ||
        !matches(file, trelloId) || (!original && !preview) || !qaImageName.test(rest.at(-1))) return link;
    images.push(file);
    return '';
  });
  return { images, imagesOnly: images.length > 0 && unlinked.trim() === '' };
}

function evidenceRequest(comment) {
  const marker = workflowEvidenceRequest.exec(comment);
  const matching = comment.trim();
  const fence = String.fromCharCode(96).repeat(3);
  if (!marker || !matching.startsWith(fence + 'text\n') || !matching.endsWith('\n' + fence) ||
      matching.slice(fence.length + 4, -fence.length).includes(fence) || !documentRequested.test(comment)) return null;
  return { ticket: Number(marker[1]), admissionId: marker[2], topic: marker[3] ?? null };
}

function desktopQaComment(comment) {
  if (comment.length > maxEvidenceBytes) return null;
  const fence = String.fromCharCode(96).repeat(3);
  const [opening, heading, ...body] = comment.trim().split('\n');
  if (opening !== fence + 'text' || body.at(-1) !== fence || body.slice(0, -1).some(line => line.includes(fence))) return null;
  body.pop();
  if (heading === 'Solicitud XGestión #25849') {
    const references = body.filter(line => line.startsWith('Referencia WORKFLOW QA-XGESTION:'));
    const scope = /^Referencia WORKFLOW QA-XGESTION:25849:([a-f0-9]{24}):([a-f0-9]{24})$/.exec(references[0]);
    return references.length === 1 && scope ? { kind: 'request', entryActionId: scope[1], qaReturnId: scope[2] } : null;
  }
  if (heading !== 'Resultado XGestión #25849') return null;
  const fields = new Map();
  for (const line of body) {
    const colon = line.indexOf(': ');
    const field = line.slice(0, colon);
    if (colon < 1 || fields.has(field)) return null;
    fields.set(field, line.slice(colon + 2));
  }
  const keys = ['Pedido', 'Empresa', 'Sucursal', 'Puesto', 'Fecha-ART', 'SHA256-PDF', 'SHA256-JAR', 'SHA-Backend',
    'Internos-Centavos', 'Percepcion-IVA-Centavos', 'Total-Centavos', 'Resultado', 'Compra-Guardada'];
  if (fields.size !== keys.length || !keys.every(key => fields.has(key))) return null;
  const value = key => fields.get(key);
  const date = value('Fecha-ART');
  const executed = Date.parse(date.replace(' ', 'T') + '-03:00');
  if (!matches(date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/) || !Number.isFinite(executed) ||
      new Date(executed - 3 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ') !== date ||
      !matches(value('Pedido'), trelloId) || !['Empresa', 'Sucursal', 'Puesto'].every(key => matches(value(key), /^\d{1,4}$/)) ||
      !['SHA256-PDF', 'SHA256-JAR'].every(key => matches(value(key), /^[a-f0-9]{64}$/i)) ||
      !matches(value('SHA-Backend'), /^[a-f0-9]{40}$/i) ||
      !['Internos-Centavos', 'Percepcion-IVA-Centavos', 'Total-Centavos'].every(key => matches(value(key), /^\d{1,12}$/)) ||
      !['CONCILIADO', 'REPRODUCIDO'].includes(value('Resultado')) || !['SI', 'NO'].includes(value('Compra-Guardada'))) return null;
  return { kind: 'result', requestCommentId: value('Pedido'), company: Number(value('Empresa')),
    site: Number(value('Sucursal')), station: Number(value('Puesto')), executedAt: new Date(executed).toISOString(),
    pdfSha256: value('SHA256-PDF').toLowerCase(), jarSha256: value('SHA256-JAR').toLowerCase(),
    backendSha: value('SHA-Backend').toLowerCase(), internalTaxes: Number(value('Internos-Centavos')),
    vatWithholding: Number(value('Percepcion-IVA-Centavos')), total: Number(value('Total-Centavos')),
    result: value('Resultado'), saved: value('Compra-Guardada') === 'SI' };
}

const backendReference = 'Referencia WORKFLOW BACKEND-EVIDENCIA:';
const backendHeading = /^([1-9]\d{3,8}) · Pedido al operador autorizado del Backend(?: · QA[1-9]\d{0,2} \/ E\d{1,3}\.\d{1,3})?$/u;
const backendResultHeading = /^Resultado Backend #([1-9]\d{3,8})$/u;
const unsafeBackendEvidence = /(?:\/\/|www\.|\bBearer\s|\bBasic\s+\S{16}|\b(?:authorization|token|cookies?|api[-_ ]?key|password|contrase(?:ñ|n)a|credenciales?)\s*:)/iu;

function backendEvidenceComment(comment) {
  if (comment.length > maxEvidenceBytes) return null;
  const fence = '```';
  const [opening, heading, ...body] = comment.trim().split('\n');
  if (opening !== fence + 'text' || body.at(-1) !== fence) return null;
  body.pop();
  if (body.some(line => line.includes(fence))) return null;

  const request = backendHeading.exec(heading);
  if (request) {
    const references = body.filter(line => line.startsWith(backendReference));
    const scope = /^Referencia WORKFLOW BACKEND-EVIDENCIA:([1-9]\d{3,8}):([a-f0-9]{24}):([a-f0-9]{24})$/u.exec(references[0]);
    if (references.length !== 1 || scope?.[1] !== request[1]) return null;
    return { kind: 'request', ticket: scope[1], entryActionId: scope[2], qaReturnId: scope[3] };
  }

  const result = backendResultHeading.exec(heading);
  if (!result || body.length !== 4) return null;
  const requestId = /^Pedido: ([a-f0-9]{24})$/u.exec(body[0])?.[1];
  const presence = /^Presencia: (RENOVADA|NO_RENOVADA|SIN_DATOS)$/u.exec(body[1])?.[1];
  const http = /^HTTP: ([1-5]\d{2}|SIN_SOLICITUD|SIN_DATOS)$/u.exec(body[2])?.[1];
  const evidence = /^Evidencia: ([\p{L}\p{M}\p{N} .,():/#_+%!?¡¿'’-]{1,360})$/u.exec(body[3])?.[1];
  if (!requestId || !presence || !http || !evidence?.trim() || unsafeBackendEvidence.test(evidence)) return null;
  return { kind: 'result', ticket: result[1], requestId, presence, http, evidence };
}

export function isQaReport(comment) {
  return typeof comment === 'string' && !qaGuide.test(comment) &&
    (qaHeading.test(comment) || attributedQaReport.test(comment.replace(/\r\n?/g, '\n')));
}

function qaObservation(comment) {
  if (!comment || workflowReference.test(comment)) return null;
  const unquoted = comment.replace(/^[ \t]*>[^\n]*$/gmu, '');
  const evidence = evidenceText(redactEvidence(unquoted));
  const facts = evidence?.replace(/!?\[[^\]\n]*\]\(\[enlace omitido\]\)/gu, '') ?? '';
  return reportedChecksum.test(facts) || (testEnvironment.test(facts) && observedResult.test(facts)) ? evidence : null;
}

function observedBlockedCase(comment) {
  const cases = comment.matchAll(/^[ \t]*[-*][ \t]+\*{0,2}(E\d+(?:\.\d+)+)[ \t]+[-–—][ \t]+BLOQUEADO[.!]?\*{0,2}[ \t]+Contin[uú]a sin permitir\b/gimu);
  for (const [, caseId] of cases) {
    const evidence = new RegExp(`^[ \\t]*\\*{0,2}Evidencia[ \\t]+${caseId.replaceAll('.', '\\.')}\\*{0,2}[ \\t]*\\n` +
      '(?:[ \\t]*(?:\\x60{3}(?:text|log)?)?[ \\t]*\\n){0,4}[ \\t]*\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}:\\d{2}', 'imu');
    if (evidence.test(comment)) return true;
  }
  return false;
}

function actionData(action, cardId, collectDesktopQa) {
  const { data, type } = action;
  const time = typeof action.date === 'string' ? Date.parse(action.date) : NaN;
  if (data?.card?.id !== cardId || !Number.isFinite(time) || !matches(type, /^[A-Za-z:]+$/)) throw invalidResponse();
  let from = oneList(data.listBefore?.id, data.old?.idList);
  let to = oneList(data.listAfter?.id, null);
  if (type === 'updateCard' || type === 'updateCard:idList') to = oneList(to, data.card.idList);
  if (creationTypes.has(type) || type === 'moveCardToBoard') to ??= oneList(data.list?.id, data.card.idList);
  if (type === 'moveCardFromBoard') from ??= oneList(data.list?.id, null);

  const comment = type === 'commentCard' && typeof data.text === 'string' ? data.text.replace(/\r\n?/g, '\n') : '';
  const guide = qaGuide.test(comment);
  const attributedReport = attributedQaReport.test(comment);
  const feedback = isQaReport(comment);
  const needsCorrection = feedback && (correction.test(comment.replace(negatedCorrection, '')) || observedBlockedCase(comment));
  const author = matches(action.idMemberCreator, trelloId) ? action.idMemberCreator : null;
  const desktopQa = collectDesktopQa && author ? desktopQaComment(comment) : null;
  const backend = author ? backendEvidenceComment(comment) : null;
  const evidenceComment = !guide && !backend && attachedPdfReply.test(comment) ? evidenceText(comment) : null;
  return { id: action.id, at: new Date(time).toISOString(), time, type, from, to, guide, feedback, needsCorrection, author,
    ...(comment && author && !guide && !desktopQa && !backend && linkedQaImages(comment, cardId)),
    ...(desktopQa && { desktopQa }),
    ...(backend && { backend }),
    evidenceRequest: !guide && !feedback ? evidenceRequest(comment) : null,
    incompleteRetest: feedback && !needsCorrection && incompleteRetest.test(comment),
    missingOriginalExtraction: attributedReport && missingOriginalExtraction.test(comment),
    evidenceComment, attachment: type === 'addAttachmentToCard' ? canonicalAttachment(data, cardId) : null,
    removedAttachment: type === 'deleteAttachmentFromCard' && matches(data?.attachment?.id, trelloId) ? data.attachment.id : null,
    qaEvidence: feedback ? evidenceText(redactBearer(comment)) : null,
    qaObservation: !guide && !feedback && !desktopQa && !backend && author ? qaObservation(comment) : null };
}

function scopedQaImages(events, pending) {
  if (!pending?.author) return {};
  const eligible = new Set();
  for (const event of events) {
    if (event.removedAttachment) eligible.delete(event.removedAttachment);
    if (event.attachment?.kind === 'image' && event.author === pending.author) eligible.add(event.attachment.id);
  }
  const captures = new Map();
  const reports = [pending, ...events.slice(events.indexOf(pending) + 1).filter(event =>
    event.imagesOnly && event.author === pending.author)];
  for (const event of reports) {
    for (const id of event.images ?? []) {
      if (eligible.has(id) && !captures.has(id)) captures.set(id, { id, commentId: event.id });
      if (captures.size === 2) return { qaImageAttachments: [...captures.values()] };
    }
  }
  return captures.size ? { qaImageAttachments: [...captures.values()] } : {};
}

function returnedEvidence(beforeEntry, afterEntry, card, { lastBoundary, lastQaMove }) {
  const window = beforeEntry.slice(lastBoundary + 1);
  const requestedAt = window.findLastIndex(event => event.evidenceRequest?.ticket === card.ticket && event.author);
  if (requestedAt < 0) return null;
  const request = window[requestedAt];
  const inQa = beforeEntry.slice(Math.max(lastQaMove, beforeEntry.indexOf(request)) + 1);
  const responseWindow = [...inQa, ...afterEntry];
  const removed = new Set(responseWindow.map(event => event.removedAttachment).filter(Boolean));
  for (let index = responseWindow.length - 1; index >= 0; index--) {
    const reply = responseWindow[index];
    const comment = reply.evidenceComment;
    if (!comment || !reply.author || reply.author === request.author) continue;
    const attachments = inQa.slice(0, index).filter(event => event.author === reply.author &&
      event.attachment && !removed.has(event.attachment.id)).map(event => event.attachment);
    const pdfs = attachments.filter(file => file.kind === 'pdf');
    if (pdfs.length !== 1) continue;
    const reproducesWithScreenshot = screenshotReproduction.test(comment) && attachments.some(file => file.kind === 'image' &&
      comment.includes(`https://trello.com/1/cards/${card.cardId}/attachments/${file.id}/`));
    if (!reproducesWithScreenshot && !correction.test(comment.replace(negatedCorrection, ''))) continue;
    const content = redactBearer(comment).replace(/https?:\/\/[^\s<>\])]+/giu, '[enlace omitido]');
    return { id: reply.id, at: reply.at, needsCorrection: true,
      qaEvidence: evidenceText(content + `\n\nRespuesta a solicitud de evidencia QA ${request.id}. PDF adjunto verificado en Trello.`),
      qaPdfAttachmentId: pdfs[0].id, qaEvidenceRequestId: request.id };
  }
  return null;
}

function ingress(history, { laneId, qaLanes, qaCorrections }, card) {
  const sorted = history.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  const admitted = event => event.to === laneId && event.from !== laneId;
  const exited = event => event.from === laneId && event.to !== laneId;
  const latest = sorted.findLastIndex(admitted);
  if (latest < 0) return { entryActionId: null, entryAt: null, fromListId: null, kind: 'needs-review',
    pendingQaCommentId: null, pendingQaCommentAt: null, qaEvidence: null };
  const entry = sorted[latest];
  const beforeEntry = sorted.slice(0, latest);
  const afterEntry = sorted.slice(latest + 1);
  if (afterEntry.some(exited)) throw new Error('Una tarjeta cambió de columna durante la lectura de Trello.');
  const qaOrigin = qaLanes.has(entry.from);
  const lastQaMove = beforeEntry.findLastIndex(event => !qaLanes.has(event.from) && qaLanes.has(event.to));
  const lastGuide = beforeEntry.findLastIndex(event => event.guide);
  const previousExit = beforeEntry.findLastIndex(exited);
  const lastBoundary = Math.max(lastQaMove, lastGuide, previousExit);
  const earlierFeedback = beforeEntry.slice(lastBoundary + 1).findLast(event => event.feedback);
  const hasQaHistory = qaOrigin || lastQaMove !== -1 || lastGuide !== -1 || Boolean(earlierFeedback);
  const hasCreation = creationTypes.has(entry.type) || beforeEntry.some(event => creationTypes.has(event.type));
  const followingGuide = afterEntry.findLastIndex(event => event.guide);
  const followingFeedback = hasQaHistory && afterEntry.slice(followingGuide + 1).findLast(event => event.feedback);
  const pending = followingFeedback || (followingGuide === -1 ? earlierFeedback : null);
  const previousDevEntry = beforeEntry.findLastIndex(admitted);
  const previousQaExit = beforeEntry.findLastIndex(event => qaLanes.has(event.from) && !qaLanes.has(event.to));
  const evidenceBoundary = Math.max(lastGuide, previousDevEntry, previousQaExit);
  const activeRequest = qaOrigin && followingGuide === -1 && pending?.missingOriginalExtraction && pending.author
    ? beforeEntry.slice(evidenceBoundary + 1).findLast(event => event.evidenceRequest?.ticket === card.ticket &&
      event.author && event.time < pending.time) : null;
  if (activeRequest?.evidenceRequest.topic === 'extraccion' && activeRequest.author !== pending.author &&
      activeRequest.evidenceRequest.admissionId === beforeEntry[previousDevEntry]?.id) return {
    entryActionId: entry.id, entryAt: entry.at, fromListId: entry.from, kind: 'qa-diagnostic',
    pendingQaCommentId: pending.id, pendingQaCommentAt: pending.at, qaEvidence: pending.qaEvidence,
    qaDiagnosticReason: 'QA reprodujo el problema y necesita capturar la extracción original de IA para ubicar la causa.',
    ...priorQaHistory(sorted, pending),
  };
  if (qaOrigin && followingGuide === -1 && (!pending || pending.evidenceComment)) {
    const response = returnedEvidence(beforeEntry, afterEntry, card, {
      lastBoundary: evidenceBoundary, lastQaMove,
    });
    if (response && (!pending || response.id === pending.id)) return {
      entryActionId: entry.id, entryAt: entry.at, fromListId: entry.from, kind: 'qa-correction',
      pendingQaCommentId: response.id, pendingQaCommentAt: response.at, qaEvidence: response.qaEvidence,
      qaPdfAttachmentId: response.qaPdfAttachmentId, qaEvidenceRequestId: response.qaEvidenceRequestId };
  }
  if (qaOrigin && entry.author && followingGuide === -1 && !pending &&
      beforeEntry[lastQaMove]?.from && previousQaExit < lastQaMove) {
    const observation = beforeEntry.slice(lastBoundary + 1).findLast(event =>
      event.qaObservation && event.author === entry.author);
    if (observation) return {
      entryActionId: entry.id, entryAt: entry.at, fromListId: entry.from, kind: 'qa-diagnostic',
      pendingQaCommentId: observation.id, pendingQaCommentAt: observation.at, qaEvidence: observation.qaObservation,
      qaDiagnosticReason: 'Hay evidencia de QA de esta ejecución para revisar.',
      ...priorQaHistory(sorted, observation, observation.qaObservation),
    };
  }
  const feedback = followingFeedback || earlierFeedback;
  const confirmed = qaCorrections.get(`${card.cardId}:${entry.id}`);
  const continueCorrection = confirmed && qaOrigin && card.source === 'xgestion' && confirmed.branch === card.branch &&
    pending?.id === confirmed.qaReturnId && typeof pending.qaEvidence === 'string' &&
    createHash('sha256').update(JSON.stringify(pending.qaEvidence)).digest('hex') === confirmed.evidenceSha256;
  const kind = feedback?.needsCorrection || continueCorrection ? 'qa-correction' : qaOrigin || feedback ? 'qa-diagnostic'
    : hasCreation && !hasQaHistory ? 'first-iteration' : 'needs-review';
  const qaWindow = followingGuide === -1 ? [...beforeEntry.slice(lastBoundary + 1), ...afterEntry] :
    afterEntry.slice(followingGuide + 1);
  return { entryActionId: entry.id, entryAt: entry.at, fromListId: entry.from, kind,
    pendingQaCommentId: pending?.id ?? null, pendingQaCommentAt: pending?.at ?? null, qaEvidence: pending?.qaEvidence ?? null,
    ...(qaOrigin && kind === 'qa-correction' && scopedQaImages(qaWindow, pending)),
    ...(kind === 'qa-diagnostic' && priorQaHistory(sorted, pending)),
    ...(kind === 'qa-diagnostic' && pending?.incompleteRetest &&
      { qaDiagnosticReason: 'El último retest de QA quedó sin resultados completos.' }) };
}

export function createTrelloReader({ configPath, fetchImpl = fetch, qaCorrections = [] }) {
  if (!Array.isArray(qaCorrections) || qaCorrections.length > 50)
    throw new Error('LIVE_QA_CORRECTION_SCOPE');
  const corrections = new Map();
  for (const scope of qaCorrections) {
    if (![scope?.cardId, scope?.entryActionId, scope?.qaReturnId].every(id => typeof id === 'string' && trelloId.test(id)) ||
        !/^release\/\d{3}(?:-lts)?$/.test(scope.branch ?? '') || !/^[a-f0-9]{64}$/.test(scope.evidenceSha256 ?? ''))
      throw new Error('LIVE_QA_CORRECTION_SCOPE');
    const key = `${scope.cardId}:${scope.entryActionId}`;
    if (corrections.has(key)) throw new Error('LIVE_QA_CORRECTION_SCOPE');
    corrections.set(key, scope);
  }
  return {
    async scan() {
      const config = await readConfig(configPath);
      const routing = { ...config, qaCorrections: corrections };
      const authorization = await trelloAuthorization();
      const { laneId, boardId } = config;
      const read = (path, query) => trelloJson(fetchImpl, path, query, authorization);
      const list = await pages(cursor => read(`/1/lists/${laneId}/cards`,
        { fields: cardFields, filter: 'open', sort: '-id', ...cursor }), row => cardData(row, config));
      if (!list.length) {
        const lane = await read(`/1/lists/${laneId}`, { fields: 'id,idBoard,closed' });
        if (lane?.id !== laneId || lane.idBoard !== boardId || lane.closed !== false) throw invalidResponse();
      }
      const cards = [];
      for (const card of list) {
        const history = await pages(cursor => read(`/1/cards/${card.cardId}/actions`,
          { filter: actionFilter, fields: 'id,type,date,data,idMemberCreator', member: 'false', memberCreator: 'false', ...cursor }),
        row => actionData(row, card.cardId, card.ticket === 25849));
        let entry = ingress(history, routing, card);
        const selected = selectedDesktopRoute(card, entry.entryActionId, config);
        if (selected) entry = ingress(history, routing, { ...card, ...selected });
        const desktopQaEvents = history.filter(event => event.desktopQa && event.at >= entry.entryAt)
          .map(({ id, at, author, desktopQa }) => ({ id, at, author, ...desktopQa }));
        const backendEvidenceEvents = [], backendEvidenceRequests = [];
        for (const { id, at, author, backend } of history) {
          if (!backend || !entry.entryAt || at < entry.entryAt || backend.ticket !== String(card.ticket)) continue;
          const { kind, ...fields } = backend;
          const collection = kind === 'request' ? backendEvidenceRequests : backendEvidenceEvents;
          collection.push({ id, at, author, ...fields });
        }
        cards.push({ ...card, ...selected, ...entry, ...(desktopQaEvents.length && { desktopQaEvents }),
          ...(backendEvidenceRequests.length && { backendEvidenceRequests }),
          ...(backendEvidenceEvents.length && { backendEvidenceEvents }) });
      }
      return { observedAt: new Date().toISOString(), boardId, laneId, cards };
    },
  };
}
