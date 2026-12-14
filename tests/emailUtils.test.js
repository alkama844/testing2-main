const test = require('node:test');
const assert = require('node:assert/strict');
const {
  decodeBase64Url,
  extractEmailPart,
  extractAttachments,
  extractHeaderMetadata,
  sanitizeHtml,
  extractOtpCodes,
  extractActionLinks,
  analyzeEmailSecurity,
  extractEmailIntelligence,
  evaluateSendQuota,
  htmlToPlainText,
  buildRawMimeMessage,
  parseListUnsubscribe,
  extractUniqueContacts
} = require('../lib/emailUtils');

function encodeB64Url(str) {
  return Buffer.from(str, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

test('extractEmailPart handles nested multipart/mixed -> multipart/alternative', () => {
  const payload = {
    mimeType: 'multipart/mixed',
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: encodeB64Url('Hello plain world') } },
          { mimeType: 'text/html', body: { data: encodeB64Url('<p>Hello <b>HTML</b> world</p>') } }
        ]
      },
      {
        filename: 'invoice.pdf',
        mimeType: 'application/pdf',
        partId: '2',
        body: { attachmentId: 'att-123', size: 4096 }
      }
    ]
  };

  assert.equal(extractEmailPart(payload, 'text/plain'), 'Hello plain world');
  assert.equal(extractEmailPart(payload, 'text/html'), '<p>Hello <b>HTML</b> world</p>');

  const atts = extractAttachments(payload);
  assert.equal(atts.length, 1);
  assert.equal(atts[0].filename, 'invoice.pdf');
  assert.equal(atts[0].attachmentId, 'att-123');
  assert.equal(atts[0].size, 4096);
});

test('extractOtpCodes finds 4-8 digit codes and ignores irrelevant numbers', () => {
  const otps1 = extractOtpCodes('Your verification code', 'Use OTP 849201 to sign in. Copyright 2026.');
  assert.deepEqual(otps1, ['849201']);

  const otps2 = extractOtpCodes('Login pin', '4829 is your verification code for MailPro.');
  assert.deepEqual(otps2, ['4829']);

  const otps3 = extractOtpCodes('Newsletter', 'Save $1999 on flights in 2026!');
  assert.deepEqual(otps3, []);
});

test('extractActionLinks extracts verification URLs and hostnames', () => {
  const links = extractActionLinks(
    'Verify here: https://auth.example.com/verify?token=abc123',
    '<a href="https://example.com/blog">Blog</a>'
  );
  assert.equal(links.length, 1);
  assert.equal(links[0].host, 'auth.example.com');
});

test('analyzeEmailSecurity parses SPF/DKIM/DMARC, Reply-To mismatch, and tracking pixels', () => {
  const headers = extractHeaderMetadata([
    { name: 'From', value: 'Bank <alerts@bank.com>' },
    { name: 'Reply-To', value: 'support@evil-domain.test' },
    { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass; spf=pass; dmarc=fail' }
  ]);
  const html = '<p>Hi</p><img src="https://tracker.evil-domain.test/pixel.gif" width="1" height="1" />';
  const intel = extractEmailIntelligence(headers, 'Hi', html);

  assert.equal(intel.security.spf, 'pass');
  assert.equal(intel.security.dkim, 'pass');
  assert.equal(intel.security.dmarc, 'fail');
  assert.equal(intel.security.replyToMismatch, true);
  assert.equal(intel.security.remoteImageCount, 1);
  assert.equal(intel.security.trackingPixelCount, 1);
  assert.equal(intel.security.trustLevel, 'warning');
});

test('sanitizeHtml strips scripts, iframes, event handlers, and javascript: URIs', () => {
  const dirty = '<div onclick="alert(1)"><script>evil()</script><a href="javascript:alert(2)">Click</a><p>Safe</p></div>';
  const clean = sanitizeHtml(dirty);
  assert.ok(!clean.includes('<script'));
  assert.ok(!clean.includes('onclick='));
  assert.ok(!clean.includes('javascript:'));
  assert.ok(clean.includes('<p>Safe</p>'));
});

test('evaluateSendQuota enforces limits and resets daily/monthly counters on rollover', () => {
  const yesterday = new Date('2026-12-13T12:00:00Z');
  const today = new Date('2026-12-14T08:00:00Z');

  // Same day, at daily limit -> blocked
  const blocked = evaluateSendQuota({
    dailyLimit: 5,
    monthlyLimit: 100,
    currentDayCount: 5,
    currentMonthCount: 10,
    lastDayReset: today,
    lastMonthReset: today
  }, today);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.limitType, 'daily');

  // New day -> daily count resets to 0 -> allowed
  const rolled = evaluateSendQuota({
    dailyLimit: 5,
    monthlyLimit: 100,
    currentDayCount: 5,
    currentMonthCount: 10,
    lastDayReset: yesterday,
    lastMonthReset: yesterday
  }, today);
  assert.equal(rolled.allowed, true);
  assert.equal(rolled.updatedConfig.currentDayCount, 0);
  assert.equal(rolled.updatedConfig.currentMonthCount, 10);
});

