/**
 * Geonix WMS — Free Google Drive Docket Photo Uploader (Google Apps Script)
 *
 * SETUP (One-time, 2 minutes, ₹0 / No Blaze Plan / No Card):
 * 1. Open https://script.google.com  ->  Click "New project"
 * 2. Delete default code and paste this ENTIRE file
 * 3. Click "Deploy" -> "New deployment"
 * 4. Gear icon -> Select type: "Web app"
 *    - Description: Geonix WMS Docket Drive Uploader
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Click "Deploy" -> Authorize permissions (Advanced -> Go to project -> Allow)
 * 6. Copy the Web App URL (looks like https://script.google.com/macros/s/.../exec)
 * 7. Paste that URL once in WMS -> Outbound Logs -> "Drive Setup" -> Save!
 *    (It syncs via Firebase to ALL staff phones automatically.)
 */

const FOLDER_NAME = 'Geonix WMS Dockets';
// Optional: set a secret word here and enter the same secret in WMS Drive Setup
const OPTIONAL_UPLOAD_SECRET = '';

function getOrCreateFolder_(name) {
  const iter = DriveApp.getFoldersByName(name);
  if (iter.hasNext()) return iter.next();
  return DriveApp.createFolder(name);
}

function getOrCreateMonthFolder_(rootFolder) {
  const now = new Date();
  const label = Utilities.formatDate(now, 'Asia/Kolkata', 'yyyy-MM');
  const iter = rootFolder.getFoldersByName(label);
  if (iter.hasNext()) return iter.next();
  return rootFolder.createFolder(label);
}

function sanitizeName_(str) {
  return String(str || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'docket';
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);

    if (OPTIONAL_UPLOAD_SECRET && body.secret !== OPTIONAL_UPLOAD_SECRET) {
      return jsonOut_({ ok: false, error: 'Invalid upload secret' });
    }

    const base64 = String(body.imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    if (!base64 || base64.length < 100) {
      return jsonOut_({ ok: false, error: 'Missing imageBase64' });
    }

    const mimeType = String(body.mimeType || 'image/jpeg');
    const ext = mimeType.indexOf('png') !== -1 ? 'png' : 'jpg';
    const shop = sanitizeName_(body.shopName || 'PARTY');
    const inv = sanitizeName_(body.invoiceNo || '');
    const dkt = sanitizeName_(body.docketNo || String(Date.now()));
    const filename = [shop, inv, dkt].filter(Boolean).join('_') + '.' + ext;

    const bytes = Utilities.base64Decode(base64);
    const blob = Utilities.newBlob(bytes, mimeType, filename);

    const root = getOrCreateFolder_(FOLDER_NAME);
    const monthFolder = getOrCreateMonthFolder_(root);
    const file = monthFolder.createFile(blob);

    // Make link viewable by anyone with the link so staff can open/forward easily
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    return jsonOut_({
      ok: true,
      fileId: file.getId(),
      fileName: filename,
      fileUrl: 'https://drive.google.com/file/d/' + file.getId() + '/view',
      folderUrl: monthFolder.getUrl()
    });
  } catch (err) {
    return jsonOut_({
      ok: false,
      error: String(err && err.message ? err.message : err)
    });
  }
}

function doGet() {
  return jsonOut_({
    ok: true,
    service: 'Geonix WMS Docket Drive Uploader',
    folder: FOLDER_NAME
  });
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
