// Applies migrations to the test database (DATABASE_URL_TEST). Works on Windows and Linux.
import 'dotenv/config';
import { spawnSync } from 'node:child_process';

const url = process.env.DATABASE_URL_TEST;
if (!url) {
  console.error('DATABASE_URL_TEST is not set in .env');
  process.exit(1);
}
const r = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, DATABASE_URL: url },
});
process.exit(r.status ?? 1);
