import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { trelloAuthorization } from './live-trello.mjs';

const id = /^[0-9a-f]{24}$/;
const maxBytes = 10 * 1024 * 1024;
const pdfHeader = Buffer.from('%PDF-');
const invalid = () => new Error('No se pudo verificar el PDF adjunto a la devolución de Trello.');
const invalidImage = () => new Error('No se pudo verificar la captura adjunta a la devolución de Trello.');
export const maxQaImageBytes = 4 * 1024 * 1024;
export const maxQaGifFrames = 8;
const imageFormats = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const renderGifScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$source = [IO.MemoryStream]::new([Convert]::FromBase64String([Console]::ReadLine()))
$image = [Drawing.Image]::FromStream($source, $false, $true)
try {
  $time = [Drawing.Imaging.FrameDimension]::Time
  $count = $image.GetFrameCount($time)
  if ($count -lt 1 -or $count -gt 2000) { throw 'GIF frame count' }
  $delays = if ($image.PropertyIdList -contains 20736) { $image.GetPropertyItem(20736).Value } else { $null }
  $samples = [Math]::Min($count, ${maxQaGifFrames})
  $selected = [Collections.Generic.HashSet[int]]::new()
  for ($sample = 0; $sample -lt $samples; $sample++) {
    [void]$selected.Add([int][Math]::Round($sample * ($count - 1) / [Math]::Max(1, $samples - 1)))
  }
  $scale = [Math]::Min(1.0, [Math]::Min(1600 / $image.Width, 1000 / $image.Height))
  $width = [Math]::Max(1, [int]($image.Width * $scale))
  $height = [Math]::Max(1, [int]($image.Height * $scale))
  $atMs = 0
  $frames = @(for ($index = 0; $index -lt $count; $index++) {
    if ($selected.Contains($index)) {
      [void]$image.SelectActiveFrame($time, $index)
      $bitmap = [Drawing.Bitmap]::new($image, $width, $height)
      $png = [IO.MemoryStream]::new()
      try {
        $bitmap.Save($png, [Drawing.Imaging.ImageFormat]::Png)
        if ($png.Length -gt ${maxQaImageBytes}) { throw 'GIF rendered frame size' }
        @{ index = $index; atMs = $atMs; base64 = [Convert]::ToBase64String($png.ToArray()) }
      } finally { $png.Dispose(); $bitmap.Dispose() }
    }
    $delay = if ($delays.Length -ge ($index + 1) * 4) { [BitConverter]::ToUInt32($delays, $index * 4) } else { 0 }
    $atMs += if ($delay -gt 1 -and $delay -le 65535) { 10 * $delay } else { 100 }
  })
  [Console]::Write((ConvertTo-Json -InputObject $frames -Compress))
} finally { $image.Dispose(); $source.Dispose() }`;

export function isQaPdf(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length <= maxBytes && bytes.subarray(0, pdfHeader.length).equals(pdfHeader);
}

export function qaImageExtension(bytes, mimeType) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > maxQaImageBytes) return null;
  if (mimeType === 'image/png' && bytes.subarray(0, 8).equals(pngHeader)) return 'png';
  if (mimeType === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
  if (mimeType === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (mimeType === 'image/gif' && /^(?:GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6))) {
    const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
    if (width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 8_388_608) return 'gif';
  }
  return null;
}

export async function renderQaGifFrames(bytes) {
  const invalidGif = () => new Error('No se pudo verificar la secuencia del GIF de QA.');
  if (qaImageExtension(bytes, 'image/gif') !== 'gif' || process.platform !== 'win32' ||
      !/^[A-Za-z]:\\[^\r\n]+$/.test(process.env.SystemRoot ?? '')) throw invalidGif();
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encodedScript = Buffer.from(renderGifScript, 'utf16le').toString('base64');
  try {
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
        { windowsHide: true, timeout: 45_000, maxBuffer: 48 * 1024 * 1024 },
        (error, output) => error ? reject(error) : resolve(output));
      child.stdin.on('error', reject);
      child.stdin.end(`${bytes.toString('base64')}\n`);
    });
    const frames = JSON.parse(stdout);
    if (!Array.isArray(frames) || frames.length < 1 || frames.length > maxQaGifFrames ||
        frames[0].index !== 0 || frames[0].atMs !== 0) throw invalidGif();
    return frames.map(({ index, atMs, base64 }, order) => {
      const previous = frames[order - 1];
      if (!Number.isInteger(index) || index >= 2000 || !Number.isSafeInteger(atMs) ||
          (previous && (index <= previous.index || atMs <= previous.atMs))) throw invalidGif();
      const frame = Buffer.from(base64, 'base64');
      if (qaImageExtension(frame, 'image/png') !== 'png') throw invalidGif();
      return { index, atMs, bytes: frame };
    });
  } catch { throw invalidGif(); }
}

async function readBounded(response, limit, invalidAttachment) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw invalidAttachment();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw invalidAttachment();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readAttachment(cardId, attachmentId, limit, mimeAllowed, invalidAttachment,
  { fetchImpl = fetch, authorize = trelloAuthorization } = {}) {
  if (!id.test(cardId ?? '') || !id.test(attachmentId ?? '')) throw invalidAttachment();
  const path = `https://api.trello.com/1/cards/${cardId}/attachments/${attachmentId}`;
  const authorization = await authorize();
  const read = url => fetchImpl(url, { method: 'GET', redirect: 'error',
    headers: { authorization }, signal: AbortSignal.timeout(20_000) });
  const response = await read(path + '?fields=id,name,bytes,mimeType,isUpload');
  const { id: returnedId, name, bytes, mimeType, isUpload } = JSON.parse(await readBounded(response, 16_384, invalidAttachment));
  if (returnedId !== attachmentId || !mimeAllowed(mimeType) || isUpload !== true ||
      !Number.isSafeInteger(bytes) || bytes < 5 || bytes > limit ||
      typeof name !== 'string' || !name || name.length > 260 || name === '.' || name === '..' || /[\\/\x00-\x1f\x7f]/u.test(name))
    throw invalidAttachment();
  const payload = await readBounded(await read(path + '/download/' + encodeURIComponent(name)), bytes, invalidAttachment);
  if (payload.length !== bytes) throw invalidAttachment();
  return { bytes: payload, mimeType };
}

export async function readQaPdf(cardId, attachmentId, options) {
  const { bytes } = await readAttachment(cardId, attachmentId, maxBytes, mime => mime === 'application/pdf', invalid, options);
  if (!isQaPdf(bytes)) throw invalid();
  return bytes;
}

export async function readQaImage(cardId, attachmentId, options) {
  const image = await readAttachment(cardId, attachmentId, maxQaImageBytes, mime => imageFormats.has(mime), invalidImage, options);
  if (!qaImageExtension(image.bytes, image.mimeType)) throw invalidImage();
  return image;
}
