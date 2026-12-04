/**
 * Unit-test setup: keep the durable session stores out of `/app/data` (the
 * Docker default) and give each test process its own temporary files.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'session-stores-'));
process.env.SESSION_EPOCH_PATH = join(dir, 'session-epoch.json');
process.env.SESSION_REVOCATIONS_PATH = join(dir, 'session-revocations.json');

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
