/**
 * Email MIME parsing, OTP/action-link intelligence, security header analysis,
 * HTML sanitization, and send-quota helpers for MailPro Nafij.
 */

function decodeBase64Url(data) {
  if (!data) return '';
  const normalized = String(data).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf-8');
}

/**
 * Recursively extract the first matching MIME body part (handles nested multipart/mixed -> multipart/alternative).
 */
function extractEmailPart(payload, mimeType) {
  if (!payload) return null;

  if (payload.mimeType === mimeType && payload.body && payload.body.data) {
    return decodeBase64Url(payload.body.data);
  }

  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      const found = extractEmailPart(part, mimeType);
      if (found !== null) {
        return found;
      }
    }
  }

  return null;
}

/**
 * Recursively extract attachment metadata from a Gmail message payload.
 */
function extractAttachments(payload) {
  const attachments = [];

  function walk(node) {
    if (!node) return;
    const isAttachment = Boolean(
      node.filename &&
      node.filename.trim().length > 0 &&
      node.body &&
      (node.body.attachmentId || node.body.data)
    );
    if (isAttachment) {
      attachments.push({
        id: node.partId || String(attachments.length),
        attachmentId: node.body.attachmentId || null,
        filename: node.filename,
        mimeType: node.mimeType || 'application/octet-stream',
        size: node.body.size || 0
      });
    }
    if (Array.isArray(node.parts)) {
      node.parts.forEach(walk);
    }
  }

  walk(payload);
  return attachments;
}

/**
 * Extract normalized headers from Gmail payload headers array.
 */
function extractHeaderMetadata(headers = []) {
  const getHeader = (name) => {
    const match = headers.find((h) => h.name && h.name.toLowerCase() === name.toLowerCase());
    return match ? match.value : '';
  };

  return {
    contentType: getHeader('Content-Type') || 'text/plain',
    encoding: getHeader('Content-Transfer-Encoding') || '7bit',
    from: getHeader('From'),
    to: getHeader('To'),
    cc: getHeader('Cc'),
    bcc: getHeader('Bcc'),
    replyTo: getHeader('Reply-To'),
    subject: getHeader('Subject'),
    date: getHeader('Date'),
    messageId: getHeader('Message-ID'),
    inReplyTo: getHeader('In-Reply-To'),
    references: getHeader('References'),
    authenticationResults: getHeader('Authentication-Results'),
    receivedSpf: getHeader('Received-SPF'),
    listUnsubscribe: getHeader('List-Unsubscribe'),
    mimeVersion: getHeader('MIME-Version') || '1.0'
  };
}

/**
 * Construct raw MIME text from Gmail API response.
 */
function getRawEmail(data) {
  if (!data) return null;
  if (data.raw) {
    return decodeBase64Url(data.raw);
  }

  if (data.payload && Array.isArray(data.payload.headers)) {
    const headers = data.payload.headers;
    let rawStr = headers.map((h) => `${h.name}: ${h.value}`).join('\n');
    rawStr += '\n\n';

    const textBody = extractEmailPart(data.payload, 'text/plain');
    const htmlBody = extractEmailPart(data.payload, 'text/html');
    if (textBody) {
      rawStr += textBody;
    } else if (htmlBody) {
      rawStr += htmlBody;
    }
    return rawStr;
  }

  return null;
}

/**
 * Server-side HTML sanitizer: strips dangerous tags, inline event handlers,
 * javascript:/vbscript: URIs, and meta refresh while preserving safe email layout.
 */
function sanitizeHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<(iframe|object|embed|applet|base|meta|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(iframe|object|embed|applet|base|meta|link)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html):[^"']*\2/gi, '$1=$2#$2');
}

/**
 * Extract domain from an email header like "Support <noreply@example.com>" or "noreply@example.com".
 */
function extractDomain(address) {
  if (!address) return '';
  const match = String(address).match(/<([^>]+)>|([^\s<>]+@[^\s<>]+)/);
  const email = match ? (match[1] || match[2]) : '';
  const parts = email.toLowerCase().split('@');
  return parts.length === 2 ? parts[1].trim() : '';
}

/**
 * Detect likely OTP / verification codes from subject + snippet/body text.
 */
