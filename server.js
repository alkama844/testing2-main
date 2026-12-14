const express = require('express');
const mongoose = require('mongoose');
const cookieSession = require('cookie-session');
const cors = require('cors');
const { google } = require('googleapis');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const app = express();

// Trust proxy for secure cookies behind reverse proxy (Render/Heroku)
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const Account = require('./models/Account');
const {
  extractEmailPart,
  extractAttachments,
  extractHeaderMetadata,
  getRawEmail,
  sanitizeHtml,
  extractOtpCodes,
  extractEmailIntelligence,
  evaluateSendQuota,
  htmlToPlainText,
  buildRawMimeMessage,
  extractUniqueContacts
} = require('./lib/emailUtils');

// Logging system
const logger = {
  info: (msg, data = {}) => console.log(`[INFO] ${new Date().toISOString()} - ${msg}`, data),
  warn: (msg, data = {}) => console.warn(`[WARN] ${new Date().toISOString()} - ${msg}`, data),
  error: (msg, error = {}) => console.error(`[ERROR] ${new Date().toISOString()} - ${msg}`, error),
  debug: (msg, data = {}) => process.env.DEBUG && console.log(`[DEBUG] ${new Date().toISOString()} - ${msg}`, data)
};

// Request timeout middleware
const REQUEST_TIMEOUT = 30000; // 30 seconds
app.use((req, res, next) => {
  req.setTimeout(REQUEST_TIMEOUT, () => {
    logger.warn('Request timeout', { path: req.path, method: req.method });
    if (!res.headersSent) {
      res.status(408).json({ error: 'Request timeout - operation took too long' });
    }
  });
  next();
});

// CSRF Token Store (in-memory; in production use Redis)
const csrfTokens = new Map();
const MAX_CSRF_TOKENS = 10000;

// Rate limiting store for login attempts
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_ATTEMPT_WINDOW = 15 * 60 * 1000; // 15 minutes
const MAX_SEND_RECIPIENTS = 50;
const MAX_LOCK_REASON_LENGTH = 255;

// Security headers middleware
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://accounts.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; frame-src 'self' data: blob:; connect-src 'self' https://accounts.google.com https://www.googleapis.com"
  );
  next();
});

// Middleware setup
app.use(cors({
  origin: true,
  credentials: true
}));

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Session configuration with environment-based secrets
const sessionKeys = process.env.SESSION_KEYS
  ? process.env.SESSION_KEYS.split(',')
  : ['default-key-change-in-production'];

if (!process.env.SESSION_KEYS) {
  console.warn('⚠️  WARNING: SESSION_KEYS not set in environment. Using insecure default.');
}

app.use(cookieSession({
  maxAge: 30 * 60 * 1000, // 30 minutes for admin sessions
  keys: sessionKeys,
  // Let express determine secure status (works for local HTTP and prod HTTPS via trust proxy)
  httpOnly: true,
  sameSite: 'lax'
}));

// Serve static files from public directory
app.use(express.static(path.join(__dirname, 'static')));

// MongoDB Connection with improved configuration
const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;

if (!mongoUri) {
  console.error('❌ FATAL: MONGO_URI or MONGODB_URI environment variable not set');
  if (require.main === module) {
    process.exit(1);
  }
} else {
  mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
  })
  .then(() => {
    console.log('✅ Connected to MongoDB Atlas');
    console.log('📊 Database ready for operations');
  })
  .catch(err => {
    console.error('❌ MongoDB connection error:', err.message);
    console.error('💡 Please check:');
    console.error('   1. MongoDB Atlas IP whitelist (add 0.0.0.0/0 for all IPs)');
    console.error('   2. Database credentials are correct');
    console.error('   3. Network connectivity');

    // Don't exit the process, let it continue with limited functionality
    console.log('⚠️  Server will continue without database functionality');
  });
}

// Handle MongoDB connection events
mongoose.connection.on('connected', () => {
  console.log('🔗 Mongoose connected to MongoDB Atlas');
});

mongoose.connection.on('error', (err) => {
  console.error('❌ Mongoose connection error:', err.message);
});

mongoose.connection.on('disconnected', () => {
  console.log('🔌 Mongoose disconnected from MongoDB');
});

// Google OAuth2 Configuration
function getOAuthCallbackUrl() {
  if (process.env.OAUTH_CALLBACK_URL) {
    return process.env.OAUTH_CALLBACK_URL;
  }
  if (process.env.RENDER_EXTERNAL_URL) {
    return `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '')}/auth/google/callback`;
  }
  return 'https://mailpro-nafij.onrender.com/auth/google/callback';
}

function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    getOAuthCallbackUrl()
  );
}

