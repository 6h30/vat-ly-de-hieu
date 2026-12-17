// Fills the App Store Connect record through the API from store/store.json and store/shots/.
// Safe to run again. Each step is isolated. It submits for review only when SUBMIT is true.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH, APP_ID, BUILD_NUMBER, COPY_FROM_APP, OVERWRITE_NOTES } = process.env;
const STORE = JSON.parse(fs.readFileSync('store/store.json', 'utf8'));
const IOS = STORE.ios, LOCALE = STORE.locale || 'vi';
const KEY = fs.readFileSync(ASC_KEY_PATH, 'utf8');
const b64u = b => Buffer.from(b).toString('base64url');
let token = '', tokenAt = 0;
function jwt() {
  if (token && Date.now() - tokenAt < 600000) return token;
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64u(JSON.stringify({ iss: ASC_ISSUER_ID, iat: now, exp: now + 1000, aud: 'appstoreconnect-v1' }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: KEY, dsaEncoding: 'ieee-p1363' });
  token = head + '.' + body + '.' + b64u(sig); tokenAt = Date.now(); return token;
}
async function api(method, p, body) {
  const r = await fetch('https://api.appstoreconnect.apple.com' + p, {
    method, headers: { Authorization: 'Bearer ' + jwt(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch { }
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${text.slice(0, 2000)}`);
  return j;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
async function step(name, fn) { try { console.log('== ' + name); await fn(); console.log('   ok'); } catch (e) { failed++; console.log('   FAILED: ' + e.message); } }
const rel = (type, id) => ({ data: { type, id } });

async function upload(kind, relName, relData, file) {
  const buf = fs.readFileSync(file);
  const created = await api('POST', `/v1/${kind}`, { data: { type: kind, attributes: { fileName: path.basename(file), fileSize: buf.length }, relationships: { [relName]: relData } } });
  const id = created.data.id;
  for (const op of created.data.attributes.uploadOperations) {
    const headers = {}; for (const h of op.requestHeaders) headers[h.name] = h.value;
    const r = await fetch(op.url, { method: op.method, headers, body: buf.subarray(op.offset, op.offset + op.length) });
    if (!r.ok) throw new Error('chunk upload failed ' + r.status);
  }
  await api('PATCH', `/v1/${kind}/${id}`, { data: { type: kind, id, attributes: { uploaded: true, sourceFileChecksum: crypto.createHash('md5').update(buf).digest('hex') } } });
  for (let i = 0; i < 40; i++) {
    const st = (await api('GET', `/v1/${kind}/${id}`)).data.attributes.assetDeliveryState;
    if (st?.state === 'COMPLETE') { console.log('  ', path.basename(file), 'COMPLETE'); return; }
    if (st?.state === 'FAILED') throw new Error(path.basename(file) + ' ' + JSON.stringify(st.errors).slice(0, 300));
    await sleep(3000);
  }
  throw new Error(path.basename(file) + ' timed out');
}

const EDITABLE = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED'];
let versionId, appInfoId, locId;

const versions = (await api('GET', `/v1/apps/${APP_ID}/appStoreVersions?filter[platform]=IOS&limit=10`)).data;
for (const v of versions) console.log('version', v.attributes.versionString, v.attributes.appStoreState);
let version = versions.find(v => EDITABLE.includes(v.attributes.appStoreState));
// Create the next version only when store.json names one that does not exist yet.
if (!version && STORE.version && !versions.some(v => v.attributes.versionString === STORE.version)) {
  version = (await api('POST', '/v1/appStoreVersions', { data: { type: 'appStoreVersions', attributes: { platform: 'IOS', versionString: STORE.version }, relationships: { app: rel('apps', APP_ID) } } })).data;
  versions.push(version);
  console.log('created version', STORE.version);
}
// Never fall back to another version: that could be the one that is live or in review.
if (!version) { console.log('No editable version: create the next version in App Store Connect first.'); process.exit(1); }
versionId = version.id;

await step('version: automatic release after approval, copyright', async () => {
  const attributes = { releaseType: 'AFTER_APPROVAL' };
  if (STORE.version) attributes.versionString = STORE.version;
  if (STORE.copyright) attributes.copyright = STORE.copyright;
  await api('PATCH', `/v1/appStoreVersions/${versionId}`, { data: { type: 'appStoreVersions', id: versionId, attributes } });
});

await step('version texts (' + LOCALE + ')', async () => {
  const list = (await api('GET', `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`)).data;
  let loc = list.find(l => l.attributes.locale === LOCALE);
  const attributes = { description: IOS.description, keywords: IOS.keywords, supportUrl: STORE.supportUrl, promotionalText: IOS.promo || '' };
  if (versions.length > 1 && IOS.whatsNew) attributes.whatsNew = IOS.whatsNew;
  if (loc) await api('PATCH', `/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: 'appStoreVersionLocalizations', id: loc.id, attributes } });
  else loc = (await api('POST', '/v1/appStoreVersionLocalizations', { data: { type: 'appStoreVersionLocalizations', attributes: { locale: LOCALE, ...attributes }, relationships: { appStoreVersion: rel('appStoreVersions', versionId) } } })).data;
  locId = loc.id;
});

