import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgJsonPath = path.resolve(__dirname, '..', '..', 'package.json');
const pkgMeta = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

export const PKG_VERSION = String(pkgMeta.version || '0.0.0');
export const USER_AGENT = `sculta-lookdev/${PKG_VERSION} (https://github.com/zh1end92/sculta-lookdev)`;
