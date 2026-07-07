/**
 * Wattz Review & Reward Funnel: production backend (Google Apps Script Web App).
 *
 * Implements the frozen API contract identically to the local mock
 * (site/mock/server.ts) that the frontend (index.html) was built and tested
 * against. Every branch below mirrors a branch in server.ts; see
 * site/backend/DEPLOY.md for the one-time setup + paste-in-real-links steps.
 *
 * Storage: one Google Sheet ("Wattz Review Rewards") with two tabs:
 *   Responses: timestamp, token, name, phone, car, rating, nps, feedback,
 *              testimonial_ok, pdpa, step, screenshot_url, tng_link,
 *              review_text, keywords_ok
 *   Links:     tng_link, status ("unused"/"used"), allocated_to_phone, allocated_at
 * plus one Drive folder ("Wattz Review Screenshots") for uploaded proof images.
 * Both IDs are stored in Script Properties (SHEET_ID, FOLDER_ID) by setup().
 *
 * Transport: the frontend POSTs Content-Type: text/plain with a JSON string
 * body, and GETs with query params. Apps Script Web Apps cannot set custom
 * CORS response headers, but that's fine here: a text/plain POST and a
 * plain GET are both CORS "simple requests", so no preflight is triggered
 * and no CORS headers are needed on the response.
 *
 * Run setup() once (from the Apps Script editor) before deploying. It is
 * idempotent: re-running it reuses the spreadsheet/folder already recorded
 * in Script Properties instead of creating duplicates.
 */

// ---------------------------------------------------------------------------
// Web app entry points
// ---------------------------------------------------------------------------

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var action = params.action;

    if (action === 'poolStatus') {
      return jsonOutput_(poolStatus_());
    }
    if (action === 'sessionState') {
      return jsonOutput_(sessionState_(params.token));
    }
    return jsonOutput_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    Logger.log(err && err.stack ? err.stack : err);
    return jsonOutput_({ ok: false, error: 'server_error' });
  }
}

function doPost(e) {
  var body;
  try {
    var raw = e && e.postData && e.postData.contents;
    body = JSON.parse(raw);
  } catch (err) {
    return jsonOutput_({ ok: false, error: 'bad_request' });
  }

  try {
    var action = body && body.action;
    if (action === 'submitFeedback') {
      return jsonOutput_(submitFeedback_(body));
    }
    if (action === 'submitReview') {
      return jsonOutput_(submitReview_(body));
    }
    if (action === 'uploadScreenshot') {
      return jsonOutput_(uploadScreenshot_(body));
    }
    if (action === 'claimReward') {
      return jsonOutput_(claimReward_(body));
    }
    return jsonOutput_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    Logger.log(err && err.stack ? err.stack : err);
    return jsonOutput_({ ok: false, error: 'server_error' });
  }
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// Action handlers (mirror server.ts handleSubmitFeedback / handleUploadScreenshot
// / handleClaimReward / handleSessionState / poolLeft, branch for branch)
// ---------------------------------------------------------------------------

function poolStatus_() {
  var sheets = getSheets_();
  return { ok: true, left: poolLeft_(sheets.links) };
}

function submitFeedback_(body) {
  var name = body.name;
  var phone = body.phone;
  var car = body.car;
  var rating = body.rating;
  var nps = body.nps;
  var feedback = body.feedback;
  var testimonialOk = body.testimonialOk;
  var pdpa = body.pdpa;

  var fieldsPresent =
    isNonEmptyString_(name) &&
    isNonEmptyString_(phone) &&
    isNonEmptyString_(car) &&
    typeof rating === 'number' &&
    typeof nps === 'number' &&
    typeof feedback === 'string' &&
    typeof testimonialOk === 'boolean' &&
    typeof pdpa === 'boolean';

  if (!fieldsPresent) {
    return { ok: false, error: 'missing_field' };
  }

  var normalizedPhone = normalizePhone_(phone);
  if (!normalizedPhone) {
    return { ok: false, error: 'invalid_phone' };
  }

  if (pdpa !== true) {
    return { ok: false, error: 'pdpa_required' };
  }

  var sheets = getSheets_();
  var token = Utilities.getUuid();
  var alreadyClaimed = !!findClaimedLinkForPhone_(sheets.responses, normalizedPhone);

  sheets.responses.appendRow([
    new Date().toISOString(),
    token,
    sanitizeCell_(name),
    normalizedPhone,
    sanitizeCell_(car),
    rating,
    nps,
    sanitizeCell_(feedback),
    testimonialOk,
    pdpa,
    'form_done',
    '',
    '',
    '',
    false
  ]);

  return { ok: true, token: token, alreadyClaimed: alreadyClaimed };
}

function submitReview_(body) {
  var token = body.token;
  var reviewText = body.reviewText;

  var sheets = getSheets_();
  var row = isNonEmptyString_(token) ? findResponseRow_(sheets.responses, token) : null;
  if (!row) {
    return { ok: false, error: 'bad_token' };
  }
  if (typeof reviewText !== 'string' || reviewText.trim().length < MIN_REVIEW_CHARS) {
    return { ok: false, error: 'review_too_short' };
  }

  var det = detectKeywords_(reviewText);
  if (!det.all) {
    return { ok: false, error: 'keywords_missing', missing: det.missing };
  }

  var fields = {
    review_text: reviewText.trim(),
    keywords_ok: true
  };
  if (String(row.values[COL.step]) === 'form_done') {
    fields.step = 'review_done';
  }
  writeResponseFields_(sheets.responses, row.rowIndex, fields);

  return { ok: true };
}

function uploadScreenshot_(body) {
  var token = body.token;
  var imageBase64 = body.imageBase64;
  var mime = body.mime;

  var sheets = getSheets_();
  var row = isNonEmptyString_(token) ? findResponseRow_(sheets.responses, token) : null;
  if (!row) {
    return { ok: false, error: 'bad_token' };
  }
  if (!isNonEmptyString_(imageBase64)) {
    return { ok: false, error: 'no_image' };
  }

  var contentType = (typeof mime === 'string' && mime.length > 0) ? mime : 'image/jpeg';
  var phone = row.values[COL.phone];
  var bytes = Utilities.base64Decode(imageBase64);
  var fileName = 'row-' + row.rowIndex + '-' + phone + '.jpg';
  var blob = Utilities.newBlob(bytes, contentType, fileName);

  var folder = getFolder_();
  var file = folder.createFile(blob);
  var url = file.getUrl();

  writeResponseFields_(sheets.responses, row.rowIndex, {
    screenshot_url: url,
    step: 'screenshot_done'
  });

  return { ok: true };
}

function claimReward_(body) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return { ok: false, error: 'busy' };
  }
  try {
    return claimRewardLocked_(body);
  } finally {
    lock.releaseLock();
  }
}

