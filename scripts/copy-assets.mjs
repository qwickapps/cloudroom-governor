// Copy the web UI pages next to the compiled server and make the CLI executable.
import fs from 'node:fs';
fs.mkdirSync('dist/web', { recursive: true });
for (const f of ['dashboard.html', 'settings.html']) fs.copyFileSync(`src/web/${f}`, `dist/web/${f}`);
fs.chmodSync('dist/cli/main.js', 0o755);
