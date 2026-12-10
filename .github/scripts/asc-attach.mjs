// Adds one file to the App Review Information of an app's iOS version. It never submits anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH, APP_ID, FILE } = process.env;
const KEY = fs.readFileSync(ASC_KEY_PATH, 'utf8');
const b64u = b => Buffer.from(b).toString('base64url');
function jwt() {
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64u(JSON.stringify({ iss: ASC_ISSUER_ID, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: KEY, dsaEncoding: 'ieee-p1363' });
  return head + '.' + body + '.' + b64u(sig);
}
const redact = s => s.replace(/[^\s"'<>]+@[^\s"'<>]+/g, '[email]');
async function api(method, p, body) {
  const r = await fetch('https://api.appstoreconnect.apple.com' + p, {
    method, headers: { Authorization: 'Bearer ' + jwt(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${redact(text).slice(0, 1500)}`);
  return text ? JSON.parse(text) : null;
}

const versions = (await api('GET', `/v1/apps/${APP_ID}/appStoreVersions?filter[platform]=IOS&limit=5`)).data;
const version = versions.find(v => v.attributes.appStoreState !== 'READY_FOR_SALE');
if (!version) throw new Error('No iOS version is being prepared.');
const detail = (await api('GET', `/v1/appStoreVersions/${version.id}/appStoreReviewDetail`)).data;
const list = async () => (await api('GET', `/v1/appStoreReviewDetails/${detail.id}/appStoreReviewAttachments`)).data;

if (process.env.CHECK_ONLY) {
  for (const a of await list()) console.log('attachment', a.attributes.fileName, a.attributes.fileSize, a.attributes.assetDeliveryState?.state);
  process.exit(0);
}
const name = path.basename(FILE);
const bytes = fs.readFileSync(FILE);
console.log('version', version.attributes.versionString, version.attributes.appStoreState, '- file', name, bytes.length);

const stuck = (await list()).find(a => a.attributes.fileName === name);
if (stuck && stuck.attributes.assetDeliveryState?.state === 'COMPLETE') console.log('already attached');
else {
  if (stuck) { await api('DELETE', `/v1/appStoreReviewAttachments/${stuck.id}`); console.log('removed a stuck upload'); }
  const made = (await api('POST', '/v1/appStoreReviewAttachments', { data: {
    type: 'appStoreReviewAttachments',
    attributes: { fileName: name, fileSize: bytes.length },
    relationships: { appStoreReviewDetail: { data: { type: 'appStoreReviewDetails', id: detail.id } } },
  } })).data;
  for (const op of made.attributes.uploadOperations) {
    const r = await fetch(op.url, {
      method: op.method,
      headers: Object.fromEntries(op.requestHeaders.map(h => [h.name, h.value])),
      body: bytes.subarray(op.offset, op.offset + op.length),
    });
    if (!r.ok) throw new Error('upload part failed: ' + r.status);
  }
  await api('PATCH', `/v1/appStoreReviewAttachments/${made.id}`, { data: {
    type: 'appStoreReviewAttachments', id: made.id,
    attributes: { uploaded: true, sourceFileChecksum: crypto.createHash('md5').update(bytes).digest('hex') },
  } });
}

let state;
for (let i = 0; i < 60; i++) {
  state = (await list()).find(a => a.attributes.fileName === name)?.attributes.assetDeliveryState?.state;
  console.log('delivery:', state);
  if (state === 'COMPLETE' || state === 'FAILED') break;
  await new Promise(r => setTimeout(r, 10000));
}
if (state !== 'COMPLETE') process.exit(1);