function claimRewardLocked_(body) {
  var token = body.token;
  var sheets = getSheets_();
  var row = isNonEmptyString_(token) ? findResponseRow_(sheets.responses, token) : null;
  if (!row) {
    return { ok: false, error: 'bad_token' };
  }

  var phone = row.values[COL.phone];
  var existingLink = row.values[COL.tng_link];

  // Idempotency (extends the mock): this exact token already has an
  // allocated link on its own row (lost response, resumed session, retry).
  // Return the same link instead of allocating another one.
  if (existingLink) {
    return { ok: true, link: existingLink };
  }

  // Dedup: one reward link per phone number, ever. If this phone already
  // claimed a link on a DIFFERENT row, patch this row so future
  // sessionState calls show it, but report alreadyClaimed/link:null here
  // (matches server.ts handleClaimReward).
  var claimedLink = findClaimedLinkForPhone_(sheets.responses, phone);
  if (claimedLink) {
    writeResponseFields_(sheets.responses, row.rowIndex, {
      tng_link: claimedLink,
      step: 'rewarded'
    });
    return { ok: true, alreadyClaimed: true, link: null };
  }

  // SEO keyword gate: no keyword-passing review on record, no reward.
  // String() cast: Sheets returns booleans for checkbox-ish cells but this
  // guards against any text coercion too.
  if (String(row.values[COL.keywords_ok]).toLowerCase() !== 'true') {
    return { ok: false, error: 'review_required' };
  }

  var linkRow = findFirstUnusedLink_(sheets.links);
  if (!linkRow) {
    return { ok: true, exhausted: true, link: null };
  }

  markLinkUsed_(sheets.links, linkRow.rowIndex, phone);
  writeResponseFields_(sheets.responses, row.rowIndex, {
    tng_link: linkRow.tng_link,
    step: 'rewarded'
  });

  return { ok: true, link: linkRow.tng_link };
}

