// Script properties needed: SHEET_KEY (same as the GitHub secret), ALLOWED_EMAILS (comma separated)
var SHEET_NAME = 'Data';
var HEADERS = ['Ticket No', 'User ID', 'Mobile No', 'AnyDesk No', 'Company Name',
  'Company ID', 'Sync Status', 'Last Sync', 'Ticket State', 'Updated At', 'Ticket Link'];
var TICKET_URL = 'https://crm.livekeeping.com/support-ticket-details/';
var STALE_MINUTES = 75;

function doPost(e) {
  var body = JSON.parse(e.postData.contents);
  var key = PropertiesService.getScriptProperties().getProperty('SHEET_KEY');
  if (!key || body.key !== key) return json_({ ok: false });
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return json_({ ok: true, rows: save_(body) });
  } finally {
    lock.releaseLock();
  }
}

function save_(body) {
  var sheet = sheet_();
  var data = sheet.getDataRange().getDisplayValues();
  // drop the Case ID column left over from the earlier layout
  if (data[0][1] === 'Case ID') data.forEach(function (r) { r.splice(1, 1); });
  var oldByTicket = {};
  data.slice(1).forEach(function (r) { (oldByTicket[r[0]] = oldByTicket[r[0]] || []).push(r); });

  var now = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss');
  var rows = [];
  body.tickets.forEach(function (t) {
    var prev = oldByTicket[t.ticketNo] || [];
    delete oldByTicket[t.ticketNo];
    var first = prev[0] || [];
    var base = [t.ticketNo, '',
      t.detailsOk ? t.mobile : first[2] || '', t.detailsOk ? t.anyDesk : first[3] || ''];
    // if the company lookup failed, keep the last good company data and its time
    var companies = t.companiesOk
      ? t.companies.map(function (c) { return [c.userId || t.userId, c.companyName, c.companyId, c.syncStatus, c.lastSyncDate, 'In Progress', now]; })
      : prev.map(function (r) { return [r[1], r[4], r[5], r[6], r[7], 'In Progress', r[9]]; });
    if (!companies.length) companies = [[t.userId, '', '', '', '', 'In Progress', now]];
    companies.forEach(function (c) {
      var row = base.concat(c.slice(1), TICKET_URL + t.caseId);
      row[1] = c[0]; // user id comes from the company record
      rows.push(row);
    });
  });

  Object.keys(oldByTicket).forEach(function (id) {
    oldByTicket[id].forEach(function (r) {
      if (body.complete) r[8] = 'Closed';
      while (r.length < HEADERS.length) r.push('');
      rows.push(r);
    });
  });

  // the leading apostrophe stores text as text (no formulas, no lost zeros)
  var values = [HEADERS].concat(rows).map(function (r) {
    return r.map(function (v) { return v === '' || v == null ? '' : "'" + v; });
  });
  sheet.clearContents();
  sheet.getRange(1, 1, values.length, HEADERS.length).setValues(values);
  var props = PropertiesService.getScriptProperties();
  props.setProperty('LAST_RUN', String(Date.now()));
  props.deleteProperty('ALERTED');
  return rows.length;
}

function doGet() {
  if (!allowed_()) return HtmlService.createHtmlOutput('Access denied');
  return HtmlService.createHtmlOutputFromFile('Index').setTitle('Ticket data');
}

function getData() {
  if (!allowed_()) throw new Error('Access denied');
  var last = Number(PropertiesService.getScriptProperties().getProperty('LAST_RUN'));
  return {
    values: sheet_().getDataRange().getDisplayValues(),
    lastRun: last ? Utilities.formatDate(new Date(last), 'Asia/Kolkata', 'dd MMM yyyy, HH:mm') : 'never'
  };
}

// Timer: starts the GitHub job every 30 minutes, 08:30 to 19:30 IST.
// Needs script property GITHUB_TOKEN (fine-grained, this repo only, Actions: read and write)
var DISPATCH_URL = 'https://api.github.com/repos/varadkodgirwar/livekeeping-ticket-data/actions/workflows/sync.yml/dispatches';

function triggerSync_() {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) throw new Error('Add the GITHUB_TOKEN script property');
  var res = UrlFetchApp.fetch(DISPATCH_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ ref: 'main' }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code !== 204 && code !== 200) throw new Error('GitHub refused to start the run: ' + code);
}

// called every 5 minutes; starts one run per half-hour slot
function tick() {
  var now = new Date();
  var hm = Number(Utilities.formatDate(now, 'Asia/Kolkata', 'HHmm'));
  if (hm < 830 || hm > 1934) return;
  var slot = Utilities.formatDate(now, 'Asia/Kolkata', 'yyyyMMdd HH') + (hm % 100 < 30 ? 'a' : 'b');
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('LAST_SLOT') === slot) return;
  triggerSync_();
  props.setProperty('LAST_SLOT', slot);
}

// Run once by hand to start the timer. Also starts one run now to test the token.
function startTimer() {
  triggerSync_();
  var exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'tick'; });
  if (!exists) ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create();
}

// Run once by hand: turns on the email alert
function setup() {
  var exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'checkStale'; });
  if (!exists) ScriptApp.newTrigger('checkStale').timeBased().everyMinutes(15).create();
  sheet_();
}

function checkStale() {
  // no runs are expected at night, so alert only from 09:45 to 19:45 IST
  var hm = Number(Utilities.formatDate(new Date(), 'Asia/Kolkata', 'HHmm'));
  if (hm < 945 || hm > 1945) return;
  var props = PropertiesService.getScriptProperties();
  var last = Number(props.getProperty('LAST_RUN'));
  if (!last || props.getProperty('ALERTED') || Date.now() - last < STALE_MINUTES * 60000) return;
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Ticket data has stopped updating',
    'No update for over ' + STALE_MINUTES + ' minutes. Check the Actions tab of the GitHub repo.');
  props.setProperty('ALERTED', '1');
}

function allowed_() {
  var email = Session.getActiveUser().getEmail().toLowerCase();
  var list = (PropertiesService.getScriptProperties().getProperty('ALLOWED_EMAILS') || '').toLowerCase().split(',');
  return !!email && list.map(function (s) { return s.trim(); }).indexOf(email) !== -1;
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