await step('categories, subtitle, privacy URL', async () => {
  const infos = (await api('GET', `/v1/apps/${APP_ID}/appInfos`)).data;
  const info = infos.find(i => EDITABLE.includes(i.attributes.appStoreState || i.attributes.state)) || infos[0];
  appInfoId = info.id;
  const relationships = { primaryCategory: rel('appCategories', IOS.primaryCategory) };
  if (IOS.secondaryCategory) relationships.secondaryCategory = rel('appCategories', IOS.secondaryCategory);
  await api('PATCH', `/v1/appInfos/${appInfoId}`, { data: { type: 'appInfos', id: appInfoId, relationships } });
  const locs = (await api('GET', `/v1/appInfos/${appInfoId}/appInfoLocalizations`)).data;
  const loc = locs.find(l => l.attributes.locale === LOCALE) || locs[0];
  await api('PATCH', `/v1/appInfoLocalizations/${loc.id}`, { data: { type: 'appInfoLocalizations', id: loc.id, attributes: { subtitle: IOS.subtitle, privacyPolicyUrl: STORE.privacyUrl } } });
});

// Declarations are made only when store.json states them (the owner has confirmed them).
if (typeof IOS.thirdPartyContent === 'boolean') await step('content rights', async () => {
  await api('PATCH', `/v1/apps/${APP_ID}`, { data: { type: 'apps', id: APP_ID, attributes: { contentRightsDeclaration: IOS.thirdPartyContent ? 'USES_THIRD_PARTY_CONTENT' : 'DOES_NOT_USE_THIRD_PARTY_CONTENT' } } });
});
else console.log('== content rights: not stated in store.json, skipped');

if (IOS.ageRating) await step('age rating', async () => {
  const d = (await api('GET', `/v1/appInfos/${appInfoId}/ageRatingDeclaration`)).data;
  await api('PATCH', `/v1/ageRatingDeclarations/${d.id}`, { data: { type: 'ageRatingDeclarations', id: d.id, attributes: IOS.ageRating } });
});
else console.log('== age rating: not stated in store.json, skipped');

const SETS = [['APP_IPHONE_67', 'store/shots/iphone'], ['APP_IPAD_PRO_3GEN_129', 'store/shots/ipad']];
for (const [type, dir] of SETS) await step('screenshots ' + type, async () => {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.png')).sort() : [];
  if (!files.length) throw new Error('no png in ' + dir);
  const sets = (await api('GET', `/v1/appStoreVersionLocalizations/${locId}/appScreenshotSets`)).data;
  let set = sets.find(s => s.attributes.screenshotDisplayType === type);
  if (!set) set = (await api('POST', '/v1/appScreenshotSets', { data: { type: 'appScreenshotSets', attributes: { screenshotDisplayType: type }, relationships: { appStoreVersionLocalization: rel('appStoreVersionLocalizations', locId) } } })).data;
  const have = (await api('GET', `/v1/appScreenshotSets/${set.id}/appScreenshots`)).data;
  if (have.length) { console.log('   already has', have.length, '- left as they are'); return; }
  for (const f of files) await upload('appScreenshots', 'appScreenshotSet', rel('appScreenshotSets', set.id), path.join(dir, f));
});