function sessionState_(token) {
  var sheets = getSheets_();
  var row = isNonEmptyString_(token) ? findResponseRow_(sheets.responses, token) : null;
  if (!row) {
    return { ok: false, error: 'bad_token' };
  }

  var phone = row.values[COL.phone];
  var alreadyClaimed = !!findClaimedLinkForPhone_(sheets.responses, phone);

  return {
    ok: true,
    step: row.values[COL.step],
    alreadyClaimed: alreadyClaimed,
    exhausted: poolLeft_(sheets.links) === 0,
    link: row.values[COL.tng_link] || null,
    reviewText: row.values[COL.review_text] || null
  };
}

// ---------------------------------------------------------------------------
// SEO keyword gate (mirrors index.html + mock/server.ts; keep all three
// identical). Matching spec: SEO-KEYWORD-GATE.md §3 in the project folder.
// ---------------------------------------------------------------------------

var MIN_REVIEW_CHARS = 30;

var KEYWORDS = [
  {
    id: 'juniper',
    label: 'Tesla Model Y Juniper rental Malaysia',
    variants: [
      'tesla model y juniper rental malaysia',
      'tesla juniper rental malaysia'
    ]
  },
  {
    id: 'ev',
    label: 'EV rental Malaysia',
    variants: ['ev rental malaysia']
  },
  {
    id: 'host',
    label: 'Trusted EV host',
    variants: [
      'trusted ev host',
      'trustworthy ev owner',
      'trusted ev owner',
      'trustworthy ev host'
    ]
  }
];

function normalizeText_(s) {
  var t = String(s).toLowerCase();
  try {
    t = t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  } catch (e) {
    // keep unnormalized
  }
  t = t.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ');
  t = t.replace(/^\s+|\s+$/g, '');
  t = t.replace(/\be v\b/g, 'ev');
  return t;
}

// Levenshtein distance, early-exit above max.
function levenshtein_(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  var prev = [], cur = [], i, j, tmp;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++) {
    cur[0] = i;
    var rowMin = i;
    for (j = 1; j <= b.length; j++) {
      var cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    tmp = prev; prev = cur; cur = tmp;
  }
  return prev[b.length];
}

function tokenMatches_(revTok, kwTok) {
  if (revTok === kwTok) return true;
  if (revTok === kwTok + 's' || kwTok === revTok + 's') return true;
  if (kwTok.length < 5) return false;
  var maxDist = kwTok.length >= 8 ? 2 : 1;
  return levenshtein_(revTok, kwTok, maxDist) <= maxDist;
}

// Phrase tokens must appear in order, allowing up to 2 extra tokens between
// consecutive phrase words.
function phraseInTokens_(revTokens, kwTokens) {
  var MAX_GAP = 2;
  for (var s = 0; s < revTokens.length; s++) {
    if (!tokenMatches_(revTokens[s], kwTokens[0])) continue;
    var pos = s;
    var ok = true;
    for (var k = 1; k < kwTokens.length; k++) {
      var found = -1;
      for (var p = pos + 1; p <= pos + 1 + MAX_GAP && p < revTokens.length; p++) {
        if (tokenMatches_(revTokens[p], kwTokens[k])) { found = p; break; }
      }
      if (found === -1) { ok = false; break; }
      pos = found;
    }
    if (ok) return true;
  }
  return false;
}

function detectKeywords_(text) {
  var all = normalizeText_(text).split(' ');
  var revTokens = [];
  for (var t = 0; t < all.length; t++) {
    if (all[t]) revTokens.push(all[t]);
  }
  var missing = [];
  for (var i = 0; i < KEYWORDS.length; i++) {
    var kw = KEYWORDS[i];
    var hit = false;
    for (var v = 0; v < kw.variants.length && !hit; v++) {
      hit = phraseInTokens_(revTokens, kw.variants[v].split(' '));
    }
    if (!hit) missing.push(kw.label);
  }
  return { all: missing.length === 0, missing: missing };
}

// ---------------------------------------------------------------------------
// Phone normalization (mirrors server.ts normalizePhone; keep both sides
// identical). Strip non-digits; 0XXXXXXXXX -> 60XXXXXXXXX; must match
// ^601\d{8,9}$.
// ---------------------------------------------------------------------------

function normalizePhone_(raw) {
  if (typeof raw !== 'string') return null;
  var digits = raw.replace(/\D/g, '');
  if (digits.indexOf('0') === 0) digits = '60' + digits.slice(1);
  if (!/^601\d{8,9}$/.test(digits)) return null;
  return digits;
}

