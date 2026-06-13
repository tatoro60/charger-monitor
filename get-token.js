#!/usr/bin/env node
/*
 * One-time helper: get a Google OAuth REFRESH TOKEN for your own account,
 * so the monitor can write to YOUR Drive.
 *
 * Usage:
 *   node get-token.js [path-to-oauth-client.json]
 * If no path is given, it uses the newest ~/Downloads/client_secret*.json.
 *
 * It opens a Google consent URL, you click Allow (bypass the "unverified app"
 * warning for your own account), and it prints CLIENT_ID / CLIENT_SECRET /
 * REFRESH_TOKEN to paste into GitHub Secrets.
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execSync } = require('node:child_process');
const { google } = require('googleapis');

const SCOPE = 'https://www.googleapis.com/auth/drive.file'; // app manages only files it creates
const PORT = 4567;
const REDIRECT = `http://localhost:${PORT}`;

function loadClient() {
  let file = process.argv[2];
  if (!file) {
    const dir = path.join(os.homedir(), 'Downloads');
    const cands = fs.readdirSync(dir).filter((f) => f.startsWith('client_secret') && f.endsWith('.json'));
    if (!cands.length) {
      console.error('No client JSON given and none found in ~/Downloads (client_secret*.json).');
      console.error('Run:  node get-token.js /path/to/your/oauth-client.json');
      process.exit(1);
    }
    file = path.join(dir, cands.sort().pop());
  }
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = j.installed || j.web || j;
  if (!c.client_id || !c.client_secret) { console.error('client_id/client_secret not found in', file); process.exit(1); }
  console.log('Using client JSON:', file);
  return c;
}

async function main() {
  const c = loadClient();
  const oauth = new google.auth.OAuth2(c.client_id, c.client_secret, REDIRECT);
  const authUrl = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: [SCOPE] });

  console.log('\n1) A browser will open. Pick your Google account.');
  console.log('2) You may see "Google hasn’t verified this app" — click "Advanced" → "Go to Team Chargers Script (unsafe)".');
  console.log('3) Click Allow.\n');
  console.log('If the browser does not open, paste this URL manually:\n' + authUrl + '\n');
  try { execSync(`open "${authUrl}"`); } catch {}

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, REDIRECT);
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.end(code ? 'Done — you can close this tab and return to the terminal.' : 'No code received: ' + err);
      server.close();
      code ? resolve(code) : reject(new Error(err || 'no code'));
    }).listen(PORT);
  });

  const { tokens } = await oauth.getToken(code);
  if (!tokens.refresh_token) {
    console.error('\nNo refresh_token returned. Revoke prior access at https://myaccount.google.com/permissions and re-run.');
    process.exit(1);
  }
  // Save locally (git-ignored) so the monitor can be tested without pasting secrets.
  const outFile = path.join(__dirname, 'oauth-tokens.json');
  fs.writeFileSync(outFile, JSON.stringify({
    GOOGLE_CLIENT_ID: c.client_id,
    GOOGLE_CLIENT_SECRET: c.client_secret,
    GOOGLE_REFRESH_TOKEN: tokens.refresh_token,
  }, null, 2));

  console.log('\n✅ Refresh token obtained and saved to oauth-tokens.json (git-ignored).');
  console.log('\n================  ALSO PASTE THESE INTO GITHUB SECRETS LATER  ================\n');
  console.log('GOOGLE_CLIENT_ID      =', c.client_id);
  console.log('GOOGLE_CLIENT_SECRET  =', c.client_secret);
  console.log('GOOGLE_REFRESH_TOKEN  =', tokens.refresh_token);
  console.log('\n============================================================================');
}

main().catch((e) => { console.error('failed:', e.message); process.exit(1); });