await step('App Review information', async () => {
  let cur = null; try { cur = (await api('GET', `/v1/appStoreVersions/${versionId}/appStoreReviewDetail`)).data; } catch { }
  const attributes = { demoAccountRequired: false };
  if (COPY_FROM_APP) {
    const others = (await api('GET', `/v1/apps/${COPY_FROM_APP}/appStoreVersions?filter[platform]=IOS&limit=5`)).data;
    for (const v of others) {
      try {
        const a = (await api('GET', `/v1/appStoreVersions/${v.id}/appStoreReviewDetail`)).data?.attributes;
        if (a) { for (const k of ['contactFirstName', 'contactLastName', 'contactPhone', 'contactEmail']) attributes[k] = a[k]; console.log('   contact copied (not shown)'); break; }
      } catch { }
    }
  }
  if (cur?.attributes.notes && OVERWRITE_NOTES !== 'true') console.log('   notes already exist and are kept. Current notes:\n' + cur.attributes.notes);
  else attributes.notes = IOS.reviewNotes;
  if (cur) await api('PATCH', `/v1/appStoreReviewDetails/${cur.id}`, { data: { type: 'appStoreReviewDetails', id: cur.id, attributes } });
  else await api('POST', '/v1/appStoreReviewDetails', { data: { type: 'appStoreReviewDetails', attributes, relationships: { appStoreVersion: rel('appStoreVersions', versionId) } } });
});

if (BUILD_NUMBER) await step('attach build ' + BUILD_NUMBER, async () => {
  let b;
  for (let i = 0; i < 60; i++) { // App Store Connect needs some minutes to process an upload
    b = (await api('GET', `/v1/builds?filter[app]=${APP_ID}&filter[version]=${BUILD_NUMBER}&limit=5`)).data[0];
    if (b && b.attributes.processingState !== 'PROCESSING') break;
    await sleep(30000);
  }
  if (b?.attributes.processingState !== 'VALID') throw new Error('build not ready: ' + (b?.attributes.processingState || 'not found'));
  await api('PATCH', `/v1/appStoreVersions/${versionId}`, { data: { type: 'appStoreVersions', id: versionId, relationships: { build: rel('builds', b.id) } } });
});

// In-app purchases: review note and review screenshot only. Price and availability are the owner's choice.
for (const item of STORE.iap || []) await step('in-app purchase ' + item.productId, async () => {
  const found = (await api('GET', `/v1/apps/${APP_ID}/inAppPurchasesV2?filter[productId]=${encodeURIComponent(item.productId)}`)).data[0];
  if (!found) throw new Error('product not found: create it in App Store Connect first');
  if (item.reviewNote) await api('PATCH', `/v2/inAppPurchases/${found.id}`, { data: { type: 'inAppPurchases', id: found.id, attributes: { reviewNote: item.reviewNote } } });
  const shot = await api('GET', `/v2/inAppPurchases/${found.id}/appStoreReviewScreenshot`).catch(() => null);
  if (!shot?.data && item.screenshot) await upload('inAppPurchaseAppStoreReviewScreenshots', 'inAppPurchaseV2', rel('inAppPurchases', found.id), item.screenshot);
});

if (process.env.SUBMIT === 'true') {
  if (failed) console.log('== submit: skipped because an earlier step failed');
  else await step('submit for review', async () => {
    const open = (await api('GET', `/v1/reviewSubmissions?filter[app]=${APP_ID}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW`)).data[0];
    const sub = open || (await api('POST', '/v1/reviewSubmissions', { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: rel('apps', APP_ID) } } })).data;
    await api('POST', '/v1/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: rel('reviewSubmissions', sub.id), appStoreVersion: rel('appStoreVersions', versionId) } } });
    const r = await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } } });
    console.log('   state', r.data.attributes.state);
  });
}

console.log(failed ? `DONE with ${failed} failed step(s)` : 'DONE');
process.exit(failed ? 1 : 0);
