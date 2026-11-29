#!/usr/bin/env node

/**
 * Skillyfiy npm postinstall script
 * Downloads the pre-compiled Go binary (sky) from GitHub Releases,
 * verifies its SHA-256 checksum, and extracts it into the bin directory.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const { execSync, execFileSync } = require('child_process');

const REPO = 'AgentNex/skillyfiy';
const pkg = require('../package.json');
const VERSION = pkg.version; // e.g. "0.4.0"
const TAG = 'v' + VERSION;

const binDir = path.join(__dirname, '..', 'bin');
const isWindows = process.platform === 'win32';
const binaryName = isWindows ? 'sky.exe' : 'sky';
const destBinaryPath = path.join(binDir, binaryName);

// 1. Detect Platform & Architecture
function detectTarget() {
  let os = '';
  if (process.platform === 'android' || (process.env.PREFIX && process.env.PREFIX.includes('termux')) || fs.existsSync('/data/data/com.termux')) {
    os = 'linux'; // Skillyfiy Go binary is statically compiled for linux and runs natively on Android/Termux
  } else if (process.platform === 'linux') {
    os = 'linux';
  } else if (process.platform === 'darwin') {
    os = 'darwin';
  } else if (process.platform === 'win32') {
    os = 'windows';
  } else {
    return null;
  }

  let arch = '';
  if (process.arch === 'x64') {
    arch = 'amd64';
  } else if (process.arch === 'arm64') {
    arch = 'arm64';
  } else {
    return null;
  }

  const format = os === 'windows' ? 'zip' : 'tar.gz';
  const filename = `skillyfiy_${os}_${arch}.${format}`;
  return { os, arch, format, filename };
}

// 2. HTTP Helper with redirect following
function fetchBuffer(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'skillyfiy-npm-installer' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (maxRedirects <= 0) {
          return reject(new Error('Too many HTTP redirects following: ' + url));
        }
        return resolve(fetchBuffer(res.headers.location, maxRedirects - 1));
      }

      if (res.statusCode !== 200) {
        return reject(new Error(`Failed to download ${url}: HTTP ${res.statusCode} ${res.statusMessage}`));
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// 3. Fallback pure JS ustar tar extractor
function extractTar(tarBuffer, targetFilename, destinationPath) {
  let offset = 0;
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.slice(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const name = header.slice(0, 100).toString('utf8').replace(/\0.*$/, '').trim();
    const sizeStr = header.slice(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;

    offset += 512;
    if (name === targetFilename || name.endsWith('/' + targetFilename)) {
      const fileContent = tarBuffer.slice(offset, offset + size);
      fs.writeFileSync(destinationPath, fileContent);
      return true;
    }

    offset += Math.ceil(size / 512) * 512;
  }
  return false;
}

async function main() {
  const targetInfo = detectTarget();

  if (!targetInfo) {
    console.warn(`\x1b[33m[WARN] Skillyfiy does not offer pre-built binaries for ${process.platform}/${process.arch}.\x1b[0m`);
    console.warn('Fallback: You can install Skillyfiy directly with Go:');
    console.warn('  go install github.com/' + REPO + '@latest\n');
    return;
  }

  console.log(`\x1b[34m[INFO] Installing Skillyfiy ${TAG} for ${targetInfo.os}/${targetInfo.arch}...\x1b[0m`);

  const archiveUrl = `https://github.com/${REPO}/releases/download/${TAG}/${targetInfo.filename}`;
  const checksumsUrl = `https://github.com/${REPO}/releases/download/${TAG}/skillyfiy_${VERSION}_checksums.txt`;

  if (!fs.existsSync(binDir)) {
    fs.mkdirSync(binDir, { recursive: true });
  }

  try {
    console.log(`[INFO] Downloading archive: ${archiveUrl}`);
    const archiveBuf = await fetchBuffer(archiveUrl);

    console.log(`[INFO] Downloading checksums: ${checksumsUrl}`);
    let expectedHash = null;
    try {
      const checksumsBuf = await fetchBuffer(checksumsUrl);
      const lines = checksumsBuf.toString('utf8').split('\n');
      for (const line of lines) {
        if (line.includes(targetInfo.filename)) {
          expectedHash = line.trim().split(/\s+/)[0];
          break;
        }
      }
    } catch (csErr) {
      console.warn(`\x1b[33m[WARN] Could not fetch checksums: ${csErr.message}. Skipping checksum validation.\x1b[0m`);
    }

    if (expectedHash) {
      const actualHash = crypto.createHash('sha256').update(archiveBuf).digest('hex');
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        throw new Error(
          `Checksum mismatch for ${targetInfo.filename}!\nExpected: ${expectedHash}\nActual:   ${actualHash}\nAborting due to potential file corruption or tampering.`
        );
      }
      console.log(`\x1b[32m[SUCCESS] SHA-256 checksum verified: ${actualHash}\x1b[0m`);
    }

    // Extract binary
    const tempFile = path.join(binDir, targetInfo.filename);
    fs.writeFileSync(tempFile, archiveBuf);

    let extracted = false;
    if (targetInfo.format === 'tar.gz') {
      try {
        execSync(`tar -xzf "${tempFile}" -C "${binDir}" "${binaryName}"`, { stdio: 'ignore' });
        extracted = fs.existsSync(destBinaryPath);
      } catch (_) {}

      if (!extracted) {
        const uncompressed = zlib.gunzipSync(archiveBuf);
        extracted = extractTar(uncompressed, binaryName, destBinaryPath);
      }
    } else if (targetInfo.format === 'zip') {
      try {
        execSync(`powershell -Command "Expand-Archive -Path '${tempFile}' -DestinationPath '${binDir}' -Force"`, { stdio: 'ignore' });
        extracted = fs.existsSync(destBinaryPath);
      } catch (_) {}
    }

    try { fs.unlinkSync(tempFile); } catch (_) {}

    if (!extracted || !fs.existsSync(destBinaryPath)) {
      throw new Error(`Failed to extract '${binaryName}' from ${targetInfo.filename}`);
    }

    if (!isWindows) {
      fs.chmodSync(destBinaryPath, 0o755);
    }

    // Provide the skillyfiy alias next to sky in the bin directory
    const aliasPath = path.join(binDir, isWindows ? 'skillyfiy.exe' : 'skillyfiy');
    try {
      if (!fs.existsSync(aliasPath)) {
        fs.copyFileSync(destBinaryPath, aliasPath);
        if (!isWindows) fs.chmodSync(aliasPath, 0o755);
      }
    } catch (_) {}

    // Verify binary execution
    try {
      const verOutput = execFileSync(destBinaryPath, ['--version'], { encoding: 'utf8' }).trim();
      console.log(`\x1b[32m[SUCCESS] Skillyfiy installed successfully: ${verOutput}\x1b[0m`);
    } catch (e) {
      console.log(`\x1b[32m[SUCCESS] Skillyfiy binary placed at ${destBinaryPath}\x1b[0m`);
    }
  } catch (err) {
    console.error(`\x1b[31m[ERROR] Skillyfiy postinstall failed: ${err.message}\x1b[0m`);
    console.error('You can download binaries manually from: https://github.com/' + REPO + '/releases');
  }
}

main().catch((err) => {
  console.error('\x1b[31m[ERROR]\x1b[0m', err);
});