function createGmailClient(account) {
  const accountOAuth = createOAuthClient();
  accountOAuth.setCredentials({ refresh_token: account.refreshToken });
  return google.gmail({ version: 'v1', auth: accountOAuth });
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ATTACHMENT_MB = parseFloat(process.env.MAX_ATTACHMENT_MB || '4');
const MAX_ATTACHMENT_BYTES = Math.round(MAX_ATTACHMENT_MB * 1024 * 1024);

function parseRecipientList(recipients) {
  if (Array.isArray(recipients)) {
    return recipients.map((r) => String(r).trim()).filter((r) => EMAIL_REGEX.test(r));
  }
  if (typeof recipients === 'string') {
    return recipients.split(',').map((r) => r.trim()).filter((r) => r && EMAIL_REGEX.test(r));
  }
  return [];
}

function formatMessageDetail(data) {
  const headers = data.payload?.headers || [];
  const headerMetadata = extractHeaderMetadata(headers);
  const plainText = extractEmailPart(data.payload, 'text/plain');
  const htmlContent = extractEmailPart(data.payload, 'text/html');
  const rawEmail = getRawEmail(data);
  const attachments = extractAttachments(data.payload);
  const sanitizedHtml = htmlContent ? sanitizeHtml(htmlContent) : null;
  const intelligence = extractEmailIntelligence(headerMetadata, plainText || '', sanitizedHtml || '');

  let contentType = 'text';
  let primaryContent = plainText || '';
  if (sanitizedHtml && !plainText) {
    contentType = 'html';
    primaryContent = sanitizedHtml;
  } else if (sanitizedHtml && plainText) {
    contentType = 'multipart';
    primaryContent = plainText;
  }

  return {
    id: data.id,
    threadId: data.threadId || null,
    labelIds: data.labelIds || [],
    isUnread: (data.labelIds || []).includes('UNREAD'),
    isStarred: (data.labelIds || []).includes('STARRED'),
    subject: headerMetadata.subject,
    from: headerMetadata.from,
    to: headerMetadata.to,
    cc: headerMetadata.cc,
    replyTo: headerMetadata.replyTo,
    date: headerMetadata.date,
    messageIdHeader: headerMetadata.messageId,
    referencesHeader: headerMetadata.references,
    contentType,
    views: {
      raw: rawEmail || plainText || htmlContent || '',
      html: sanitizedHtml,
      text: plainText || null
    },
    body: primaryContent,
    snippet: data.snippet || '',
    attachments,
    headers: headerMetadata,
    intelligence
  };
}

async function sendEmailForAccount(account, opts, actorEmail) {
  const {
    to,
    cc = [],
    bcc = [],
    replyTo = '',
    priority = 'normal',
    subject,
    body,
    textFallback = '',
    isHtml = false,
    inReplyTo = '',
    references = '',
    threadId = null,
    attachments = []
  } = opts;

  const quotaEval = evaluateSendQuota(account.quotaConfig || {});
  if (!quotaEval.allowed) {
    account.quotaConfig = quotaEval.updatedConfig;
    await account.save();
    const err = new Error(quotaEval.reason);
    err.statusCode = 429;
    err.limitType = quotaEval.limitType;
    throw err;
  }

  const totalAttachBytes = (attachments || []).reduce((sum, a) => {
    const clean = String(a?.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
    return sum + Math.floor(clean.length * 0.75);
  }, 0);
  if (totalAttachBytes > MAX_ATTACHMENT_BYTES) {
    const err = new Error(`Total attachment size exceeds ${MAX_ATTACHMENT_MB}MB limit`);
    err.statusCode = 413;
    throw err;
  }

  const gmail = createGmailClient(account);
  const encodedMessage = buildRawMimeMessage({
    from: account.email,
    to,
    cc,
    bcc,
    replyTo,
    priority,
    subject,
    body,
    textFallback,
    isHtml: Boolean(isHtml),
    inReplyTo,
    references,
    attachments
  });

  const requestBody = { raw: encodedMessage };
  if (threadId) requestBody.threadId = threadId;

  const sendRes = await gmail.users.messages.send({
    userId: 'me',
    requestBody
  });

  account.quotaConfig = {
    ...quotaEval.updatedConfig,
    currentDayCount: (quotaEval.updatedConfig.currentDayCount || 0) + 1,
    currentMonthCount: (quotaEval.updatedConfig.currentMonthCount || 0) + 1
  };
  account.lastSentEmail = new Date();

  const totalRecipients = to.length + cc.length + bcc.length;
  account.sendingActivity.push({
    timestamp: new Date(),
    recipientEmail: to.join(', '),
    ccEmail: cc.length ? cc.join(', ') : null,
    bccEmail: bcc.length ? bcc.join(', ') : null,
    recipientName: to[0].split('@')[0],
    subject,
    totalRecipients,
    isHtml: Boolean(isHtml),
    status: 'success'
  });
  if (account.sendingActivity.length > 50) {
    account.sendingActivity = account.sendingActivity.slice(-50);
  }
  if (!account.adminAuditLog) account.adminAuditLog = [];
  account.adminAuditLog.push({
    timestamp: new Date(),
    action: 'email_sent',
    admin: actorEmail || account.email,
    details: `Email sent to ${totalRecipients} recipient(s)${attachments.length ? ` with ${attachments.length} attachment(s)` : ''}`,
    previousValue: null,
    newValue: {
      to,
      cc,
      bcc,
      subject,
      messageId: sendRes.data.id,
      isHtml: Boolean(isHtml),
      attachmentCount: attachments.length
    },
    status: 'success'
  });

  await account.save();
  return { sendRes, totalRecipients };
}

async function processAccountMailQueue(account) {
  const now = new Date();
  let modified = false;

  // 1. Unsnooze due emails
  const dueSnoozed = (account.snoozedEmails || []).filter(
    (s) => s.status === 'snoozed' && new Date(s.wakeAt) <= now
  );
  if (dueSnoozed.length > 0) {
    const gmail = createGmailClient(account);
    for (const item of dueSnoozed) {
      try {
        await gmail.users.messages.modify({
          userId: 'me',
          id: item.messageId,
          requestBody: { addLabelIds: ['INBOX', 'UNREAD'], removeLabelIds: [] }
        });
        item.status = 'woken';
        modified = true;
      } catch (err) {
        logger.warn('Failed to unsnooze message', { email: account.email, messageId: item.messageId, error: err.message });
      }
    }
  }

  // 2. Dispatch due scheduled emails
  const dueScheduled = (account.scheduledEmails || []).filter(
    (s) => s.status === 'pending' && new Date(s.sendAt) <= now
  );
  for (const job of dueScheduled) {
    try {
      await sendEmailForAccount(account, {
        to: job.to,
        cc: job.cc || [],
        bcc: job.bcc || [],
        replyTo: job.replyTo || '',
        priority: job.priority || 'normal',
        subject: job.subject,
        body: job.body,
        textFallback: job.textFallback || '',
        isHtml: job.isHtml,
        inReplyTo: job.inReplyTo || '',
        references: job.references || '',
        threadId: job.threadId || null
      }, account.email);
      job.status = 'sent';
      modified = true;
    } catch (err) {
      job.status = 'failed';
      job.error = err.message;
      modified = true;
    }
  }

  if (modified) {
    await account.save();
  }
  return { woken: dueSnoozed.filter((s) => s.status === 'woken').length, sent: dueScheduled.filter((s) => s.status === 'sent').length };
}

const oauth2Client = createOAuthClient();

// OAuth scopes for Gmail and user profile access
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
];

/**
 * Helper: Generate CSRF token
 */
function generateCSRFToken() {
  const token = crypto.randomBytes(32).toString('hex');

  // Clean up old tokens if we have too many
  if (csrfTokens.size > MAX_CSRF_TOKENS) {
    const firstKey = csrfTokens.keys().next().value;
    csrfTokens.delete(firstKey);
  }

  // Set token to expire in 1 hour
  csrfTokens.set(token, { expires: Date.now() + 3600000 });
  return token;
}

/**
 * Helper: Verify CSRF token
 */
function verifyCSRFToken(token) {
  if (!token || !csrfTokens.has(token)) {
    return false;
  }

  const tokenData = csrfTokens.get(token);
  if (Date.now() > tokenData.expires) {
    csrfTokens.delete(token);
    return false;
  }

  // Consume token (one-time use)
  csrfTokens.delete(token);
  return true;
}

/**
 * Helper: Check login rate limit
 */
function checkLoginRateLimit(ipOrEmail) {
  const now = Date.now();

  if (!loginAttempts.has(ipOrEmail)) {
    loginAttempts.set(ipOrEmail, []);
  }

  const attempts = loginAttempts.get(ipOrEmail);

  // Remove attempts outside the window
  while (attempts.length > 0 && now - attempts[0] > LOGIN_ATTEMPT_WINDOW) {
    attempts.shift();
  }

  if (attempts.length >= MAX_LOGIN_ATTEMPTS) {
    return false; // Rate limited
  }

  attempts.push(now);
  return true;
}

/**
 * Middleware: Check if user is admin (password-protected)
 */
const checkAdmin = (req, res, next) => {
  const isAdmin = req.session?.isAdmin === true;
  const sessionId = req.sessionID || 'no-session';

  logger.debug('Admin check', {
    sessionId,
    isAdmin,
    sessionData: req.session ? Object.keys(req.session) : 'no-session'
  });

  if (!isAdmin) {
    logger.warn('Access denied - not admin', { sessionId });
    return res.status(403).json({
      error: 'Access denied. Admin privileges required.',
      debug: process.env.DEBUG ? { isAdmin, sessionId } : undefined
    });
  }

  logger.info('Admin access granted', { sessionId });
  next();
};

/**
 * Middleware: Check if user can access a specific Gmail account
 * Access is allowed if:
 * 1. User owns the account, OR
 * 2. Account is not premium (public access), OR
 * 3. User is admin
 */
const checkAccess = async (req, res, next) => {
  try {
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable. Please try again later.'
      });
    }

    const { email } = req.params;
    const userEmail = req.session.userEmail;
    const isAdmin = req.session.isAdmin;

    // Find the requested account in database
    const account = await Account.findOne({ email: email.toLowerCase() });

    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // If account is premium, only allow access to owner or admin
    if (account.isPremium) {
      const isOwner = userEmail === email.toLowerCase();
      if (!isOwner && !isAdmin) {
        return res.status(403).json({
          error: 'This is a premium account. Only the owner or admin can access it.',
          isPremium: true
        });
      }
    }

    req.account = account;
    return next();

  } catch (error) {
    console.error('Access check error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Email helper functions imported from ./lib/emailUtils

// Routes

/**
 * GET /csrf-token - Generate CSRF token for forms
 */
app.get('/csrf-token', (req, res) => {
  try {
    const token = generateCSRFToken();
    res.json({ csrfToken: token, timestamp: Date.now() });
  } catch (error) {
    console.error('Error generating CSRF token:', error);
    res.status(500).json({ error: 'Failed to generate security token' });
  }
});

/**
 * GET /logout - Clear admin session and redirect to home
 */
app.get('/logout', (req, res) => {
  req.session = null;
  res.clearCookie('session');
  res.clearCookie('session.sig');
  res.json({ success: true, message: 'Logged out successfully' });
});

/**
 * GET / - Landing page
 */
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'index.html'));
});

/**
 * GET /privacy - Privacy Policy page
 */
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'privacy.html'));
});

/**
 * GET /terms - Terms of Service page
 */
app.get('/terms', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'terms.html'));
});

/**
 * GET /author - Author profile page
 */
app.get('/author', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'author.html'));
});

/**
 * GET /credits - Credits and hosting thanks page
 */
app.get('/credits', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'credits.html'));
});

/**
 * GET /about.html - About page
 */
app.get('/about.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'about.html'));
});

/**
 * GET /health - Fast liveness probe for Render health checks
 */
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptimeSeconds: Math.floor(process.uptime()),
    dbConnected: mongoose.connection.readyState === 1,
    timestamp: new Date().toISOString()
  });
});

/**
 * GET /health/ready - Readiness check for MongoDB and required OAuth/Admin config
 */
app.get('/health/ready', (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const oauthConfigured = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
  const adminConfigured = Boolean(process.env.ADMIN_PASSWORD);
  const ready = dbReady && oauthConfigured && adminConfigured;

  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'degraded',
    checks: {
      database: dbReady ? 'connected' : 'disconnected',
      oauth: oauthConfigured ? 'configured' : 'missing',
      adminPassword: adminConfigured ? 'configured' : 'missing'
    },
    callbackUrl: getOAuthCallbackUrl(),
    timestamp: new Date().toISOString()
  });
});

/**
 * GET /api/stats - Public non-PII service pulse metrics
 */
app.get('/api/stats', async (req, res) => {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      return res.json({
        dbConnected: false,
        totalAccounts: 0,
        publicAccounts: 0,
        emailsLast24h: 0,
        totalEmailsSent: 0,
        uptimeSeconds: Math.floor(process.uptime())
      });
    }

    const accounts = await Account.find({}).select({
      isPremium: 1,
      sendingActivity: 1
    }).lean();

    const last24Hours = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const publicAccounts = accounts.filter((a) => !a.isPremium).length;
    const totalEmailsSent = accounts.reduce((sum, a) => sum + (a.sendingActivity?.length || 0), 0);
    const emailsLast24h = accounts.reduce((sum, a) => {
      return sum + (a.sendingActivity || []).filter((act) => new Date(act.timestamp) > last24Hours).length;
    }, 0);

    res.json({
      dbConnected: true,
      totalAccounts: accounts.length,
      publicAccounts,
      emailsLast24h,
      totalEmailsSent,
      uptimeSeconds: Math.floor(process.uptime())
    });
  } catch (error) {
    logger.error('Public stats error', { error: error.message });
    res.status(500).json({ error: 'Failed to load service stats' });
  }
});

/**
 * GET /auth/google - Initiate Google OAuth2 flow
 */
app.get('/auth/google', (req, res) => {
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent'
  });
  
  console.log('🔄 Redirecting to Google OAuth:', authUrl);
  res.redirect(authUrl);
});