test('htmlToPlainText converts HTML structure cleanly without style/script leakage', () => {
  const html = '<style>.a{color:red}</style><script>x()</script><p>Hello <b>World</b></p><p>Visit <a href="https://mailpro.nafij.me">MailPro</a></p>';
  const text = htmlToPlainText(html);
  assert.ok(!text.includes('color:red'));
  assert.ok(!text.includes('x()'));
  assert.ok(text.includes('Hello World'));
  assert.ok(text.includes('MailPro (https://mailpro.nafij.me)'));
});

test('buildRawMimeMessage generates multipart/alternative + multipart/mixed for full HTML with attachments', () => {
  const rawB64Url = buildRawMimeMessage({
    from: 'sender@gmail.com',
    to: ['user@example.com'],
    cc: ['cc@example.com'],
    bcc: ['bcc@example.com'],
    replyTo: 'reply@example.com',
    priority: 'high',
    subject: 'Test HTML Email',
    body: '<!DOCTYPE html><html><head><style>h1{color:#000}</style></head><body><h1>Hi</h1></body></html>',
    isHtml: true,
    inReplyTo: '<msg-1@example.com>',
    attachments: [
      { filename: 'report.txt', mimeType: 'text/plain', contentBase64: Buffer.from('Report data').toString('base64') }
    ]
  });

  const decoded = decodeBase64Url(rawB64Url);
  assert.ok(decoded.includes('From: sender@gmail.com'));
  assert.ok(decoded.includes('Bcc: bcc@example.com'));
  assert.ok(decoded.includes('Reply-To: reply@example.com'));
  assert.ok(decoded.includes('X-Priority: 1 (Highest)'));
  assert.ok(decoded.includes('In-Reply-To: <msg-1@example.com>'));
  assert.ok(decoded.includes('multipart/mixed'));
  assert.ok(decoded.includes('multipart/alternative'));
  assert.ok(decoded.includes('Content-Disposition: attachment; filename="report.txt"'));
});

test('parseListUnsubscribe and extractUniqueContacts parse headers cleanly', () => {
  const unsub = parseListUnsubscribe('<mailto:unsub@example.com>, <https://example.com/unsub?id=1>');
  assert.equal(unsub.httpUrl, 'https://example.com/unsub?id=1');
  assert.equal(unsub.mailto, 'unsub@example.com');

  const contacts = extractUniqueContacts(
    [{ from: 'Alice <alice@example.com>', to: 'bob@example.com' }],
    [{ recipientEmail: 'alice@example.com, carol@example.com' }]
  );
  assert.equal(contacts.length, 3);
  assert.equal(contacts[0].email, 'alice@example.com');
  assert.equal(contacts[0].name, 'Alice');
});
