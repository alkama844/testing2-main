const mongoose = require('mongoose');

/**
 * MongoDB Schema for storing Gmail account information
 * - email: Gmail address of the connected account
 * - refreshToken: OAuth2 refresh token for API access
 * - isPremium: Boolean flag for premium account status (locked to owner/admin only)
 * - sendingActivity: Array tracking email sends for admin observability
 * - lastSentEmail: Timestamp of last send for rate-limiting
 * - sentEmailsCount: Daily send count for rate-limiting
 * - quotaConfig: Per-account send quotas and limits
 * - adminAuditLog: Full action history for admin operations
 */
const accountSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  refreshToken: {
    type: String,
    required: true
  },
  isPremium: {
    type: Boolean,
    default: false
  },
  lock: {
    type: {
      isLocked: {
        type: Boolean,
        default: false
      },
      reason: {
        type: String,
        default: null
      },
      actor: {
        type: String,
        default: null
      },
      timestamp: {
        type: Date,
        default: null
      },
      expiry: {
        type: Date,
        default: null
      },
      unlockHistory: [{
        unlockedAt: {
          type: Date,
          default: Date.now
        },
        unlockedBy: {
          type: String,
          required: true
        },
        reason: {
          type: String,
          default: null
        }
      }]
    },
    default: () => ({})
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  lastAccessed: {
    type: Date,
    default: Date.now
  },
  lastSentEmail: {
    type: Date,
    default: null
  },
  sendingActivity: [
    {
      timestamp: {
        type: Date,
        default: Date.now
      },
      recipientEmail: String,
      ccEmail: {
        type: String,
        default: null
      },
      bccEmail: {
        type: String,
        default: null
      },
      recipientName: String,
      subject: String,
      totalRecipients: {
        type: Number,
        default: 1
      },
      isHtml: {
        type: Boolean,
        default: false
      },
      status: {
        type: String,
        enum: ['success', 'failed'],
        default: 'success'
      },
      errorMessage: String
    }
  ],
  note: {
    type: String,
    default: null
  },
  tags: [{
    type: String,
    trim: true
  }],
  quotaConfig: {
    type: {
      dailyLimit: {
        type: Number,
        default: null // null = unlimited
      },
      monthlyLimit: {
        type: Number,
        default: null // null = unlimited
      },
      currentDayCount: {
        type: Number,
        default: 0
      },
      currentMonthCount: {
        type: Number,
        default: 0
      },
      lastDayReset: {
        type: Date,
        default: Date.now
      },
      lastMonthReset: {
        type: Date,
        default: Date.now
      }
    },
    default: () => ({})
  },
  adminAuditLog: [
    {
      timestamp: {
        type: Date,
        default: Date.now
      },
      action: {
        type: String,
        enum: [
          'account_locked',
          'account_unlocked',
          'lock_expired',
          'quota_set',
          'quota_updated',
          'quota_reset',
          'password_changed',
          'premium_status_changed',
          'bulk_operation',
          'token_verified',
          'login_attempt',
          'email_sent',
          'settings_updated'
        ],
        required: true
      },
      admin: {
        type: String, // admin email
        required: true
      },
      details: {
        type: String, // JSON or text description of what changed
        default: null
      },
      previousValue: {
        type: mongoose.Schema.Types.Mixed,
        default: null
      },
      newValue: {
        type: mongoose.Schema.Types.Mixed,
        default: null
      },
      status: {
        type: String,
        enum: ['success', 'failed'],
        default: 'success'
      }
    }
  ],
  signature: {
    type: {
      enabled: {
        type: Boolean,
        default: false
      },
      html: {
        type: String,
        default: ''
      }
    },
    default: () => ({ enabled: false, html: '' })
  },
  preferences: {
    type: {
      undoSendSeconds: {
        type: Number,
        default: 5,
        min: 0,
        max: 30
      },
      splitPane: {
        type: Boolean,
        default: true
      }
    },
    default: () => ({ undoSendSeconds: 5, splitPane: true })
  },
  scheduledEmails: [
    {
      to: [String],
      cc: [String],
      bcc: [String],
      replyTo: { type: String, default: null },
      priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
      subject: { type: String, required: true },
      body: { type: String, required: true },
      textFallback: { type: String, default: null },
      isHtml: { type: Boolean, default: false },
      threadId: { type: String, default: null },
      inReplyTo: { type: String, default: null },
      references: { type: String, default: null },
      sendAt: { type: Date, required: true },
      createdAt: { type: Date, default: Date.now },
      status: {
        type: String,
        enum: ['pending', 'sent', 'cancelled', 'failed'],
        default: 'pending'
      },
      error: { type: String, default: null }
    }
  ],
  snoozedEmails: [
    {
      messageId: { type: String, required: true },
      threadId: { type: String, default: null },
      subject: { type: String, default: '' },
      from: { type: String, default: '' },
      snippet: { type: String, default: '' },
      wakeAt: { type: Date, required: true },
      createdAt: { type: Date, default: Date.now },
      status: {
        type: String,
        enum: ['snoozed', 'woken'],
        default: 'snoozed'
      }
    }
  ]
}, {
  timestamps: true
});

// Add indexes for better performance
accountSchema.index({ isPremium: 1 });
accountSchema.index({ 'lock.isLocked': 1 });
accountSchema.index({ 'lock.timestamp': -1 });
accountSchema.index({ createdAt: -1 });
accountSchema.index({ 'sendingActivity.timestamp': -1 });
accountSchema.index({ 'adminAuditLog.timestamp': -1 });
accountSchema.index({ 'adminAuditLog.action': 1 });
accountSchema.index({ 'adminAuditLog.admin': 1 });
accountSchema.index({ 'quotaConfig.dailyLimit': 1 });
accountSchema.index({ 'scheduledEmails.status': 1, 'scheduledEmails.sendAt': 1 });
accountSchema.index({ 'snoozedEmails.status': 1, 'snoozedEmails.wakeAt': 1 });
module.exports = mongoose.model('Account', accountSchema);