/**
 * GET /auth/google/callback - Handle OAuth2 callback from Google
 */
app.get('/auth/google/callback', async (req, res) => {
  const { code } = req.query;
  
  if (!code) {
    return res.status(400).send('Authorization code not provided');
  }
  
  try {
    // Exchange authorization code for tokens
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    
    // Get user profile information
    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const { data: profile } = await oauth2.userinfo.get();
    
    const userEmail = profile.email.toLowerCase();
    
    // Store or update user account in database (with error handling)
    if (mongoose.connection.readyState === 1) {
      try {
        const updateDoc = {
          email: userEmail,
          lastAccessed: new Date()
        };
        if (tokens.refresh_token) {
          updateDoc.refreshToken = tokens.refresh_token;
        }
        await Account.findOneAndUpdate(
          { email: userEmail },
          updateDoc,
          {
            upsert: Boolean(tokens.refresh_token),
            new: true,
            timeout: 10000 // 10 second timeout
          }
        );
        console.log('✅ User account saved to database:', userEmail);
      } catch (dbError) {
        console.error('❌ Database save error:', dbError.message);
        // Continue without saving to database
        console.log('⚠️  Continuing without database save');
      }
    } else {
      console.log('⚠️  Database not connected, skipping account save');
    }
    
    // Store user email in session
    req.session.userEmail = userEmail;
    
    console.log('✅ User authenticated:', userEmail);
    
    // Redirect to inbox with the connected account
    res.redirect('/inbox.html');
    
  } catch (error) {
    console.error('❌ OAuth callback error:', error);
    res.status(500).send('Authentication failed');
  }
});

/**
 * GET /inbox/:email - Retrieve inbox emails for specified Gmail account
 * Query params: label (INBOX|SENT|STARRED|TRASH|SPAM|ALL|customLabelId), q, maxResults, pageToken
 */
app.get('/inbox/:email', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { label = 'INBOX', q = '', maxResults = '20', pageToken = '' } = req.query;

    // Opportunistically process any due snoozed or scheduled items for this account
    if (
      (account.snoozedEmails || []).some((s) => s.status === 'snoozed' && new Date(s.wakeAt) <= new Date()) ||
      (account.scheduledEmails || []).some((s) => s.status === 'pending' && new Date(s.sendAt) <= new Date())
    ) {
      await processAccountMailQueue(account);
    }

    const gmail = createGmailClient(account);
    const parsedMax = Math.min(50, Math.max(5, parseInt(maxResults, 10) || 20));

    const listParams = {
      userId: 'me',
      maxResults: parsedMax
    };

    if (label && label !== 'ALL') {
      listParams.labelIds = [label];
    }
    if (q && q.trim()) {
      listParams.q = q.trim();
    }
    if (pageToken && pageToken.trim()) {
      listParams.pageToken = pageToken.trim();
    }

    const { data: messageList } = await gmail.users.messages.list(listParams);
    const canCompose = req.session.userEmail === account.email || req.session.isAdmin === true;
    const contacts = extractUniqueContacts([], account.sendingActivity || []);
    const preferences = {
      signature: account.signature || { enabled: false, html: '' },
      undoSendSeconds: account.preferences?.undoSendSeconds ?? 5,
      splitPane: account.preferences?.splitPane ?? true
    };

    if (!messageList.messages) {
      return res.json({
        emails: [],
        account: account.email,
        isPremium: account.isPremium,
        canCompose,
        maxAttachmentMb: MAX_ATTACHMENT_MB,
        quotaConfig: account.quotaConfig || null,
        preferences,
        contacts,
        nextPageToken: null,
        resultSizeEstimate: 0
      });
    }

    const emailPromises = messageList.messages.map(async (message) => {
      const { data } = await gmail.users.messages.get({
        userId: 'me',
        id: message.id,
        format: 'full'
      });

      const headers = data.payload?.headers || [];
      const getHeader = (name) => headers.find((h) => h.name && h.name.toLowerCase() === name.toLowerCase())?.value || '';
      const subject = getHeader('Subject');
      const labelIds = data.labelIds || [];
      const detectedOtps = extractOtpCodes(subject, data.snippet || '');
      const attachments = extractAttachments(data.payload);

      return {
        id: message.id,
        threadId: data.threadId || null,
        subject,
        from: getHeader('From'),
        to: getHeader('To'),
        date: getHeader('Date'),
        snippet: data.snippet || '',
        labelIds,
        isUnread: labelIds.includes('UNREAD'),
        isStarred: labelIds.includes('STARRED'),
        hasAttachments: attachments.length > 0,
        attachmentCount: attachments.length,
        detectedOtp: detectedOtps[0] || null
      };
    });

    const emails = await Promise.all(emailPromises);
    const enrichedContacts = extractUniqueContacts(emails, account.sendingActivity || []);

    await Account.findByIdAndUpdate(account._id, { lastAccessed: new Date() });

    console.log(`📧 Retrieved ${emails.length} emails for ${account.email}`);
    res.json({
      emails,
      account: account.email,
      isPremium: account.isPremium,
      canCompose,
      maxAttachmentMb: MAX_ATTACHMENT_MB,
      quotaConfig: account.quotaConfig || null,
      preferences,
      contacts: enrichedContacts,
      nextPageToken: messageList.nextPageToken || null,
      resultSizeEstimate: messageList.resultSizeEstimate || emails.length
    });
  } catch (error) {
    console.error('❌ Inbox fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch inbox: ' + error.message });
  }
});

/**
 * GET /thread/:email/:threadId - Fetch full Gmail conversation thread with all messages
 */
app.get('/thread/:email/:threadId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { threadId } = req.params;
    const gmail = createGmailClient(account);

    const { data } = await gmail.users.threads.get({
      userId: 'me',
      id: threadId,
      format: 'full'
    });

    const messages = (data.messages || []).map(formatMessageDetail);
    res.json({
      threadId: data.id,
      messageCount: messages.length,
      subject: messages[0]?.subject || '(No Subject)',
      messages
    });
  } catch (error) {
    console.error('❌ Thread fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch conversation thread' });
  }
});

/**
 * GET /email/:email/:messageId - Get full email content with multi-view, attachments & intelligence
 */
app.get('/email/:email/:messageId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { messageId } = req.params;
    const gmail = createGmailClient(account);

    const { data } = await gmail.users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'full'
    });

    res.json(formatMessageDetail(data));
  } catch (error) {
    console.error('❌ Email fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch email' });
  }
});

/**
 * GET /email/:email/:messageId/attachment/:attachmentId - Download or inline-preview an email attachment
 */
app.get('/email/:email/:messageId/attachment/:attachmentId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { messageId, attachmentId } = req.params;
    const filename = (req.query.filename || 'attachment').replace(/["\r\n\\\/]/g, '_');
    const mimeType = req.query.mimeType || 'application/octet-stream';
    const isInline = req.query.inline === '1';

    const gmail = createGmailClient(account);
    const { data } = await gmail.users.messages.attachments.get({
      userId: 'me',
      messageId,
      id: attachmentId
    });

    if (!data || !data.data) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    const base64 = data.data.replace(/-/g, '+').replace(/_/g, '/');
    const buffer = Buffer.from(base64, 'base64');

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buffer);
  } catch (error) {
    console.error('❌ Attachment download error:', error);
    res.status(500).json({ error: 'Failed to download attachment' });
  }
});

/**
 * GET /labels/:email - List Gmail system & custom labels
 */
app.get('/labels/:email', checkAccess, async (req, res) => {
  try {
    const gmail = createGmailClient(req.account);
    const { data } = await gmail.users.labels.list({ userId: 'me' });
    const rawLabels = data.labels || [];

    // Fetch counts for user labels and key system labels
    const userLabels = rawLabels.filter((l) => l.type === 'user').slice(0, 25);
    const detailedUser = await Promise.all(
      userLabels.map(async (lbl) => {
        try {
          const detail = await gmail.users.labels.get({ userId: 'me', id: lbl.id });
          return detail.data;
        } catch (_) {
          return lbl;
        }
      })
    );

    res.json({
      systemLabels: rawLabels.filter((l) => l.type === 'system'),
      userLabels: detailedUser
    });
  } catch (error) {
    console.error('❌ Labels fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch labels' });
  }
});

/**
 * POST /labels/:email - Create a custom Gmail label
 */
app.post('/labels/:email', checkAccess, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Label name is required' });
    }
    const gmail = createGmailClient(req.account);
    const { data } = await gmail.users.labels.create({
      userId: 'me',
      requestBody: {
        name: String(name).trim(),
        labelListVisibility: 'labelShow',
        messageListVisibility: 'show'
      }
    });
    res.json({ success: true, label: data });
  } catch (error) {
    const status = error.code || error.response?.status;
    if (status === 403) {
      return res.status(403).json({ error: 'Re-authorization required to create labels', insufficientScope: true, reauthUrl: '/auth/google' });
    }
    res.status(500).json({ error: 'Failed to create label: ' + error.message });
  }
});

/**
 * POST /email/:email/:messageId/labels - Add or remove custom labels on a message
 */