function isNonEmptyString_(v) {
  return typeof v === 'string' && v.length > 0;
}

// Sheets parses setValue/appendRow strings like UI input: a leading = becomes
// a live formula (and +, -, @ are risky in exports). Prefix with ' so
// customer-supplied text can never execute inside the Sheet.
function sanitizeCell_(v) {
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) {
    return "'" + v;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Sheet access helpers
// ---------------------------------------------------------------------------

// Responses column order (0-based), matches the frozen 15-column header.
var COL = {
  timestamp: 0,
  token: 1,
  name: 2,
  phone: 3,
  car: 4,
  rating: 5,
  nps: 6,
  feedback: 7,
  testimonial_ok: 8,
  pdpa: 9,
  step: 10,
  screenshot_url: 11,
  tng_link: 12,
  review_text: 13,
  keywords_ok: 14
};

var RESPONSES_HEADER = [
  'timestamp', 'token', 'name', 'phone', 'car', 'rating', 'nps',
  'feedback', 'testimonial_ok', 'pdpa', 'step', 'screenshot_url', 'tng_link',
  'review_text', 'keywords_ok'
];

var LINKS_HEADER = ['tng_link', 'status', 'allocated_to_phone', 'allocated_at'];

function getSheets_() {
  var props = PropertiesService.getScriptProperties();
  var sheetId = props.getProperty('SHEET_ID');
  if (!sheetId) {
    throw new Error('SHEET_ID not set in Script Properties. Run setup() first.');
  }
  var ss = SpreadsheetApp.openById(sheetId);
  return {
    responses: ss.getSheetByName('Responses'),
    links: ss.getSheetByName('Links')
  };
}

function getFolder_() {
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty('FOLDER_ID');
  if (!folderId) {
    throw new Error('FOLDER_ID not set in Script Properties. Run setup() first.');
  }
  return DriveApp.getFolderById(folderId);
}

// Finds a Responses row by token. Returns { rowIndex, values } (rowIndex is
// the 1-based sheet row; values is the full RESPONSES_HEADER-width row array)
// or null.
function findResponseRow_(sheet, token) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var numRows = lastRow - 1;
  var tokens = sheet.getRange(2, COL.token + 1, numRows, 1).getValues();
  for (var i = 0; i < tokens.length; i++) {
    // String() both sides: Sheets can coerce cell values on write, so a
    // strict === against getValues() output would silently never match.
    if (String(tokens[i][0]) === String(token)) {
      var rowIndex = i + 2;
      var values = sheet.getRange(rowIndex, 1, 1, RESPONSES_HEADER.length).getValues()[0];
      return { rowIndex: rowIndex, values: values };
    }
  }
  return null;
}

// Returns the tng_link already allocated to this phone (on any Responses
// row), or null if this phone has never claimed a reward. This is the
// sheet-backed equivalent of the mock's in-memory phoneClaims map: a phone
// shows up here exactly when some row for that phone got a tng_link written
// by claimRewardLocked_.
function findClaimedLinkForPhone_(sheet, phone) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var numRows = lastRow - 1;
  var phones = sheet.getRange(2, COL.phone + 1, numRows, 1).getValues();
  var links = sheet.getRange(2, COL.tng_link + 1, numRows, 1).getValues();
  for (var i = 0; i < phones.length; i++) {
    // String() both sides: Sheets auto-coerces all-digit phone strings to
    // Numbers on write, so a strict === against the String phone from the
    // request would never match without the cast.
    if (String(phones[i][0]) === String(phone) && links[i][0]) {
      return links[i][0];
    }
  }
  return null;
}

function writeResponseFields_(sheet, rowIndex, fields) {
  for (var key in fields) {
    if (!fields.hasOwnProperty(key)) continue;
    if (!(key in COL)) throw new Error('Unknown Responses field: ' + key);
    sheet.getRange(rowIndex, COL[key] + 1).setValue(sanitizeCell_(fields[key]));
  }
}

// Finds the first Links row with status "unused". Returns
// { rowIndex, tng_link } or null when the pool is exhausted.
function findFirstUnusedLink_(linksSheet) {
  var lastRow = linksSheet.getLastRow();
  if (lastRow < 2) return null;
  var numRows = lastRow - 1;
  var data = linksSheet.getRange(2, 1, numRows, 2).getValues(); // tng_link, status
  for (var i = 0; i < data.length; i++) {
    if (String(data[i][1]) === 'unused') {
      return { rowIndex: i + 2, tng_link: data[i][0] };
    }
  }
  return null;
}