function extractOtpCodes(subject = '', text = '') {
  const combined = `${subject}\n${text}`.slice(0, 12000);
  const codes = new Set();

  // Pattern 1: explicit keyword followed closely by 4-8 digit or formatted code (e.g. 123-456 or 849201)
  const keywordFirst = /\b(?:otp|code|passcode|pin|verification(?:\s+code)?|security(?:\s+code)?|2fa|confirm(?:ation)?(?:\s+code)?|token)\b[^a-z0-9]{0,20}(\d{3}[-\s]?\d{3}|\d{4,8})\b/gi;
  let match;
  while ((match = keywordFirst.exec(combined)) !== null) {
    const cleaned = match[1].replace(/[-\s]/g, '');
    if (cleaned.length >= 4 && cleaned.length <= 8) {
      codes.add(cleaned);
    }
  }

  // Pattern 2: code followed closely by keyword ("849201 is your verification code")
  const codeFirst = /\b(\d{4,8})\b(?:\s+is\s+(?:your|the)|[^.\n]{0,25}\b(?:otp|verification|security|login|confirm(?:ation)?)\s+code\b)/gi;
  while ((match = codeFirst.exec(combined)) !== null) {
    codes.add(match[1]);
  }

  // Pattern 3: standalone 6-digit code in subject ("Your code: 482910" or "[482910]")
  if (codes.size === 0 && subject) {
    const subjMatch = subject.match(/(?:code|otp|pin|verify|verification)[^0-9]{0,15}(\d{4,8})\b/i);
    if (subjMatch) {
      codes.add(subjMatch[1]);
    }
  }

  return Array.from(codes).slice(0, 3);
}

/**
 * Extract verification / activation action links from text or HTML.
 */