app.post('/email/:email/:messageId/labels', checkAccess, async (req, res) => {
  try {
    const { addLabelIds = [], removeLabelIds = [] } = req.body;
    const gmail = createGmailClient(req.account);
    const { data } = await gmail.users.messages.modify({
      userId: 'me',
      id: req.params.messageId,
      requestBody: { addLabelIds, removeLabelIds }
    });
    res.json({ success: true, labelIds: data.labelIds || [] });
  } catch (error) {
    const status = error.code || error.response?.status;
    if (status === 403) {
      return res.status(403).json({ error: 'Re-authorization required to modify labels', insufficientScope: true, reauthUrl: '/auth/google' });
    }
    res.status(500).json({ error: 'Failed to update labels' });
  }
});

/**
 * GET /drafts/:email - List Gmail drafts
 */
app.get('/drafts/:email', checkAccess, async (req, res) => {
  try {
    const gmail = createGmailClient(req.account);
    const { data: listData } = await gmail.users.drafts.list({ userId: 'me', maxResults: 25 });
    if (!listData.drafts || listData.drafts.length === 0) {
      return res.json({ drafts: [] });
    }

    const drafts = await Promise.all(
      listData.drafts.map(async (d) => {
        const { data } = await gmail.users.drafts.get({ userId: 'me', id: d.id, format: 'full' });
        const msg = data.message ? formatMessageDetail(data.message) : null;
        return {
          draftId: d.id,
          messageId: data.message?.id || null,
          threadId: data.message?.threadId || null,
          to: msg?.to || '',
          cc: msg?.cc || '',
          subject: msg?.subject || '(No Subject)',
          snippet: msg?.snippet || '',
          isHtml: Boolean(msg?.views?.html),
          body: msg?.views?.html || msg?.views?.text || ''
        };
      })
    );

    res.json({ drafts });
  } catch (error) {
    console.error('❌ Drafts fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch drafts' });
  }
});

/**
 * POST /drafts/:email - Create or update a Gmail draft (with full HTML & attachments)
 */
app.post('/drafts/:email', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const userEmail = req.session.userEmail;
    if (userEmail !== account.email && !req.session.isAdmin) {
      return res.status(403).json({ error: 'Only account owner or admin can save Gmail drafts' });
    }

    const { draftId, to = '', cc = '', bcc = '', replyTo = '', priority = 'normal', subject = '', body = '', textFallback = '', isHtml = false, attachments = [] } = req.body;
    const raw = buildRawMimeMessage({
      from: account.email,
      to: parseRecipientList(to),
      cc: parseRecipientList(cc),
      bcc: parseRecipientList(bcc),
      replyTo,
      priority,
      subject,
      body,
      textFallback,
      isHtml: Boolean(isHtml),
      attachments
    });

    const gmail = createGmailClient(account);
    const result = draftId
      ? await gmail.users.drafts.update({ userId: 'me', id: draftId, requestBody: { message: { raw } } })
      : await gmail.users.drafts.create({ userId: 'me', requestBody: { message: { raw } } });

    res.json({ success: true, draftId: result.data.id });
  } catch (error) {
    const status = error.code || error.response?.status;
    if (status === 403) {
      return res.status(403).json({ error: 'Re-authorization required to save Gmail drafts', insufficientScope: true, reauthUrl: '/auth/google' });
    }
    res.status(500).json({ error: 'Failed to save draft: ' + error.message });
  }
});

/**
 * POST /drafts/:email/:draftId/send - Send an existing Gmail draft
 */
app.post('/drafts/:email/:draftId/send', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    if (req.session.userEmail !== account.email && !req.session.isAdmin) {
      return res.status(403).json({ error: 'Unauthorized to send draft' });
    }
    const gmail = createGmailClient(account);
    const { data } = await gmail.users.drafts.send({
      userId: 'me',
      requestBody: { id: req.params.draftId }
    });
    res.json({ success: true, messageId: data.id });
  } catch (error) {
    res.status(500).json({ error: 'Failed to send draft: ' + error.message });
  }
});

/**
 * DELETE /drafts/:email/:draftId - Delete a Gmail draft
 */
app.delete('/drafts/:email/:draftId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    if (req.session.userEmail !== account.email && !req.session.isAdmin) {
      return res.status(403).json({ error: 'Unauthorized to delete draft' });
    }
    const gmail = createGmailClient(account);
    await gmail.users.drafts.delete({ userId: 'me', id: req.params.draftId });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete draft' });
  }
});

/**
 * GET /account/:email/preferences & PUT /account/:email/preferences - Signatures & composer preferences
 */
app.get('/account/:email/preferences', checkAccess, (req, res) => {
  const { account } = req;
  res.json({
    signature: account.signature || { enabled: false, html: '' },
    preferences: account.preferences || { undoSendSeconds: 5, splitPane: true }
  });
});

app.put('/account/:email/preferences', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    if (req.session.userEmail !== account.email && !req.session.isAdmin) {
      return res.status(403).json({ error: 'Only account owner or admin can update preferences' });
    }
    const { signature, undoSendSeconds, splitPane } = req.body;
    if (signature !== undefined) {
      account.signature = {
        enabled: Boolean(signature.enabled),
        html: String(signature.html || '').slice(0, 10000)
      };
    }
    if (!account.preferences) account.preferences = { undoSendSeconds: 5, splitPane: true };
    if (undoSendSeconds !== undefined) {
      account.preferences.undoSendSeconds = Math.min(30, Math.max(0, parseInt(undoSendSeconds, 10) || 0));
    }
    if (splitPane !== undefined) {
      account.preferences.splitPane = Boolean(splitPane);
    }
    await account.save();
    res.json({ success: true, signature: account.signature, preferences: account.preferences });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update preferences' });
  }
});

/**
 * Scheduled Send endpoints: GET /scheduled/:email, POST /scheduled/:email, DELETE /scheduled/:email/:jobId
 */
app.get('/scheduled/:email', checkAccess, (req, res) => {
  const pending = (req.account.scheduledEmails || [])
    .filter((s) => s.status === 'pending')
    .sort((a, b) => new Date(a.sendAt) - new Date(b.sendAt));
  res.json({ scheduled: pending });
});

app.post('/scheduled/:email', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    if (req.session.userEmail !== account.email && !req.session.isAdmin) {
      return res.status(403).json({ error: 'Only account owner or admin can schedule emails' });
    }
    const { to, cc, bcc, replyTo, priority, subject, body, textFallback, isHtml, threadId, inReplyTo, references, sendAt } = req.body;
    const toList = parseRecipientList(to);
    if (!toList.length || !subject || !body || !sendAt) {
      return res.status(400).json({ error: 'Recipients, subject, body, and sendAt are required' });
    }
    const sendDate = new Date(sendAt);
    if (isNaN(sendDate.getTime()) || sendDate.getTime() < Date.now() - 60000) {
      return res.status(400).json({ error: 'Invalid or past schedule time' });
    }

    if (!account.scheduledEmails) account.scheduledEmails = [];
    account.scheduledEmails.push({
      to: toList,
      cc: parseRecipientList(cc),
      bcc: parseRecipientList(bcc),
      replyTo: replyTo || null,
      priority: priority || 'normal',
      subject,
      body,
      textFallback: textFallback || null,
      isHtml: Boolean(isHtml),
      threadId: threadId || null,
      inReplyTo: inReplyTo || null,
      references: references || null,
      sendAt: sendDate,
      status: 'pending'
    });
    await account.save();
    const created = account.scheduledEmails[account.scheduledEmails.length - 1];
    res.json({ success: true, scheduled: created });
  } catch (error) {
    res.status(500).json({ error: 'Failed to schedule email' });
  }
});

app.delete('/scheduled/:email/:jobId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    if (req.session.userEmail !== account.email && !req.session.isAdmin) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    const job = (account.scheduledEmails || []).id(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Scheduled email not found' });
    job.status = 'cancelled';
    await account.save();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to cancel scheduled email' });
  }
});

/**
 * Snooze endpoints: GET /snoozed/:email, POST /snooze/:email/:messageId, POST /unsnooze/:email/:messageId
 */
app.get('/snoozed/:email', checkAccess, (req, res) => {
  const snoozed = (req.account.snoozedEmails || [])
    .filter((s) => s.status === 'snoozed')
    .sort((a, b) => new Date(a.wakeAt) - new Date(b.wakeAt));
  res.json({ snoozed });
});

app.post('/snooze/:email/:messageId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { messageId } = req.params;
    const { wakeAt, threadId, subject = '', from = '', snippet = '' } = req.body;
    const wakeDate = new Date(wakeAt);
    if (isNaN(wakeDate.getTime()) || wakeDate <= new Date()) {
      return res.status(400).json({ error: 'Valid future wakeAt date is required' });
    }

    const gmail = createGmailClient(account);
    await gmail.users.messages.modify({
      userId: 'me',
      id: messageId,
      requestBody: { removeLabelIds: ['INBOX'] }
    });

    if (!account.snoozedEmails) account.snoozedEmails = [];
    account.snoozedEmails.push({
      messageId,
      threadId: threadId || null,
      subject,
      from,
      snippet,
      wakeAt: wakeDate,
      status: 'snoozed'
    });
    await account.save();
    res.json({ success: true, wakeAt: wakeDate });
  } catch (error) {
    const status = error.code || error.response?.status;
    if (status === 403) {
      return res.status(403).json({ error: 'Re-authorization required to snooze emails', insufficientScope: true, reauthUrl: '/auth/google' });
    }
    res.status(500).json({ error: 'Failed to snooze email' });
  }
});

