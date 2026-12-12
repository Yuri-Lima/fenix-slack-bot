// Copy Fenix's database while it runs, for scripts/vps.sh backup: a plain copy of a database in WAL mode can catch
// it halfway through a write. Usage: node scripts/db-snapshot.js <file>. Nothing is written when there is no database
// yet. To restore, stop Fenix and put the copy in place of data/<config.database>.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { config, resolvePath } from '../config.js';

const [out] = process.argv.slice(2);
if (!out) {
  console.error('Usage: node scripts/db-snapshot.js <file>');
  process.exit(1);
}
const path = join(resolvePath(config.dataDir), config.database);
if (existsSync(path)) {
  const database = new DatabaseSync(path);
  await backup(database, out);
  database.close();
}