function markLinkUsed_(linksSheet, rowIndex, phone) {
  linksSheet.getRange(rowIndex, 2).setValue('used');
  linksSheet.getRange(rowIndex, 3).setValue(String(phone));
  linksSheet.getRange(rowIndex, 4).setValue(new Date().toISOString());
}

function poolLeft_(linksSheet) {
  var lastRow = linksSheet.getLastRow();
  if (lastRow < 2) return 0;
  var numRows = lastRow - 1;
  var statuses = linksSheet.getRange(2, 2, numRows, 1).getValues();
  var count = 0;
  for (var i = 0; i < statuses.length; i++) {
    if (String(statuses[i][0]) === 'unused') count++;
  }
  return count;
}

// ---------------------------------------------------------------------------
// setup(): run once from the Apps Script editor before deploying.
// Idempotent: reuses the spreadsheet/folder already recorded in Script
// Properties (by ID) instead of creating duplicates on re-run.
// ---------------------------------------------------------------------------

function setup() {
  var props = PropertiesService.getScriptProperties();

  var ss = openOrCreateSpreadsheet_(props);

  var responses = ss.getSheetByName('Responses');
  if (!responses) {
    responses = ss.getSheets()[0];
    responses.setName('Responses');
  }
  ensureResponsesHeader_(responses);

  var links = ss.getSheetByName('Links');
  if (!links) {
    links = ss.insertSheet('Links');
  }
  ensureLinksSheet_(links);

  var folder = openOrCreateFolder_(props);

  props.setProperty('SHEET_ID', ss.getId());
  props.setProperty('FOLDER_ID', folder.getId());

  Logger.log('Spreadsheet ID: ' + ss.getId());
  Logger.log('Spreadsheet URL: ' + ss.getUrl());
  Logger.log('Drive folder ID: ' + folder.getId());
  Logger.log('Drive folder URL: ' + folder.getUrl());
  Logger.log('setup() complete. Deploy > New deployment > Web app to go live.');
}

function openOrCreateSpreadsheet_(props) {
  var sheetId = props.getProperty('SHEET_ID');
  if (sheetId) {
    try {
      return SpreadsheetApp.openById(sheetId);
    } catch (err) {
      // Stored ID is stale (e.g. sheet deleted), fall through and create a new one.
    }
  }
  return SpreadsheetApp.create('Wattz Review Rewards');
}

function openOrCreateFolder_(props) {
  var folderId = props.getProperty('FOLDER_ID');
  if (folderId) {
    try {
      return DriveApp.getFolderById(folderId);
    } catch (err) {
      // Stored ID is stale, fall through and find-or-create by name.
    }
  }
  var name = 'Wattz Review Screenshots';
  var existing = DriveApp.getFoldersByName(name);
  if (existing.hasNext()) {
    return existing.next();
  }
  return DriveApp.createFolder(name);
}

function ensureResponsesHeader_(sheet) {
  sheet.getRange(1, 1, 1, RESPONSES_HEADER.length).setValues([RESPONSES_HEADER]);
  // Plain-text format on token + phone columns so appended values resist
  // Sheets' numeric auto-coercion at the source (String() casts on read are
  // the second line of defense).
  sheet.getRange(1, COL.token + 1, sheet.getMaxRows(), 1).setNumberFormat('@');
  sheet.getRange(1, COL.phone + 1, sheet.getMaxRows(), 1).setNumberFormat('@');
}

function ensureLinksSheet_(sheet) {
  sheet.getRange(1, 1, 1, LINKS_HEADER.length).setValues([LINKS_HEADER]);
  // Plain-text format on the tng_link column so pasting the 50 real links
  // never mangles them into numbers or dates.
  sheet.getRange(1, 1, sheet.getMaxRows(), 1).setNumberFormat('@');
  // Only seed dummy rows on a fresh sheet, never overwrite real pasted links.
  if (sheet.getLastRow() < 2) {
    var dummyRows = [
      ['DUMMY-TNG-1', 'unused', '', ''],
      ['DUMMY-TNG-2', 'unused', '', ''],
      ['DUMMY-TNG-3', 'unused', '', '']
    ];
    sheet.getRange(2, 1, dummyRows.length, LINKS_HEADER.length).setValues(dummyRows);
  }
}