app.post('/unsnooze/:email/:messageId', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { messageId } = req.params;
    const gmail = createGmailClient(account);
    await gmail.users.messages.modify({
      userId: 'me',
      id: messageId,
      requestBody: { addLabelIds: ['INBOX'] }
    });
    (account.snoozedEmails || []).forEach((s) => {
      if (s.messageId === messageId && s.status === 'snoozed') s.status = 'woken';
    });
    await account.save();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to unsnooze email' });
  }
});

/**
 * GET /api/cron/process-mail-queue - Sweeps due scheduled & snoozed emails across accounts
 */
app.get('/api/cron/process-mail-queue', async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database unavailable' });
    }
    const now = new Date();
    const accounts = await Account.find({
      $or: [
        { 'snoozedEmails': { $elemMatch: { status: 'snoozed', wakeAt: { $lte: now } } } },
        { 'scheduledEmails': { $elemMatch: { status: 'pending', sendAt: { $lte: now } } } }
      ]
    });
    let totalWoken = 0;
    let totalSent = 0;
    for (const acc of accounts) {
      const r = await processAccountMailQueue(acc);
      totalWoken += r.woken;
      totalSent += r.sent;
    }
    res.json({ processedAccounts: accounts.length, woken: totalWoken, sent: totalSent });
  } catch (error) {
    res.status(500).json({ error: 'Queue sweep failed: ' + error.message });
  }
});

/**
 * POST /email/:email/:messageId/modify - Modify message labels in Gmail (archive/trash/read/unread/star/unstar)
 */
app.post('/email/:email/:messageId/modify', checkAccess, async (req, res) => {
  try {
    const { account } = req;
    const { messageId } = req.params;
    const { action } = req.body;

    const actionMap = {
      'archive': { addLabelIds: [], removeLabelIds: ['INBOX'] },
      'unarchive': { addLabelIds: ['INBOX'], removeLabelIds: [] },
      'delete': { addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] },
      'mark-read': { addLabelIds: [], removeLabelIds: ['UNREAD'] },
      'mark-unread': { addLabelIds: ['UNREAD'], removeLabelIds: [] },
      'star': { addLabelIds: ['STARRED'], removeLabelIds: [] },
      'unstar': { addLabelIds: [], removeLabelIds: ['STARRED'] }
    };

    if (!action || !actionMap[action]) {
      return res.status(400).json({ error: 'Invalid modify action' });
    }

    const accountOAuth = createOAuthClient();
    accountOAuth.setCredentials({
      refresh_token: account.refreshToken
    });

    const gmail = google.gmail({ version: 'v1', auth: accountOAuth });
    const { data } = await gmail.users.messages.modify({
      userId: 'me',
      id: messageId,
      requestBody: actionMap[action]
    });

    res.json({
      success: true,
      action,
      id: messageId,
      labelIds: data.labelIds || []
    });
  } catch (error) {
    const status = error.code || error.response?.status;
    if (status === 403) {
      return res.status(403).json({
        error: 'This account needs re-authorization to sync Inbox modifications to Gmail.',
        insufficientScope: true,
        reauthUrl: '/auth/google'
      });
    }
    console.error('❌ Message modify error:', error);
    res.status(500).json({ error: 'Failed to modify message' });
  }
});

/**
 * GET /accounts - List all stored Gmail accounts (Admin only)
 */
app.get('/accounts', checkAdmin, async (req, res) => {
  try {
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable. Please try again later.',
        accounts: []
      });
    }

    const accounts = await Account.find({}).select({
      email: 1,
      isPremium: 1,
      lock: 1,
      createdAt: 1,
      lastAccessed: 1,
      lastSentEmail: 1,
      quotaConfig: 1,
      sendingActivity: { $slice: -5 },
      note: 1,
      tags: 1
    }).sort({ createdAt: -1 });

    console.log(`👨‍💼 Admin requested accounts list`);
    res.json({ accounts });

  } catch (error) {
    console.error('❌ Accounts fetch error:', error);
    res.status(500).json({
      error: 'Failed to fetch accounts: ' + error.message,
      accounts: []
    });
  }
});

/**
 * GET /available-accounts - Get accounts available to current user
 */
app.get('/available-accounts', async (req, res) => {
  try {
    // Check if MongoDB is connected
    if (mongoose.connection.readyState !== 1) {
      return res.json({ 
        accounts: [],
        message: 'Database temporarily unavailable'
      });
    }
    
    const userEmail = req.session.userEmail;
    const isAdmin = req.session.isAdmin;
    
    let query = {};
    
    if (!isAdmin && userEmail) {
      // Regular users can see their own accounts and non-premium accounts
      query = {
        $or: [
          { email: userEmail },
          { isPremium: false }
        ]
      };
    } else if (isAdmin) {
      // Admin can see all accounts
      query = {};
    } else {
      // Non-authenticated users can only see non-premium accounts
      query = { isPremium: false };
    }
    
    const accounts = await Account.find(query).select({
      email: 1,
      isPremium: 1
    }).sort({ email: 1 });

    const enriched = accounts.map((acc) => ({
      email: acc.email,
      isPremium: acc.isPremium,
      isOwner: Boolean(isAdmin || (userEmail && userEmail === acc.email))
    }));

    res.json({ accounts: enriched, isAdmin: Boolean(isAdmin), userEmail: userEmail || null });
    
  } catch (error) {
    console.error('❌ Available accounts fetch error:', error);
    res.json({ 
      accounts: [],
      error: 'Failed to fetch available accounts: ' + error.message
    });
  }
});

/**
 * POST /admin/lock/:email - Lock account with reason and optional expiry - Admin only
 * Body: { reason: string, expiry: optional ISO date string }
 */
app.post('/admin/lock/:email', checkAdmin, async (req, res) => {
  try {
    const { email } = req.params;
    const { reason, expiry } = req.body;
    const adminEmail = req.session.userEmail || 'admin';

    if (!reason) {
      return res.status(400).json({ error: 'Lock reason is required' });
    }

    const account = await Account.findOne({ email: email.toLowerCase() });

    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Lock account with metadata
    account.isPremium = true;
    account.lock = {
      isLocked: true,
      reason: reason,
      actor: adminEmail,
      timestamp: new Date(),
      expiry: expiry ? new Date(expiry) : null,
      unlockHistory: account.lock?.unlockHistory || []
    };

    // Add audit log entry
    if (!account.adminAuditLog) {
      account.adminAuditLog = [];
    }

    account.adminAuditLog.push({
      timestamp: new Date(),
      action: 'account_locked',
      admin: adminEmail,
      details: `Account locked with reason: ${reason}`,
      newValue: {
        reason: reason,
        expiry: expiry || null
      },
      status: 'success'
    });

    await account.save();

    console.log(`🔒 Admin locked account: ${email} (reason: ${reason})`);

    res.json({
      success: true,
      message: `Account ${email} locked`,
      account: {
        email: account.email,
        isPremium: account.isPremium,
        lock: account.lock
      }
    });

  } catch (error) {
    console.error('❌ Account lock error:', error);
    res.status(500).json({ error: 'Failed to lock account' });
  }
});

/**
 * POST /admin/unlock/:email - Unlock account (make public) - Admin only
 * Body: { reason: optional unlock reason }
 */
app.post('/admin/unlock/:email', checkAdmin, async (req, res) => {
  try {
    const { email } = req.params;
    const { reason } = req.body;
    const adminEmail = req.session.userEmail || 'admin';

    const account = await Account.findOne({ email: email.toLowerCase() });

    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Record unlock in history before unlocking
    if (!account.lock) {
      account.lock = {
        isLocked: false,
        reason: null,
        actor: null,
        timestamp: null,
        expiry: null,
        unlockHistory: []
      };
    }

    if (account.lock.isLocked) {
      account.lock.unlockHistory.push({
        unlockedAt: new Date(),
        unlockedBy: adminEmail,
        reason: reason || 'No reason provided'
      });
    }

    // Unlock account (make public)
    account.isPremium = false;
    account.lock.isLocked = false;

    if (!account.adminAuditLog) {
      account.adminAuditLog = [];
    }
    account.adminAuditLog.push({
      timestamp: new Date(),
      action: 'account_unlocked',
      admin: adminEmail,
      details: `Account unlocked with reason: ${reason || 'No reason provided'}`,
      status: 'success'
    });

    await account.save();

    console.log(`🔓 Admin unlocked account: ${email}`);

    res.json({
      success: true,
      message: `Account ${email} unlocked`,
      account: {
        email: account.email,
        isPremium: account.isPremium,
        lock: account.lock
      }
    });

  } catch (error) {
    console.error('❌ Account unlock error:', error);
    res.status(500).json({ error: 'Failed to unlock account' });
  }
});

/**
 * GET /admin/lock-history/:email - Get lock/unlock history for an account - Admin only
 */
app.get('/admin/lock-history/:email', checkAdmin, async (req, res) => {
  try {
    const { email } = req.params;

    const account = await Account.findOne({ email: email.toLowerCase() });

    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const lockData = account.lock || {
      isLocked: false,
      reason: null,
      actor: null,
      timestamp: null,
      expiry: null,
      unlockHistory: []
    };

    res.json({
      email: account.email,
      currentLockStatus: {
        isLocked: lockData.isLocked,
        reason: lockData.reason,
        actor: lockData.actor,
        timestamp: lockData.timestamp,
        expiry: lockData.expiry
      },
      unlockHistory: lockData.unlockHistory || [],
      totalUnlocks: (lockData.unlockHistory || []).length
    });

  } catch (error) {
    console.error('❌ Lock history fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch lock history' });
  }
});

