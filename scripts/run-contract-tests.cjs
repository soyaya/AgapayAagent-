// Runs the contract tests with the files passed explicitly. A bare `hardhat test` on this dependency tree loads the
// same seven files but registers the chai matchers too late for most of them (53 "Invalid Chai property" failures);
// naming the files avoids that. Extra CLI args (e.g. --grep) are forwarded.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const dir = path.join(__dirname, '..', 'test', 'contracts');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.cjs')).sort().map((f) => path.join('test', 'contracts', f));
const hh = require.resolve('hardhat/internal/cli/cli.js');
const r = spawnSync(process.execPath, [hh, 'test', '--config', 'hardhat.config.cjs', ...files, ...process.argv.slice(2)], { stdio: 'inherit', cwd: path.join(__dirname, '..') });
process.exit(r.status ?? 1);
