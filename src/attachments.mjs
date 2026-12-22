import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const IMAGE_EXTS = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);

export function isImagePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return IMAGE_EXTS.has(ext);
}

export function getImageMime(filePath) {
  return IMAGE_EXTS.get(path.extname(String(filePath || '')).toLowerCase()) || 'image/png';
}

export function loadAttachmentFromPath(rawPath, cwd = process.cwd()) {
  const cleaned = String(rawPath || '').trim().replace(/^["']|["']$/g, '');
  if (!cleaned) throw new Error('Path lampiran kosong.');
  const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(cwd, cleaned);
  if (!fs.existsSync(abs)) throw new Error(`File tidak ditemukan: ${cleaned}`);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`Bukan file: ${cleaned}`);

  const rel = path.relative(cwd, abs);
  const label = rel && !rel.startsWith('..') ? rel.replace(/\\/g, '/') : path.basename(abs);

  if (isImagePath(abs)) {
    if (st.size > 12 * 1024 * 1024) {
      throw new Error(`Gambar terlalu besar (${(st.size / 1024 / 1024).toFixed(1)} MB, maks 12 MB).`);
    }
    const buf = fs.readFileSync(abs);
    const mime = getImageMime(abs);
    return {
      kind: 'image',
      name: label,
      absPath: abs,
      sizeBytes: st.size,
      mime,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
    };
  }

  if (st.size > 512 * 1024) {
    throw new Error(`File teks terlalu besar (${Math.round(st.size / 1024)} KB, maks 512 KB).`);
  }
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 512).includes(0)) {
    throw new Error(`File biner non-gambar tidak didukung sebagai lampiran teks: ${label}`);
  }
  return {
    kind: 'file',
    name: label,
    absPath: abs,
    sizeBytes: st.size,
    text: buf.toString('utf8').slice(0, 16_000),
  };
}

/**
 * Capture an image currently in the OS clipboard and return an image attachment object, or null if none.
 */
export function readClipboardImage() {
  const tmpFile = path.join(os.tmpdir(), `nexa-clip-${Date.now()}.png`);
  try {
    if (process.platform === 'win32') {
      const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  $img.Save('${tmpFile.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output 'OK'
} elseif ([System.Windows.Forms.Clipboard]::ContainsData('PNG')) {
  $ms = [System.Windows.Forms.Clipboard]::GetData('PNG')
  $fs = [System.IO.File]::Create('${tmpFile.replace(/'/g, "''")}')
  $ms.CopyTo($fs)
  $fs.Close()
  Write-Output 'OK'
}
`;
      const res = spawnSync('powershell', ['-NoProfile', '-STA', '-Command', ps], {
        encoding: 'utf8',
        timeout: 4000,
      });
      if (res.status === 0 && res.stdout?.includes('OK') && fs.existsSync(tmpFile)) {
        const buf = fs.readFileSync(tmpFile);
        return {
          kind: 'image',
          name: `clipboard-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.png`,
          absPath: tmpFile,
          sizeBytes: buf.length,
          mime: 'image/png',
          dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
        };
      }
      return null;
    }

    if (process.platform === 'darwin') {
      const r1 = spawnSync('pngpaste', [tmpFile], { timeout: 3000 });
      if (r1.status !== 0) {
        const script = `try\nset theData to (the clipboard as «class PNGf»)\nset f to open for access POSIX file "${tmpFile}" with write permission\nwrite theData to f\nclose access f\non error\nreturn "ERR"\nend try`;
        spawnSync('osascript', ['-e', script], { timeout: 3000 });
      }
      if (fs.existsSync(tmpFile)) {
        const buf = fs.readFileSync(tmpFile);
        return {
          kind: 'image',
          name: `clipboard.png`,
          absPath: tmpFile,
          sizeBytes: buf.length,
          mime: 'image/png',
          dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
        };
      }
      return null;
    }

    // Linux (Wayland wl-paste or X11 xclip)
    const wl = spawnSync('wl-paste', ['--type', 'image/png'], { timeout: 3000 });
    if (wl.status === 0 && wl.stdout?.length) {
      return {
        kind: 'image',
        name: 'clipboard.png',
        absPath: '',
        sizeBytes: wl.stdout.length,
        mime: 'image/png',
        dataUrl: `data:image/png;base64,${wl.stdout.toString('base64')}`,
      };
    }
    const xc = spawnSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { timeout: 3000 });
    if (xc.status === 0 && xc.stdout?.length) {
      return {
        kind: 'image',
        name: 'clipboard.png',
        absPath: '',
        sizeBytes: xc.stdout.length,
        mime: 'image/png',
        dataUrl: `data:image/png;base64,${xc.stdout.toString('base64')}`,
      };
    }
    return null;
  } finally {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
  }
}

/**
 * If pasted text is just a file/image path (from drag & drop into terminal), extract it.
 */
export function detectDroppedFilePath(pastedText, cwd = process.cwd()) {
  const trimmed = String(pastedText || '').trim();
  if (!trimmed || trimmed.includes('\n')) return null;
  const unquoted = trimmed.replace(/^["']|["']$/g, '');
  if (!unquoted) return null;
  const looksLikePath = /^[A-Za-z]:[\\/]/.test(unquoted) || unquoted.startsWith('/') || unquoted.startsWith('./') || unquoted.startsWith('../');
  if (!looksLikePath && !isImagePath(unquoted)) return null;
  const abs = path.isAbsolute(unquoted) ? unquoted : path.resolve(cwd, unquoted);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
    return abs;
  }
  return null;
}