/**
 * GET /admin/accounts/search - Search and filter accounts - Admin only
 * Query params: search (email), locked (true/false), premium (true/false)
 */
app.get('/admin/accounts/search', checkAdmin, async (req, res) => {
  try {
    const { search, locked, premium } = req.query;

    let query = {};

    if (search) {
      query.email = { $regex: search, $options: 'i' };
    }

    if (locked !== undefined) {
      const isLocked = locked === 'true';
      query['lock.isLocked'] = isLocked;
    }

    if (premium !== undefined) {
      const isPremium = premium === 'true';
      query.isPremium = isPremium;
    }

    const accounts = await Account.find(query).select({
      email: 1,
      isPremium: 1,
      lock: 1,
      createdAt: 1,
      lastAccessed: 1
    }).sort({ createdAt: -1 });

    const total = accounts.length;
    const locked_count = accounts.filter(a => a.lock?.isLocked).length;
    const premium_count = accounts.filter(a => a.isPremium).length;

    res.json({
      total,
      locked_count,
      premium_count,
      accounts
    });

  } catch (error) {
    console.error('❌ Account search error:', error);
    res.status(500).json({ error: 'Failed to search accounts' });
  }
});

/**
 * GET /admin - Serve admin dashboard
 */
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'admin.html'));
});

/**
 * GET /admin/session - Check if current session is authenticated as admin
 */
app.get('/admin/session', (req, res) => {
  res.json({
    isAdmin: req.session?.isAdmin === true,
    adminLoginTime: req.session?.adminLoginTime || null
  });
});

/**
 * POST /admin/account/:email/verify-token - Test stored OAuth refresh token health
 */
app.post('/admin/account/:email/verify-token', checkAdmin, async (req, res) => {
  try {
    const { email } = req.params;
    const adminEmail = req.session.userEmail || 'admin';
    const account = await Account.findOne({ email: email.toLowerCase() });

    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const accountOAuth = createOAuthClient();
    accountOAuth.setCredentials({ refresh_token: account.refreshToken });
    const gmail = google.gmail({ version: 'v1', auth: accountOAuth });

    try {
      const { data: profile } = await gmail.users.getProfile({ userId: 'me' });
      if (!account.adminAuditLog) account.adminAuditLog = [];
      account.adminAuditLog.push({
        timestamp: new Date(),
        action: 'token_verified',
        admin: adminEmail,
        details: `Token verified healthy (${profile.messagesTotal || 0} messages)`,
        status: 'success'
      });
      await account.save();

      return res.json({
        healthy: true,
        email: account.email,
        messagesTotal: profile.messagesTotal || 0,
        threadsTotal: profile.threadsTotal || 0,
        checkedAt: new Date()
      });
    } catch (oauthErr) {
      if (!account.adminAuditLog) account.adminAuditLog = [];
      account.adminAuditLog.push({
        timestamp: new Date(),
        action: 'token_verified',
        admin: adminEmail,
        details: `Token check failed: ${oauthErr.message}`,
        status: 'failed'
      });
      await account.save();

      return res.status(200).json({
        healthy: false,
        email: account.email,
        error: oauthErr.message,
        checkedAt: new Date()
      });
    }
  } catch (error) {
    console.error('❌ Verify token error:', error);
    res.status(500).json({ error: 'Failed to verify account token' });
  }
});

/**
 * POST /admin/login - Admin login with password and rate limiting
 */
app.post('/admin/login', (req, res) => {
  const { password, csrfToken } = req.body;

  // Validate CSRF token for POST request
  if (!csrfToken || !verifyCSRFToken(csrfToken)) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token' });
  }

  // Get client IP (useful for rate limiting)
  const clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';

  // Check rate limit
  if (!checkLoginRateLimit(clientIP)) {
    console.warn(`🚨 Login rate limit exceeded for IP: ${clientIP}`);
    return res.status(429).json({
      error: 'Too many login attempts. Please try again later.',
      retryAfter: Math.ceil(LOGIN_ATTEMPT_WINDOW / 1000)
    });
  }

  // Get admin password from environment variable
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!adminPassword) {
    console.error('❌ ADMIN_PASSWORD environment variable not set');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  if (password === adminPassword) {
    req.session.isAdmin = true;
    req.session.adminLoginTime = Date.now();
    console.log(`✅ Admin login successful from IP: ${clientIP}`);
    res.json({ success: true, message: 'Admin login successful' });
  } else {
    console.warn(`⚠️  Failed admin login attempt from IP: ${clientIP}`);
    res.status(401).json({ error: 'Invalid admin password' });
  }
});

/**
 * POST /send - Send email via Gmail API
 * Requires: email (sender), to (recipient or array), subject, body
 * Optional: cc, bcc (comma-separated or arrays), isHtml (boolean)
 * Features: validation, rate-limiting, activity tracking, HTML support, multiple recipients
 */
app.post('/send', async (req, res) => {
  try {
    const {
      email,
      to,
      subject,
      body,
      cc,
      bcc,
      replyTo,
      priority,
      textFallback,
      isHtml,
      inReplyTo,
      references,
      threadId,
      attachments = []
    } = req.body;
    const userEmail = req.session.userEmail;

    if (!email || !to || !subject || !body) {
      return res.status(400).json({
        error: 'Missing required fields: email, to, subject, body'
      });
    }

    if (!EMAIL_REGEX.test(email)) {
      return res.status(400).json({
        error: 'Invalid sender email address format'
      });
    }

    const recipientsTo = parseRecipientList(to);
    const recipientsCc = parseRecipientList(cc);
    const recipientsBcc = parseRecipientList(bcc);

    if (recipientsTo.length === 0) {
      return res.status(400).json({
        error: 'At least one valid recipient is required in the To field'
      });
    }

    const allCcBcc = [...recipientsCc, ...recipientsBcc];
    if ((cc || bcc) && allCcBcc.length === 0) {
      return res.status(400).json({
        error: 'Cc or Bcc fields contain invalid email addresses'
      });
    }

    if (userEmail !== email.toLowerCase() && !req.session.isAdmin) {
      return res.status(403).json({
        error: 'You can only send emails from your own account'
      });
    }

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable. Please try again later.'
      });
    }

    const account = await Account.findOne({ email: email.toLowerCase() });
    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const RATE_LIMIT_INTERVAL = 2000;
    if (account.lastSentEmail) {
      const timeSinceLastEmail = Date.now() - new Date(account.lastSentEmail).getTime();
      if (timeSinceLastEmail < RATE_LIMIT_INTERVAL) {
        return res.status(429).json({
          error: 'Please wait before sending another email',
          retryAfter: Math.ceil((RATE_LIMIT_INTERVAL - timeSinceLastEmail) / 1000)
        });
      }
    }

    const { sendRes, totalRecipients } = await sendEmailForAccount(account, {
      to: recipientsTo,
      cc: recipientsCc,
      bcc: recipientsBcc,
      replyTo: replyTo || '',
      priority: priority || 'normal',
      subject,
      body,
      textFallback: textFallback || '',
      isHtml: Boolean(isHtml),
      inReplyTo: inReplyTo || '',
      references: references || '',
      threadId: threadId || null,
      attachments: Array.isArray(attachments) ? attachments : []
    }, userEmail || email);

    console.log(`📧 Email sent from ${email} to ${recipientsTo.length} recipient(s) (Cc: ${recipientsCc.length}, Bcc: ${recipientsBcc.length}): "${subject}"`);

    res.json({
      success: true,
      message: 'Email sent successfully',
      messageId: sendRes.data.id,
      threadId: sendRes.data.threadId || threadId || null,
      recipients: totalRecipients,
      subject,
      timestamp: new Date(),
      recipientSummary: {
        to: recipientsTo.length,
        cc: recipientsCc.length,
        bcc: recipientsBcc.length
      }
    });

  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message, limitType: error.limitType });
    }
    console.error('❌ Send email error:', error.message);

    try {
      const { email, to, subject } = req.body;
      const userEmail = req.session.userEmail;
      if (email) {
        const account = await Account.findOne({ email: email.toLowerCase() });
        if (account) {
          const recipientName = to ? (Array.isArray(to) ? to[0] : to).split('@')[0] : 'unknown';
          const recipientEmail = Array.isArray(to) ? to.join(', ') : to || 'unknown';
          account.sendingActivity.push({
            timestamp: new Date(),
            recipientEmail,
            recipientName,
            subject: subject || 'unknown',
            status: 'failed',
            errorMessage: error.message
          });
          if (!account.adminAuditLog) account.adminAuditLog = [];
          account.adminAuditLog.push({
            timestamp: new Date(),
            action: 'email_sent',
            admin: userEmail || email,
            details: `Failed to send email: ${error.message}`,
            previousValue: null,
            newValue: { to: recipientEmail, subject: subject || 'unknown', errorMessage: error.message },
            status: 'failed'
          });
          if (account.sendingActivity.length > 50) {
            account.sendingActivity = account.sendingActivity.slice(-50);
          }
          await account.save();
        }
      }
    } catch (dbError) {
      console.error('❌ Failed to record send error:', dbError.message);
    }

    res.status(500).json({
      error: 'Failed to send email',
      details: error.message,
      timestamp: new Date()
    });
  }
});