function extractActionLinks(text = '', html = '') {
  const urls = new Set();
  const source = `${html || ''}\n${text || ''}`;
  const urlRegex = /https?:\/\/[^\s"'<>()]+/gi;
  const actionKeywords = /(verify|confirm|activate|auth|token|magic|login|signin|reset|accept|invite|validate)/i;
  const ignoreDomains = /(w3\.org|schema\.org|googleapis\.com\/css|fonts\.gstatic)/i;

  let match;
  while ((match = urlRegex.exec(source)) !== null) {
    const rawUrl = match[0].replace(/[.,;!?]+$/, '');
    if (ignoreDomains.test(rawUrl)) continue;
    if (actionKeywords.test(rawUrl)) {
      urls.add(rawUrl);
    }
    if (urls.size >= 4) break;
  }

  return Array.from(urls).map((url) => {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (_) {
      host = '';
    }
    return { url, host };
  });
}

/**
 * Analyze email headers and HTML for SPF/DKIM/DMARC, Reply-To mismatch, and tracking pixels.
 */
function analyzeEmailSecurity(headersMetadata = {}, html = '') {
  const authHeader = (headersMetadata.authenticationResults || '').toLowerCase();
  const spfFallback = (headersMetadata.receivedSpf || '').toLowerCase();

  const parseAuthResult = (mechanism) => {
    const regex = new RegExp(`${mechanism}\\s*=\\s*(pass|fail|softfail|neutral|none|temperror|permerror)`, 'i');
    const match = authHeader.match(regex);
    if (match) return match[1].toLowerCase();
    if (mechanism === 'spf' && spfFallback) {
      const spfMatch = spfFallback.match(/^(pass|fail|softfail|neutral|none)/i);
      if (spfMatch) return spfMatch[1].toLowerCase();
    }
    return 'unknown';
  };

  const spf = parseAuthResult('spf');
  const dkim = parseAuthResult('dkim');
  const dmarc = parseAuthResult('dmarc');

  const fromDomain = extractDomain(headersMetadata.from);
  const replyToDomain = extractDomain(headersMetadata.replyTo);
  const replyToMismatch = Boolean(replyToDomain && fromDomain && replyToDomain !== fromDomain);

  // Detect remote images & likely 1x1 tracking pixels
  let remoteImageCount = 0;
  let trackingPixelCount = 0;
  if (html) {
    const imgTags = html.match(/<img\b[^>]*>/gi) || [];
    imgTags.forEach((tag) => {
      if (/src\s*=\s*["']https?:\/\//i.test(tag)) {
        remoteImageCount++;
        const isTiny = /(?:width|height)\s*=\s*["']?(?:0|1|2)(?:px)?["']?/i.test(tag) ||
          /(?:width|height)\s*:\s*(?:0|1|2)px/i.test(tag);
        if (isTiny) {
          trackingPixelCount++;
        }
      }
    });
  }

  let trustLevel = 'neutral';
  if (spf === 'pass' && (dkim === 'pass' || dmarc === 'pass') && !replyToMismatch) {
    trustLevel = 'verified';
  } else if (spf === 'fail' || dkim === 'fail' || dmarc === 'fail' || replyToMismatch) {
    trustLevel = 'warning';
  }

  return {
    spf,
    dkim,
    dmarc,
    fromDomain,
    replyToDomain,
    replyToMismatch,
    remoteImageCount,
    trackingPixelCount,
    hasUnsubscribe: Boolean(headersMetadata.listUnsubscribe),
    trustLevel
  };
}

/**
 * Convert HTML email content into a readable plain-text fallback for multipart/alternative.
 */
function htmlToPlainText(html = '') {
  if (!html) return '';
  return String(html)
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function wrapBase6476(base64Str) {
  return (base64Str.match(/.{1,76}/g) || []).join('\r\n');
}

function encodeSubjectHeader(subject = '') {
  const clean = String(subject).replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf-8').toString('base64')}?=`;
}

/**
 * Build RFC-2822 raw MIME message supporting plain text, full HTML multipart/alternative,
 * and multipart/mixed file attachments, returned as Gmail API base64url string.
 */
function buildRawMimeMessage({
  from,
  to = [],
  cc = [],
  bcc = [],
  replyTo = '',
  priority = 'normal',
  subject = '',
  body = '',
  textFallback = '',
  isHtml = false,
  inReplyTo = '',
  references = '',
  attachments = []
}) {
  const toList = Array.isArray(to) ? to : [to].filter(Boolean);
  const ccList = Array.isArray(cc) ? cc : [cc].filter(Boolean);
  const bccList = Array.isArray(bcc) ? bcc : [bcc].filter(Boolean);

  const topHeaders = [
    `From: ${from}`,
    `To: ${toList.join(', ')}`,
    ...(ccList.length ? [`Cc: ${ccList.join(', ')}`] : []),
    ...(bccList.length ? [`Bcc: ${bccList.join(', ')}`] : []),
    ...(replyTo ? [`Reply-To: ${String(replyTo).replace(/[\r\n]+/g, ' ').trim()}`] : []),
    ...(inReplyTo ? [`In-Reply-To: ${String(inReplyTo).replace(/[\r\n]+/g, ' ').trim()}`] : []),
    ...(references ? [`References: ${String(references).replace(/[\r\n]+/g, ' ').trim()}`] : []),
    ...(priority === 'high' ? ['X-Priority: 1 (Highest)', 'Importance: High'] : priority === 'low' ? ['X-Priority: 5 (Lowest)', 'Importance: Low'] : []),
    `Subject: ${encodeSubjectHeader(subject)}`,
    'MIME-Version: 1.0'
  ];

  const rand = Math.random().toString(36).slice(2, 10);
  const altBoundary = `=_mp_alt_${Date.now()}_${rand}`;
  const mixBoundary = `=_mp_mix_${Date.now()}_${rand}`;

  let contentPart = '';
  if (isHtml) {
    const plain = (textFallback && textFallback.trim()) ? textFallback : (htmlToPlainText(body) || 'HTML email');
    const plainB64 = wrapBase6476(Buffer.from(plain, 'utf-8').toString('base64'));
    const htmlB64 = wrapBase6476(Buffer.from(String(body), 'utf-8').toString('base64'));
    contentPart = [
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      `--${altBoundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      plainB64,
      '',
      `--${altBoundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      htmlB64,
      '',
      `--${altBoundary}--`
    ].join('\r\n');
  } else {
    const textB64 = wrapBase6476(Buffer.from(String(body), 'utf-8').toString('base64'));
    contentPart = [
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      textB64
    ].join('\r\n');
  }

  let fullMime = '';
  const validAttachments = Array.isArray(attachments)
    ? attachments.filter((a) => a && a.filename && a.contentBase64)
    : [];

  if (validAttachments.length > 0) {
    const attParts = validAttachments.map((att) => {
      const safeName = String(att.filename).replace(/["\r\n\\\/]/g, '_');
      const safeMime = (att.mimeType && /^[a-z0-9.+\-]+\/[a-z0-9.+\-]+$/i.test(att.mimeType))
        ? att.mimeType
        : 'application/octet-stream';
      const cleanB64 = String(att.contentBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      return [
        `--${mixBoundary}`,
        `Content-Type: ${safeMime}; name="${safeName}"`,
        `Content-Disposition: attachment; filename="${safeName}"`,
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase6476(cleanB64)
      ].join('\r\n');
    });

    fullMime = [
      ...topHeaders,
      `Content-Type: multipart/mixed; boundary="${mixBoundary}"`,
      '',
      `--${mixBoundary}`,
      contentPart,
      '',
      ...attParts,
      '',
      `--${mixBoundary}--`
    ].join('\r\n');
  } else {
    fullMime = [
      ...topHeaders,
      contentPart
    ].join('\r\n');
  }

  return Buffer.from(fullMime, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Parse List-Unsubscribe header for one-click HTTP or mailto unsubscribe targets.
 */
function parseListUnsubscribe(headerValue = '') {
  if (!headerValue) return { httpUrl: null, mailto: null };
  const entries = String(headerValue).match(/<([^>]+)>/g) || [];
  let httpUrl = null;
  let mailto = null;
  for (const entry of entries) {
    const clean = entry.slice(1, -1).trim();
    if (/^https?:\/\//i.test(clean) && !httpUrl) httpUrl = clean;
    else if (/^mailto:/i.test(clean) && !mailto) mailto = clean.replace(/^mailto:/i, '');
  }
  return { httpUrl, mailto };
}

/**
 * Extract deduplicated contact suggestions from message headers and sending history.
 */
function extractUniqueContacts(emails = [], sendingActivity = []) {
  const map = new Map();
  const addEntry = (raw) => {
    if (!raw) return;
    String(raw).split(',').forEach((part) => {
      const trimmed = part.trim();
      if (!trimmed) return;
      const bracketMatch = trimmed.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
      let name = '';
      let email = '';
      if (bracketMatch) {
        name = bracketMatch[1].replace(/^["']|["']$/g, '').trim();
        email = bracketMatch[2].toLowerCase().trim();
      } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        email = trimmed.toLowerCase();
      }
      if (email && !map.has(email)) {
        map.set(email, { name: name || email.split('@')[0], email });
      }
    });
  };

  emails.forEach((m) => {
    addEntry(m.from);
    addEntry(m.to);
  });
  sendingActivity.forEach((s) => {
    addEntry(s.recipientEmail);
    addEntry(s.ccEmail);
  });

  return Array.from(map.values()).slice(0, 100);
}

/**
 * Combined email intelligence payload for email detail view.
 */
function extractEmailIntelligence(headersMetadata = {}, plainText = '', htmlContent = '') {
  const plain = plainText || htmlToPlainText(htmlContent || '');
  return {
    otpCodes: extractOtpCodes(headersMetadata.subject || '', plain),
    actionLinks: extractActionLinks(plainText || '', htmlContent || ''),
    security: analyzeEmailSecurity(headersMetadata, htmlContent || ''),
    unsubscribe: parseListUnsubscribe(headersMetadata.listUnsubscribe || '')
  };
}

/**
 * Check and reset daily/monthly send quota counters, returning whether sending is permitted.
 */
function evaluateSendQuota(quotaConfig = {}, now = new Date()) {
  const config = {
    dailyLimit: quotaConfig.dailyLimit ?? null,
    monthlyLimit: quotaConfig.monthlyLimit ?? null,
    currentDayCount: quotaConfig.currentDayCount || 0,
    currentMonthCount: quotaConfig.currentMonthCount || 0,
    lastDayReset: quotaConfig.lastDayReset ? new Date(quotaConfig.lastDayReset) : now,
    lastMonthReset: quotaConfig.lastMonthReset ? new Date(quotaConfig.lastMonthReset) : now
  };

  // Reset daily counter if UTC day changed
  const sameDay = config.lastDayReset.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
  if (!sameDay) {
    config.currentDayCount = 0;
    config.lastDayReset = now;
  }

  // Reset monthly counter if UTC month changed
  const sameMonth = config.lastMonthReset.toISOString().slice(0, 7) === now.toISOString().slice(0, 7);
  if (!sameMonth) {
    config.currentMonthCount = 0;
    config.lastMonthReset = now;
  }

  if (config.dailyLimit !== null && config.dailyLimit > 0 && config.currentDayCount >= config.dailyLimit) {
    return {
      allowed: false,
      reason: `Daily send limit (${config.dailyLimit}) reached for this account`,
      limitType: 'daily',
      updatedConfig: config
    };
  }

  if (config.monthlyLimit !== null && config.monthlyLimit > 0 && config.currentMonthCount >= config.monthlyLimit) {
    return {
      allowed: false,
      reason: `Monthly send limit (${config.monthlyLimit}) reached for this account`,
      limitType: 'monthly',
      updatedConfig: config
    };
  }

  return {
    allowed: true,
    reason: null,
    limitType: null,
    updatedConfig: config
  };
}

module.exports = {
  decodeBase64Url,
  extractEmailPart,
  extractAttachments,
  extractHeaderMetadata,
  getRawEmail,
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
};
