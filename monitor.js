#!/usr/bin/env node
/*
 * Serverless Team Energy charger monitor — one run = one snapshot of all
 * connectors, appended to an hourly JSON file on Google Drive.
 *
 * Built for GitHub Actions (cron every 5 min). Storage uses Read-Append-Write
 * batched into 1-hour files under:  API_Logs/YYYY-MM-DD/log_HH.json
 *
 * Env vars (OAuth as you — files land in YOUR Drive):
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
 *   DRIVE_ROOT_FOLDER  = name of the Drive folder (default "API_Logs", app creates it)
 *   TZ_OFFSET_HOURS    = local hour offset for file naming (default 4 = Armenia)
 *
 * Run locally with no GOOGLE_REFRESH_TOKEN to DRY-RUN the fetch (prints counts,
 * writes nothing to Drive).
 */
'use strict';

const TE_API = 'https://api.teamenergy.am';
const UA = 'Mozilla/5.0 (Linux; Android 11) Mobile';
const ROOT = process.env.DRIVE_ROOT_FOLDER || 'API_Logs';
const TZ = Number(process.env.TZ_OFFSET_HOURS ?? 4);

// ---------- HTTP helpers -----------------------------------------------------
async function jpost(p, body, token) {
  const headers = { 'Content-Type': 'application/json', 'User-Agent': UA };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(TE_API + p, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error(`POST ${p} -> HTTP ${r.status}`);
  return r.json();
}

// ---------- Team Energy fetch -> flat connector records ----------------------
const TE_STATUS = { '1': 'free', '2': 'occupied', '4': 'maintenance', '6': 'charging' };

async function fetchTeamEnergy(ts) {
  const login = await jpost('/UserManagement/Login',
    { deviceInfo: {}, phoneNumber: null, password: null, guestMode: true });
  const token = login.access_token;
  if (!token) throw new Error('no access_token from guest login');

  const cps = (await jpost('/ChargePoint/Search', {}, token)).data || [];
  const out = [];
  for (const cp of cps) {
    const infos = Array.isArray(cp.chargePointInfos) && cp.chargePointInfos.length
      ? cp.chargePointInfos
      : [{ chargePointId: null, stationName: null, connectors: cp.connectors || [] }];
    for (const st of infos) {
      for (const c of st.connectors || []) {
        out.push({
          ts,
          operator: 'teamenergy',
          location_id: cp.chargePointId ?? null,
          location_name: cp.name ?? null,
          address: cp.address ?? null,
          lat: cp.latitude ?? null,
          lng: cp.longitude ?? null,
          station_id: st.chargePointId ?? null,
          station_name: st.stationName ?? null,
          connector_id: c.connectorId ?? null,
          connector_no: c.connectorNumber ?? null,
          connector_type: c.connectorType ?? null,
          power_kw: c.power ?? null,
          price: c.price ?? null,
          status_code: String(c.status),
          status: TE_STATUS[String(c.status)] || `status_${c.status}`,
          state_of_battery: c.stateOfBattery ?? null,   // car's SoC % (0 when not reported)
          status_text: c.statusDescription ?? null,
        });
      }
    }
  }
  return out;
}

// ---------- Google Drive: Read-Append-Write hourly file ----------------------
// Auth = OAuth as YOU (refresh token), so files are owned by you and use your
// Drive quota. (Service accounts have no quota on personal Drive — can't write.)
async function driveClient() {
  const { google } = require('googleapis');
  const o = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
  o.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
  return google.drive({ version: 'v3', auth: o });
}
const Q = (s) => s.replace(/'/g, "\\'");

async function findChild(drive, name, parentId, isFolder) {
  let q = `name='${Q(name)}' and trashed=false`;
  if (isFolder) q += ` and mimeType='application/vnd.google-apps.folder'`;
  if (parentId) q += ` and '${parentId}' in parents`;
  const r = await drive.files.list({
    q, fields: 'files(id,name)', spaces: 'drive',
    includeItemsFromAllDrives: true, supportsAllDrives: true, pageSize: 1,
  });
  return r.data.files[0] || null;
}
async function ensureFolder(drive, name, parentId) {
  const f = await findChild(drive, name, parentId, true);
  if (f) return f.id;
  const r = await drive.files.create({
    requestBody: { name, mimeType: 'application/vnd.google-apps.folder', ...(parentId ? { parents: [parentId] } : {}) },
    fields: 'id', supportsAllDrives: true,
  });
  return r.data.id;
}

async function appendToDrive(records, dateStr, hourStr) {
  const drive = await driveClient();
  const rootId = await ensureFolder(drive, ROOT, null);   // the folder you shared with the service account
  const dayId = await ensureFolder(drive, dateStr, rootId);
  const fileName = `log_${hourStr}.json`;
  const existing = await findChild(drive, fileName, dayId, false);

  let arr = [];
  if (existing) {
    const dl = await drive.files.get(
      { fileId: existing.id, alt: 'media', supportsAllDrives: true },
      { responseType: 'text' });
    try { arr = JSON.parse(typeof dl.data === 'string' ? dl.data : JSON.stringify(dl.data)); } catch { arr = []; }
    if (!Array.isArray(arr)) arr = [];
  }
  arr.push(...records);

  const media = { mimeType: 'application/json', body: JSON.stringify(arr) };
  if (existing) await drive.files.update({ fileId: existing.id, media, supportsAllDrives: true });
  else await drive.files.create({ requestBody: { name: fileName, parents: [dayId] }, media, fields: 'id', supportsAllDrives: true });

  return { file: `${ROOT}/${dateStr}/${fileName}`, totalInFile: arr.length, added: records.length };
}

// ---------- main -------------------------------------------------------------
async function main() {
  const ts = new Date().toISOString();
  const local = new Date(Date.now() + TZ * 3600 * 1000);   // local time for file naming
  const dateStr = local.toISOString().slice(0, 10);
  const hourStr = String(local.getUTCHours()).padStart(2, '0');

  let records;
  try {
    records = await fetchTeamEnergy(ts);
  } catch (e) {
    console.error('Team Energy fetch failed:', e.message);
    process.exit(1);
  }
  console.log(`[${ts}] collected ${records.length} connector records`);
  if (!records.length) { console.error('No records; skipping write.'); process.exit(1); }

  if (!process.env.GOOGLE_REFRESH_TOKEN) {
    console.log(`DRY RUN (no GOOGLE_REFRESH_TOKEN set). Would append to ${ROOT}/${dateStr}/log_${hourStr}.json`);
    return;
  }
  const res = await appendToDrive(records, dateStr, hourStr);
  console.log(`Appended ${res.added} -> ${res.file} (file now has ${res.totalInFile} records)`);
}

main().catch((e) => { console.error('fatal:', e.message); process.exit(1); });