/**
 * GET /sending-activity/:email - Get sending activity for an account (Admin only)
 */
app.get('/sending-activity/:email', checkAdmin, async (req, res) => {
  try {
    const { email } = req.params;

    const account = await Account.findOne({ email: email.toLowerCase() });
    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Return last 20 sending activities
    const activity = account.sendingActivity.slice(-20).reverse();

    res.json({
      email: account.email,
      totalSent: account.sendingActivity.length,
      recentActivity: activity
    });

  } catch (error) {
    console.error('❌ Sending activity fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch sending activity' });
  }
});

/**
 * GET /admin/dashboard/analytics - Get real-time dashboard statistics - Admin only
 */
app.get('/admin/dashboard/analytics', checkAdmin, async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable'
      });
    }

    const accounts = await Account.find({}).select({
      email: 1,
      isPremium: 1,
      lock: 1,
      createdAt: 1,
      lastAccessed: 1,
      sendingActivity: 1,
      quotaConfig: 1
    });

    const totalAccounts = accounts.length;
    const premiumAccounts = accounts.filter(a => a.isPremium).length;
    const lockedAccounts = accounts.filter(a => a.lock?.isLocked).length;
    const totalEmailsSent = accounts.reduce((sum, a) => sum + (a.sendingActivity?.length || 0), 0);

    // Calculate sending activity in last 24 hours
    const last24Hours = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const emailsLast24h = accounts.reduce((sum, a) => {
      const count = (a.sendingActivity || []).filter(activity =>
        new Date(activity.timestamp) > last24Hours
      ).length;
      return sum + count;
    }, 0);

    // Calculate send failures
    const failedEmails = accounts.reduce((sum, a) => {
      const count = (a.sendingActivity || []).filter(activity =>
        activity.status === 'failed'
      ).length;
      return sum + count;
    }, 0);

    // Get accounts with quota limits
    const accountsWithQuota = accounts.filter(a =>
      a.quotaConfig?.dailyLimit || a.quotaConfig?.monthlyLimit
    ).length;

    // Calculate hourly send stats for heat map
    const hourlyStats = {};
    for (let i = 0; i < 24; i++) {
      hourlyStats[i] = 0;
    }

    const now = new Date();
    accounts.forEach(account => {
      (account.sendingActivity || []).forEach(activity => {
        const actDate = new Date(activity.timestamp);
        // Check if activity is from today
        if (actDate.toDateString() === now.toDateString()) {
          const hour = actDate.getHours();
          hourlyStats[hour]++;
        }
      });
    });

    res.json({
      summary: {
        totalAccounts,
        premiumAccounts,
        publicAccounts: totalAccounts - premiumAccounts,
        lockedAccounts,
        accountsWithQuota
      },
      activity: {
        totalEmailsSent,
        emailsLast24h,
        failedEmails,
        successRate: totalEmailsSent > 0 ?
          Math.round(((totalEmailsSent - failedEmails) / totalEmailsSent) * 100) : 0
      },
      hourlyStats,
      timestamp: new Date()
    });

  } catch (error) {
    console.error('❌ Dashboard analytics error:', error);
    res.status(500).json({ error: 'Failed to fetch analytics' });
  }
});

/**
 * POST /admin/account/:email/quota - Set send quota for account - Admin only
 * Body: { dailyLimit: number or null, monthlyLimit: number or null }
 */
app.post('/admin/account/:email/quota', checkAdmin, async (req, res) => {
  try {
    const { email } = req.params;
    const { dailyLimit, monthlyLimit } = req.body;
    const adminEmail = req.session.userEmail || 'admin';

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable'
      });
    }

    const account = await Account.findOne({ email: email.toLowerCase() });

    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Record old values for audit
    const previousValue = {
      dailyLimit: account.quotaConfig?.dailyLimit,
      monthlyLimit: account.quotaConfig?.monthlyLimit
    };

    // Update quota config
    if (!account.quotaConfig) {
      account.quotaConfig = {
        dailyLimit: null,
        monthlyLimit: null,
        currentDayCount: 0,
        currentMonthCount: 0,
        lastDayReset: new Date(),
        lastMonthReset: new Date()
      };
    }

    account.quotaConfig.dailyLimit = dailyLimit || null;
    account.quotaConfig.monthlyLimit = monthlyLimit || null;

    // Add audit log entry
    if (!account.adminAuditLog) {
      account.adminAuditLog = [];
    }

    account.adminAuditLog.push({
      timestamp: new Date(),
      action: 'quota_set',
      admin: adminEmail,
      details: `Quota updated for account`,
      previousValue: previousValue,
      newValue: {
        dailyLimit,
        monthlyLimit
      },
      status: 'success'
    });

    await account.save();

    console.log(`✅ Admin set quota for ${email}: Daily=${dailyLimit || 'unlimited'}, Monthly=${monthlyLimit || 'unlimited'}`);

    res.json({
      success: true,
      message: `Quota updated for ${email}`,
      quotaConfig: account.quotaConfig
    });

  } catch (error) {
    console.error('❌ Quota set error:', error);
    res.status(500).json({ error: 'Failed to set quota' });
  }
});

/**
 * GET /admin/audit-log - Get full admin audit log - Admin only
 * Query params: email (filter by account), action (filter by action type), limit (default 100)
 */
app.get('/admin/audit-log', checkAdmin, async (req, res) => {
  try {
    const { email, action, limit = 100 } = req.query;

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable',
        auditLog: []
      });
    }

    let query = {};

    if (email) {
      query.email = new RegExp(email, 'i');
    }

    if (action) {
      query['adminAuditLog.action'] = action;
    }

    const accounts = await Account.find(query).select({
      email: 1,
      adminAuditLog: 1
    }).sort({ 'adminAuditLog.timestamp': -1 });

    // Flatten and merge audit logs from all accounts
    const auditLog = [];
    accounts.forEach(account => {
      (account.adminAuditLog || []).forEach(log => {
        auditLog.push({
          email: account.email,
          ...log.toObject ? log.toObject() : log
        });
      });
    });

    // Sort by timestamp descending
    auditLog.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    // Apply limit
    const limitedLog = auditLog.slice(0, parseInt(limit));

    res.json({
      total: auditLog.length,
      returned: limitedLog.length,
      auditLog: limitedLog
    });

  } catch (error) {
    console.error('❌ Audit log fetch error:', error);
    res.status(500).json({
      error: 'Failed to fetch audit log',
      auditLog: []
    });
  }
});

/**
 * POST /admin/bulk-action - Perform bulk operations on accounts - Admin only
 * Body: { action: 'lock'|'unlock', emails: [array], reason: string, expiry?: date }
 */
app.post('/admin/bulk-action', checkAdmin, async (req, res) => {
  try {
    const { action, emails, reason, expiry } = req.body;
    const adminEmail = req.session.userEmail || 'admin';

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        error: 'Database temporarily unavailable'
      });
    }

    if (!action || !emails || !Array.isArray(emails) || emails.length === 0) {
      return res.status(400).json({
        error: 'Invalid request: action and emails array required'
      });
    }

    if (!['lock', 'unlock'].includes(action)) {
      return res.status(400).json({
        error: 'Invalid action. Must be "lock" or "unlock"'
      });
    }

    if (action === 'lock' && !reason) {
      return res.status(400).json({
        error: 'Lock reason is required for bulk lock operation'
      });
    }

    const results = {
      successful: [],
      failed: []
    };

    for (const emailAddr of emails) {
      try {
        const account = await Account.findOne({ email: emailAddr.toLowerCase() });

        if (!account) {
          results.failed.push({
            email: emailAddr,
            error: 'Account not found'
          });
          continue;
        }

        if (action === 'lock') {
          account.isPremium = true;
          account.lock = {
            isLocked: true,
            reason: reason,
            actor: adminEmail,
            timestamp: new Date(),
            expiry: expiry ? new Date(expiry) : null,
            unlockHistory: account.lock?.unlockHistory || []
          };
        } else if (action === 'unlock') {
          if (account.lock?.isLocked) {
            account.lock.unlockHistory.push({
              unlockedAt: new Date(),
              unlockedBy: adminEmail,
              reason: reason || 'Bulk unlock operation'
            });
          }
          account.isPremium = false;
          account.lock = {
            isLocked: false,
            reason: null,
            actor: null,
            timestamp: null,
            expiry: null,
            unlockHistory: account.lock?.unlockHistory || []
          };
        }

        // Add audit log
        if (!account.adminAuditLog) {
          account.adminAuditLog = [];
        }

        account.adminAuditLog.push({
          timestamp: new Date(),
          action: 'bulk_operation',
          admin: adminEmail,
          details: `Bulk ${action} operation${reason ? ` (${reason})` : ''}`,
          status: 'success'
        });

        await account.save();
        results.successful.push({ email: emailAddr, action });

      } catch (error) {
        results.failed.push({
          email: emailAddr,
          error: error.message
        });
      }
    }

    console.log(`📋 Admin performed bulk ${action} operation on ${results.successful.length} accounts`);

    res.json({
      success: true,
      action,
      results,
      summary: {
        total: emails.length,
        successful: results.successful.length,
        failed: results.failed.length
      }
    });

  } catch (error) {
    console.error('❌ Bulk action error:', error);
    res.status(500).json({ error: 'Failed to perform bulk action' });
  }
});

