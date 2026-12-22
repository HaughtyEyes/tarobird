import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs the production verification/withdrawal code on macOS. AppDelegate and
// the Capacitor plugin are compiled separately by the iOS build gate.
const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(path.join(process.env.TAROBOT_ACCEPTANCE_TMPDIR || os.tmpdir(), 'official-push-'));
try {
  const binary = path.join(temp, 'official-push-tests');
  execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-swift-version', '5',
    path.join(client, 'ios/App/App/OfficialPushCore.swift'),
    path.join(client, 'ios/tests/OfficialPushCoreTests.swift'), '-o', binary,
  ], { stdio: 'inherit' });
  execFileSync(binary, [], { stdio: 'inherit' });
} finally { rmSync(temp, { recursive: true, force: true }); }
