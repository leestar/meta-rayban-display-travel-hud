#!/usr/bin/env node
// Generate an AUTH_PASSWORD_HASH env-var line for server.js.
//
//   node scripts/hash-password.js 'mypassword' >> .env
//   node scripts/hash-password.js              # prompts interactively
//
// Diagnostics go to stderr; only the env-var line goes to stdout, so the
// redirect form above writes exactly one line to .env.

import crypto from 'node:crypto';
import readline from 'node:readline';

const PARAMS = { N: 32768, r: 8, p: 1 };
const KEYLEN = 32;
const SALTLEN = 16;

function hash(password) {
  const salt = crypto.randomBytes(SALTLEN);
  const key = crypto.scryptSync(password, salt, KEYLEN, {
    N: PARAMS.N, r: PARAMS.r, p: PARAMS.p, maxmem: 64 << 20,
  });
  return `scrypt$N=${PARAMS.N},r=${PARAMS.r},p=${PARAMS.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

function promptPassword() {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    process.stderr.write('Password: ');
    rl.question('', (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
    rl.on('SIGINT', () => { rl.close(); reject(new Error('cancelled')); });
  });
}

async function main() {
  let password = process.argv[2];
  if (!password) {
    if (!process.stdin.isTTY) {
      process.stderr.write('error: no password argument and stdin is not a TTY\n');
      process.exit(2);
    }
    password = await promptPassword();
  }
  if (!password) {
    process.stderr.write('error: empty password\n');
    process.exit(2);
  }
  process.stdout.write(`AUTH_PASSWORD_HASH=${hash(password)}\n`);
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