/**
 * GET /admin/accounts/advanced-search - Advanced search with filtering - Admin only
 * Query params: email, locked, expiry_soon, activity_high
 */
app.get('/admin/accounts/advanced-search', checkAdmin, async (req, res) => {
  try {
    const { email, locked, expiry_soon, activity_high, sort_by = 'created' } = req.query;

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database temporarily unavailable' });
    }

    let query = {};

    if (email) {
      query.email = { $regex: email, $options: 'i' };
    }

    if (locked === 'true') {
      query['lock.isLocked'] = true;
    }

    const accounts = await Account.find(query)
      .select({
        email: 1,
        isPremium: 1,
        lock: 1,
        createdAt: 1,
        lastAccessed: 1,
        sendingActivity: 1,
        adminAuditLog: 1
      })
      .sort({ createdAt: -1 });

    // Filter by expiry
    let filtered = accounts;
    if (expiry_soon === 'true') {
      const now = new Date();
      const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      filtered = filtered.filter(acc => {
        if (acc.lock?.isLocked && acc.lock?.expiry) {
          const expiry = new Date(acc.lock.expiry);
          return expiry > now && expiry <= in24h;
        }
        return false;
      });
    }

    // Filter by activity
    if (activity_high === 'true') {
      filtered = filtered.filter(acc => {
        const activityCount = (acc.sendingActivity || []).length;
        return activityCount >= 10;
      });
    }

    res.json({
      total: filtered.length,
      accounts: filtered
    });

  } catch (error) {
    console.error('❌ Advanced search error:', error);
    res.status(500).json({ error: 'Failed to perform advanced search' });
  }
});

/**
 * GET /admin/monitoring/summary - Get comprehensive monitoring summary - Admin only
 */
app.get('/admin/monitoring/summary', checkAdmin, async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database temporarily unavailable' });
    }

    const accounts = await Account.find({});

    // Calculate lock statistics
    const lockedAccounts = accounts.filter(a => a.lock?.isLocked);
    const now = new Date();
    const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const expiringAccounts = lockedAccounts.filter(a => {
      if (a.lock?.expiry) {
        const expiry = new Date(a.lock.expiry);
        return expiry > now && expiry <= in24h;
      }
      return false;
    });
    const expiredAccounts = lockedAccounts.filter(a => {
      if (a.lock?.expiry) {
        const expiry = new Date(a.lock.expiry);
        return expiry <= now;
      }
      return false;
    });

    // Calculate activity statistics
    const totalActivity = accounts.reduce((sum, a) =>
      sum + ((a.sendingActivity || []).length + (a.adminAuditLog || []).length), 0);

    const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const recentActivity = accounts.reduce((sum, a) => {
      const sends = (a.sendingActivity || []).filter(s => new Date(s.timestamp) > last24h).length;
      const audits = (a.adminAuditLog || []).filter(l => new Date(l.timestamp) > last24h).length;
      return sum + sends + audits;
    }, 0);

    // Most active accounts
    const accountActivity = accounts.map(a => ({
      email: a.email,
      sends: (a.sendingActivity || []).length,
      audits: (a.adminAuditLog || []).length,
      total: (a.sendingActivity || []).length + (a.adminAuditLog || []).length
    }))
      .filter(a => a.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 5);

    // Lock reasons breakdown
    const lockReasons = {};
    lockedAccounts.forEach(a => {
      const reason = a.lock?.reason || 'No reason provided';
      lockReasons[reason] = (lockReasons[reason] || 0) + 1;
    });

    res.json({
      timestamp: new Date(),
      summary: {
        totalAccounts: accounts.length,
        lockedAccounts: lockedAccounts.length,
        expiringAccounts: expiringAccounts.length,
        expiredAccounts: expiredAccounts.length,
        accountsNeedingAttention: expiringAccounts.length + expiredAccounts.length
      },
      activity: {
        totalEvents: totalActivity,
        last24hEvents: recentActivity,
        topAccounts: accountActivity
      },
      locks: {
        byReason: lockReasons,
        totalWithExpiry: lockedAccounts.filter(a => a.lock?.expiry).length
      }
    });

  } catch (error) {
    console.error('❌ Monitoring summary error:', error);
    res.status(500).json({ error: 'Failed to fetch monitoring summary' });
  }
});

/**
 * GET /admin/accounts/expiry-check - Check for expired locks - Admin only
 */
app.get('/admin/accounts/expiry-check', checkAdmin, async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database temporarily unavailable' });
    }

    const now = new Date();
    const accounts = await Account.find({
      'lock.isLocked': true,
      'lock.expiry': { $lte: now }
    });

    const results = {
      expiredCount: accounts.length,
      autoUnlockPerformed: 0,
      failedAutoUnlock: []
    };

    // Auto-unlock expired accounts
    for (const account of accounts) {
      try {
        account.lock.unlockHistory.push({
          unlockedAt: new Date(),
          unlockedBy: 'system',
          reason: 'Lock expired automatically'
        });
        account.isPremium = false;
        account.lock.isLocked = false;

        account.adminAuditLog.push({
          timestamp: new Date(),
          action: 'account_unlocked',
          admin: 'system',
          details: 'Automatic unlock due to lock expiry',
          status: 'success'
        });

        await account.save();
        results.autoUnlockPerformed++;
        console.log(`🔓 Auto-unlocked expired account: ${account.email}`);
      } catch (error) {
        results.failedAutoUnlock.push({
          email: account.email,
          error: error.message
        });
      }
    }

    res.json(results);

  } catch (error) {
    console.error('❌ Expiry check error:', error);
    res.status(500).json({ error: 'Failed to check lock expiry' });
  }
});

/**
 * GET /admin/activity-log - Get detailed activity log with filtering - Admin only
 * Query params: type (send|lock|unlock|quota), email, limit (default 50)
 */
app.get('/admin/activity-log', checkAdmin, async (req, res) => {
  try {
    const { type, email, limit = 50 } = req.query;

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database temporarily unavailable' });
    }

    let query = {};
    if (email) {
      query.email = new RegExp(email, 'i');
    }

    const accounts = await Account.find(query).select({
      email: 1,
      sendingActivity: 1,
      adminAuditLog: 1,
      lock: 1
    });

    const activities = [];

    accounts.forEach(account => {
      // Add sending activities
      if (!type || type === 'send') {
        (account.sendingActivity || []).forEach(activity => {
          activities.push({
            type: 'send',
            email: account.email,
            timestamp: activity.timestamp,
            recipient: activity.recipientEmail,
            subject: activity.subject,
            status: activity.status,
            error: activity.errorMessage,
            totalRecipients: activity.totalRecipients
          });
        });
      }

      // Add admin audit log
      if (!type || type === 'admin') {
        (account.adminAuditLog || []).forEach(audit => {
          activities.push({
            type: 'admin',
            email: account.email,
            timestamp: audit.timestamp,
            action: audit.action,
            admin: audit.admin,
            details: audit.details,
            status: audit.status
          });
        });
      }

      // Add lock history
      if (!type || type === 'lock') {
        if (account.lock?.isLocked) {
          activities.push({
            type: 'lock',
            email: account.email,
            timestamp: account.lock.timestamp,
            action: 'locked',
            reason: account.lock.reason,
            actor: account.lock.actor,
            expiry: account.lock.expiry
          });
        }

        (account.lock?.unlockHistory || []).forEach(unlock => {
          activities.push({
            type: 'unlock',
            email: account.email,
            timestamp: unlock.unlockedAt,
            action: 'unlocked',
            reason: unlock.reason,
            actor: unlock.unlockedBy
          });
        });
      }
    });

    // Sort by timestamp descending
    activities.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    // Apply limit
    const limitedActivities = activities.slice(0, parseInt(limit));

    res.json({
      total: activities.length,
      returned: limitedActivities.length,
      activities: limitedActivities
    });

  } catch (error) {
    console.error('❌ Activity log fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch activity log' });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('❌ Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Start server only if running directly (not as module for Vercel)
if (require.main === module) {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Mail Service running on 0.0.0.0:${PORT}`);
    console.log(`📧 Gmail OAuth2 callback: ${getOAuthCallbackUrl()}`);
    console.log(`👨‍💼 Admin mode enabled (password configured via environment)`);
  });

  // 60-second background queue sweep for scheduled sends & snoozed emails
  const queueInterval = setInterval(async () => {
    if (mongoose.connection.readyState !== 1) return;
    try {
      const now = new Date();
      const accounts = await Account.find({
        $or: [
          { snoozedEmails: { $elemMatch: { status: 'snoozed', wakeAt: { $lte: now } } } },
          { scheduledEmails: { $elemMatch: { status: 'pending', sendAt: { $lte: now } } } }
        ]
      });
      for (const acc of accounts) {
        await processAccountMailQueue(acc);
      }
    } catch (err) {
      logger.warn('Background mail queue sweep error', { error: err.message });
    }
  }, 60000);

  const shutdown = (signal) => {
    console.log(`🛑 ${signal} received — closing HTTP server and MongoDB...`);
    clearInterval(queueInterval);
    server.close(async () => {
      try {
        await mongoose.connection.close();
        console.log('✅ Graceful shutdown complete');
        process.exit(0);
      } catch (err) {
        console.error('❌ Error closing MongoDB during shutdown:', err);
        process.exit(1);
      }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
