import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import {
  hashPassword,
  verifyPassword,
  isLegacyPlaintextPassword,
  createSessionToken,
  verifySessionToken,
} from './auth.js';
import { getDb, queryAll, queryOne, execute, saveDb, createDefaultAisles, generateSecureVoucherCode, healHouseholdSubscriptions } from './db.js';
import { getGeminiModel } from './gemini.js';
import { parseRecipeFromUrl, parseRecipeFromHtml, parseRecipeFromImages, getCuratedFoodImage, findAccurateRecipePhoto, generateRecipeImageWithImagen } from './recipe-parser.js';
import {
  sendPushNotificationToHousehold,
  sendPushNotificationToUser,
  vapidPublicKey,
  getNotificationPreferences,
  saveNotificationPreferences,
} from './push.js';
import {
  getHomeAssistantConfig,
  saveHomeAssistantConfig,
  deleteHomeAssistantConfig,
  testHomeAssistantConnection,
  fetchHomeAssistantStates,
  callHomeAssistantService,
  subscribeToHomeAssistantEvents,
  saveHomeAssistantVisibleEntities,
  saveHomeAssistantEntityCustomization,
  proxyHomeAssistantImage,
  disconnectHouseholdWebSocket,
  initBackgroundHomeAssistantNotifications,
} from './home-assistant.js';
import { attachSondeAgent } from './sonde-agent.mjs';
import { buildSelectiveAssistantContext } from './assistant-context.js';
import {
  getGoogleAuthUrl,
  handleGoogleAuthCallback,
  getHouseholdGoogleSyncStatus,
  getUserGoogleCalendars,
  updateUserSelectedCalendars,
  disconnectUserGoogleCalendar,
  syncAllConnectedHouseholdCalendars,
  initBackgroundGoogleSync,
  getGoogleCredentials,
  pushEventToGoogleCalendar,
  updateEventInGoogleCalendar,
  deleteEventFromGoogleCalendar,
  pushUnsyncedLocalEventsToGoogle,
} from './google-calendar.js';
import { isBasicPantryStaple } from './groceryStaples.js';
import { scaleAmountString, formatRecipeBatchNote, detectBatchMultiplierFromNote } from './recipeScaling.js';
import { scanCalendarVision } from './calendar-vision.js';
import { generateRecipeFromPrompt } from './recipe-prompt.js';
import {
  lookupBarcode,
  scanInventoryVision,
  matchRecipeIngredientsAgainstInventory,
  initBackgroundInventoryAlerts,
  InventoryItemRow,
} from './inventory.js';
import {
  calculateExpiryDate,
  getDaysUntilExpiry,
  getFreshnessStatus,
  addQuantities,
  formatPantryQuantity,
  parsePantryInput,
  PantryLocation,
} from './shelfLife.js';
import {
  saveCategoryPreference,
  saveStorePreference,
  deleteCategoryPreference,
  resolveAisleForGroceryItem,
  getHouseholdGrocerySuggestions,
  recordGroceryHistoryItem,
} from './groceryPreferences.js';
import { getMergedSubstitutions, getServerCuratedSubstitutions } from './substitutions.js';

dotenv.config();
dotenv.config({ path: '.env.local' });

import Stripe from 'stripe';

function getStripe(): Stripe | null {
  const rawKey = process.env.STRIPE_SECRET_KEY;
  if (!rawKey || !rawKey.trim()) return null;
  const secretKey = rawKey.trim().replace(/^["']|["']$/g, '');
  if (!secretKey) return null;
  return new Stripe(secretKey, {
    apiVersion: '2025-02-24.acacia' as any,
  });
}

function getCleanOrigin(req: express.Request): string {
  const forwardedHost = req.headers['x-forwarded-host'] as string;
  const forwardedProto = (req.headers['x-forwarded-proto'] as string) || 'https';
  if (forwardedHost) {
    return `${forwardedProto}://${forwardedHost.split(',')[0].trim()}`.replace(/\/$/, '');
  }

  const raw = req.headers.origin || req.headers.referer;
  if (raw) {
    try {
      return new URL(String(raw)).origin;
    } catch {}
  }

  const host = req.headers.host;
  if (host) {
    const proto = req.secure ? 'https' : 'http';
    return `${proto}://${host}`.replace(/\/$/, '');
  }

  return 'http://localhost:3001';
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();
const PORT = process.env.PORT || 3001;

export const APP_BUILD_ID =
  process.env.RENDER_GIT_COMMIT ||
  process.env.COMMIT_REF ||
  process.env.SOURCE_VERSION ||
  process.env.RENDER_INSTANCE_ID ||
  `build_${Date.now()}`;

app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  })
);

const ALLOWED_CORS_ORIGINS = new Set<string>([
  'https://homebase.skyy.studio',
  'https://www.homebase.skyy.studio',
  'https://homebase-atgh.onrender.com',
  'capacitor://localhost',
  'ionic://localhost',
  'https://localhost',
  'http://localhost',
]);

for (const rawOrigin of [
  process.env.APP_URL,
  ...(process.env.CORS_ALLOWED_ORIGINS ? process.env.CORS_ALLOWED_ORIGINS.split(',') : []),
]) {
  const trimmed = (rawOrigin || '').trim();
  if (!trimmed) continue;
  try {
    ALLOWED_CORS_ORIGINS.add(new URL(trimmed).origin);
  } catch {
    ALLOWED_CORS_ORIGINS.add(trimmed.replace(/\/+$/, ''));
  }
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (ALLOWED_CORS_ORIGINS.has(origin)) return callback(null, true);
      if (
        process.env.NODE_ENV !== 'production' &&
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
      ) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  })
);

// Stripe Webhook MUST be registered before express.json() so req.body remains a raw Buffer for signature verification
app.post('/api/subscription/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const stripe = getStripe();
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripe || !webhookSecret) {
    console.error('Stripe webhook rejected: STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET is not configured.');
    return res.status(503).json({ error: 'Stripe webhook is not configured' });
  }

  if (!sig) {
    return res.status(400).send('Webhook Error: Missing stripe-signature header');
  }

  let event: any;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err: any) {
    console.error('Stripe webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as any;
        const householdId = session.client_reference_id || session.metadata?.householdId;
        const plan = session.metadata?.plan || 'annual';
        if (householdId) {
          const isAnnual = plan === 'annual';
          const durationDays = isAnnual ? 365 : 30;
          const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
          execute(
            'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ?, stripeCustomerId = ?, stripeSubscriptionId = ? WHERE id = ?',
            ['active', plan, expiresAt, session.customer, session.subscription, householdId]
          );
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object as any;
        const householdId = sub.metadata?.householdId;
        if (householdId) {
          execute("UPDATE households SET subscriptionStatus = 'expired' WHERE id = ?", [householdId]);
        } else if (sub.id) {
          execute("UPDATE households SET subscriptionStatus = 'expired' WHERE stripeSubscriptionId = ?", [sub.id]);
        }
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object as any;
        const householdId = sub.metadata?.householdId;
        const status = sub.status === 'active' || sub.status === 'trialing' ? 'active' : 'expired';
        if (householdId) {
          execute('UPDATE households SET subscriptionStatus = ? WHERE id = ?', [status, householdId]);
        }
        break;
      }
    }
    res.json({ received: true });
  } catch (err: any) {
    console.error('Error handling webhook event:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

app.use(express.json({ limit: '15mb' }));

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
});

const aiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many AI requests. Please wait a few minutes and try again.' },
});

app.use('/api/auth/login', authRateLimiter);
app.use('/api/auth/register', authRateLimiter);
app.use('/api/assistant', aiRateLimiter);
app.use('/api/recipes/generate-from-prompt', aiRateLimiter);
app.use('/api/recipes/import-images', aiRateLimiter);
app.use('/api/calendar/scan-vision', aiRateLimiter);
app.use('/api/inventory/scan-vision', aiRateLimiter);

app.use((_req, res, next) => {
  res.setHeader('X-App-Build', APP_BUILD_ID);
  next();
});

// Enforce authentication on all /api routes except explicit public endpoints
app.use('/api', (req, res, next) => {
  const isPublicGet =
    req.method === 'GET' &&
    (req.path === '/health' ||
      req.path === '/version' ||
      req.path === '/subscription/stripe-status' ||
      req.path === '/push' ||
      req.path === '/auth/google/callback' ||
      req.path === '/google/callback' ||
      (req.path === '/auth/demo-users' && process.env.NODE_ENV !== 'production'));

  const isPublicPost =
    req.method === 'POST' &&
    (req.path === '/auth/login' || req.path === '/auth/register' || req.path === '/subscription/stripe-webhook');

  if (isPublicGet || isPublicPost) {
    return next();
  }

  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  (req as any).authUser = user;

  // Enforce closed-beta invite activation server-side unless user is Admin or hitting pre-activation routes
  if (!isServerAdmin(user)) {
    const isPreActivationAllowed =
      req.path === '/auth/me' ||
      req.path === '/auth/switch-user' ||
      req.path.startsWith('/subscription/') ||
      (req.method === 'POST' && req.path === '/family' && req.body?.action === 'join_with_code');

    if (!isPreActivationAllowed) {
      const hRow = user.householdId
        ? queryOne('SELECT * FROM households WHERE id = ?', [user.householdId])
        : null;
      const formattedH = formatHousehold(hRow);
      if (!formattedH?.hasActiveAccess) {
        return res.status(403).json({
          error: 'Closed beta invite code required to access Homebase.',
          code: 'BETA_ACCESS_REQUIRED',
        });
      }
    }
  }

  next();
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json({ status: 'ok', buildId: APP_BUILD_ID, timestamp: new Date().toISOString() });
});

app.get('/api/version', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json({ buildId: APP_BUILD_ID, timestamp: new Date().toISOString() });
});

// Convert and optimize images (handles HEIC/HEIF transcoding via Node and sharp)
app.post('/api/convert-image', async (req, res) => {
  try {
    const { imageBase64, maxWidth = 1280, maxHeight = 1280, quality = 85 } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ error: 'Missing imageBase64' });
    }

    const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    let processedBuffer: Buffer = buffer;

    // Check if HEIC/HEIF and transcode using heic-convert
    try {
      const heicConvert = (await import('heic-convert')).default;
      const converted = await heicConvert({
        buffer,
        format: 'JPEG',
        quality: 0.9,
      });
      processedBuffer = Buffer.from(converted);
    } catch {
      // If heic-convert fails, it might be standard JPEG/PNG/WebP, proceed to sharp
    }

    const sharpModule = (await import('sharp')).default;
    const finalBuffer = await sharpModule(processedBuffer)
      .rotate()
      .resize({
        width: Math.min(Number(maxWidth) || 1280, 2048),
        height: Math.min(Number(maxHeight) || 1280, 2048),
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: Math.min(Math.max(Math.round(Number(quality) <= 1 ? Number(quality) * 100 : Number(quality)) || 85, 50), 95) })
      .toBuffer();

    const outputBase64 = finalBuffer.toString('base64');
    const dataUrl = `data:image/jpeg;base64,${outputBase64}`;

    res.json({
      success: true,
      dataUrl,
      base64: outputBase64,
      mimeType: 'image/jpeg',
    });
  } catch (err: any) {
    console.error('Server image conversion error:', err);
    res.status(500).json({ error: err.message || 'Failed to convert image' });
  }
});

// Helper: Get active user from verified Bearer session token
function getAuthUser(req: express.Request) {
  if ((req as any).authUser) {
    return (req as any).authUser as {
      id: string;
      name: string;
      username: string;
      email: string;
      avatar: string;
      color: string;
      role: string;
      householdId: string;
    };
  }

  const authHeader = req.headers['authorization'];
  let token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';

  // Allow query token for EventSource / <img> endpoints that cannot send Authorization headers
  const isStreamingOrMediaEndpoint =
    req.path.includes('home-assistant/events') ||
    req.path.includes('home-assistant/image-proxy') ||
    req.path.includes('grocery/events') ||
    (typeof req.baseUrl === 'string' && (req.baseUrl.includes('home-assistant') || req.baseUrl.includes('grocery')));
  if (!token && isStreamingOrMediaEndpoint) {
    token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  }

  if (token) {
    const verified = verifySessionToken(token);
    if (verified?.uid) {
      const user = queryOne<{ id: string; name: string; username: string; email: string; avatar: string; color: string; role: string; householdId: string }>(
        'SELECT id, name, username, email, avatar, color, role, householdId FROM users WHERE id = ?',
        [verified.uid]
      );
      if (user) return user;
    }
  }

  return null;
}

// Helper: Get active household ID strictly from verified session user
function getHouseholdId(req: express.Request): string {
  const user = getAuthUser(req);
  return user?.householdId || '';
}

// Helper: Check if user is a household Parent or global Admin
function isParentOrAdmin(user: any): boolean {
  if (!user) return false;
  const role = (user.role || '').toLowerCase();
  return role === 'parent' || role === 'admin';
}

// Helper: Verify a member ID belongs to the caller's household before attributing actions
function sanitizeHouseholdMemberId(householdId: string, candidateId: unknown): string | null {
  if (!householdId || typeof candidateId !== 'string') return null;
  const trimmed = candidateId.trim();
  if (!trimmed) return null;
  const row = queryOne<{ id: string }>('SELECT id FROM users WHERE id = ? AND householdId = ?', [
    trimmed,
    householdId,
  ]);
  return row ? row.id : null;
}

// Helper: Ensure a user always has their own dedicated household (never attach orphans to another household)
function ensureUserHousehold(user: { id: string; name?: string | null; householdId?: string | null }) {
  let household = user.householdId
    ? queryOne<any>('SELECT * FROM households WHERE id = ?', [user.householdId])
    : null;
  if (!household) {
    const newHouseholdId = `fam_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const code = getUniqueInviteCode();
    const now = new Date().toISOString();
    execute(
      'INSERT INTO households (id, name, inviteCode, createdAt, subscriptionStatus, subscriptionPlan) VALUES (?, ?, ?, ?, ?, ?)',
      [newHouseholdId, `${user.name || 'My'}'s Family`, code, now, 'unpaid', null]
    );
    createDefaultAisles(newHouseholdId);
    execute('UPDATE users SET householdId = ? WHERE id = ?', [newHouseholdId, user.id]);
    saveDb();
    household = queryOne<any>('SELECT * FROM households WHERE id = ?', [newHouseholdId]);
  }
  return household;
}

// Rate limiting failed household invite code attempts: max 8 attempts per 15 minutes
const failedInviteAttempts = new Map<string, { count: number; lastAttempt: number }>();

function checkInviteRateLimit(key: string): boolean {
  const now = Date.now();
  const entry = failedInviteAttempts.get(key);
  if (!entry) return true;
  if (now - entry.lastAttempt > 15 * 60 * 1000) {
    failedInviteAttempts.delete(key);
    return true;
  }
  return entry.count < 8;
}

function recordFailedInviteAttempt(key: string) {
  const now = Date.now();
  const entry = failedInviteAttempts.get(key);
  if (!entry || now - entry.lastAttempt > 15 * 60 * 1000) {
    failedInviteAttempts.set(key, { count: 1, lastAttempt: now });
  } else {
    entry.count += 1;
    entry.lastAttempt = now;
  }
}

function clearFailedInviteAttempts(key: string) {
  failedInviteAttempts.delete(key);
}

export function generateRandomInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(crypto.randomInt(chars.length));
  }
  return code;
}

function getUniqueInviteCode(): string {
  while (true) {
    const code = generateRandomInviteCode();
    const existing = queryOne('SELECT id FROM households WHERE inviteCode = ?', [code]);
    if (!existing) return code;
  }
}

function formatHousehold(h: any) {
  if (!h) return null;
  const code = h.inviteCode || h.invite_code || '';
  let status = h.subscriptionStatus || 'unpaid';
  const expiresAt = h.subscriptionExpiresAt || null;

  // Auto-expire if past the expiration timestamp
  if (status === 'active' && expiresAt) {
    const expTime = new Date(expiresAt).getTime();
    if (!isNaN(expTime) && expTime < Date.now()) {
      status = 'expired';
      try {
        execute('UPDATE households SET subscriptionStatus = ? WHERE id = ?', ['expired', h.id]);
      } catch {}
    }
  }

  const hasActiveAccess = status === 'active' || status === 'lifetime_founder';

  return {
    ...h,
    id: h.id,
    name: h.name,
    inviteCode: code,
    invite_code: code,
    subscriptionStatus: status,
    subscriptionPlan: h.subscriptionPlan || null,
    subscriptionExpiresAt: expiresAt,
    promoCodeUsed: h.promoCodeUsed || null,
    hasActiveAccess,
    createdAt: h.createdAt || h.created_at || '',
    created_at: h.createdAt || h.created_at || '',
  };
}

function formatUser(u: any) {
  if (!u) return null;
  const isPhoto = u.avatar && typeof u.avatar === 'string' && (u.avatar.startsWith('data:image') || u.avatar.startsWith('http://') || u.avatar.startsWith('https://'));
  const userColor = u.avatar_color || u.color || u.avatarColor || '#10b981';
  const role = (u.role && typeof u.role === 'string') ? u.role.toLowerCase() : 'member';
  const hid = u.household_id || u.householdId || '';
  return {
    id: u.id,
    household_id: hid,
    householdId: hid,
    name: u.name,
    username: u.username || undefined,
    email: u.email || undefined,
    avatar: isPhoto ? u.avatar : null,
    color: userColor,
    avatar_color: userColor,
    avatarColor: userColor,
    role,
    createdAt: u.createdAt || u.created_at || '',
    created_at: u.createdAt || u.created_at || '',
  };
}

// ---------------- AUTH ROUTES ----------------

// 0. Auth: Login
app.post('/api/auth/login', (req, res) => {
  try {
    const { identifier, username, email, password } = req.body || {};
    const rawInput = identifier || username || email || '';
    const loginInput = typeof rawInput === 'string' ? rawInput.trim() : String(rawInput || '').trim();
    const rawPassword = password !== undefined && password !== null ? String(password).trim() : '';

    if (!loginInput || !rawPassword) {
      return res.status(400).json({ error: 'Username or email and password are required.' });
    }

    const cleanLogin = loginInput.toLowerCase();
    const strippedLogin = cleanLogin.replace(/^@+/, '');

    // Match strictly by username or email (no name-based collision or hardcoded bypasses)
    const user = queryOne<{ id: string; name: string; username: string; email: string; password: string; avatar: string; color: string; role: string; householdId: string }>(
      `SELECT * FROM users 
       WHERE LOWER(username) = ? 
          OR LOWER(username) = ?
          OR LOWER(email) = ?
          OR LOWER(email) = ?
       ORDER BY CASE WHEN id LIKE 'u_%' OR id = 'u1' THEN 1 ELSE 2 END, id DESC`,
      [cleanLogin, strippedLogin, cleanLogin, strippedLogin]
    );

    if (!user || !verifyPassword(rawPassword, user.password)) {
      return res.status(401).json({ error: 'Invalid username/email or password.' });
    }

    // Automatically upgrade legacy plaintext passwords to salted scrypt hashes on successful login
    if (isLegacyPlaintextPassword(user.password)) {
      try {
        const hashed = hashPassword(rawPassword);
        execute('UPDATE users SET password = ? WHERE id = ?', [hashed, user.id]);
        saveDb();
      } catch {}
    }

    const household = ensureUserHousehold(user);
    const token = createSessionToken(user.id, household.id);

    res.json({
      token,
      user: formatUser(user),
      household: formatHousehold(household),
    });
  } catch (err: any) {
    console.error('Error in /api/auth/login:', err);
    res.status(500).json({ error: err.message || 'Login failed. Please try again.' });
  }
});

// 0. Auth: Register (New family or join family)
app.post('/api/auth/register', (req, res) => {
  try {
    const { username, name, email, password, avatarColor, role, action, householdName, inviteCode } = req.body || {};

    const rawUsername = typeof username === 'string' ? username.trim().toLowerCase() : String(username || '').trim().toLowerCase();
    if (!rawUsername) {
      return res.status(400).json({ error: 'Username is required.' });
    }

    const cleanUsername = rawUsername.replace(/\s+/g, '').replace(/^@+/, '');
    if (cleanUsername.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters long.' });
    }

    if (!/^[a-z0-9_-]+$/.test(cleanUsername)) {
      return res.status(400).json({ error: 'Username can only contain letters, numbers, underscores, and hyphens.' });
    }

    // Check if username already exists
    const existingUsername = queryOne<{ id: string }>('SELECT id FROM users WHERE LOWER(username) = ?', [cleanUsername]);
    if (existingUsername) {
      return res.status(400).json({ error: 'Username is already taken. Please choose another.' });
    }

    // Check email uniqueness if email provided
    const cleanEmail = email && typeof email === 'string' ? email.trim().toLowerCase() : null;
    if (cleanEmail) {
      const existingEmail = queryOne<{ id: string }>('SELECT id FROM users WHERE LOWER(email) = ?', [cleanEmail]);
      if (existingEmail) {
        return res.status(400).json({ error: 'An account with that email already exists.' });
      }
    }

    const displayName = (name && typeof name === 'string' && name.trim()) || cleanUsername;
    const rawUserPassword = password !== undefined && password !== null ? String(password).trim() : '';
    if (rawUserPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }
    const hashedUserPassword = hashPassword(rawUserPassword);
    const normalizedRoleInput = typeof role === 'string' ? role.trim().toLowerCase() : '';
    const safeRole =
      action === 'create_household'
        ? 'Parent'
        : normalizedRoleInput === 'parent'
        ? 'Parent'
        : normalizedRoleInput === 'child'
        ? 'Child'
        : 'Member';
    let targetHouseholdId: string;
    let initialPromoUsed: string | null = null;
    const now = new Date().toISOString();

    if (action === 'create_household') {
      const cleanHouseName = (householdName && typeof householdName === 'string' ? householdName.trim() : '') || `${displayName}'s Family`;

      targetHouseholdId = `fam_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const code = getUniqueInviteCode();

      let initialStatus = 'unpaid';
      let initialPlan: string | null = null;
      let initialExpiresAt: string | null = null;

      const promoInput = (req.body?.promoCode || '').trim().toUpperCase();
      if (promoInput) {
        const promoRateKey = req.ip || 'ip';
        if (!checkPromoRateLimit(promoRateKey)) {
          return res.status(429).json({
            error: 'Too many invalid code attempts. Please try again in 15 minutes.',
          });
        }

        const cleanPromo = promoInput.replace(/[\s\-_]/g, '');
        let promoRow = queryOne<any>(
          'SELECT * FROM promo_codes WHERE UPPER(code) = ? AND (isActive = 1 OR isActive = true)',
          [promoInput]
        );
        if (!promoRow) {
          promoRow = queryOne<any>(
            "SELECT * FROM promo_codes WHERE REPLACE(REPLACE(REPLACE(UPPER(code), '-', ''), ' ', ''), '_', '') = ? AND (isActive = 1 OR isActive = true)",
            [cleanPromo]
          );
        }

        if (promoRow) {
          const hasAvailableUses = !promoRow.maxUses || promoRow.timesUsed < promoRow.maxUses;

          if (hasAvailableUses) {
            clearFailedPromoAttempts(promoRateKey);
            initialStatus = 'active';
            initialPlan = promoRow.durationMonths ? `promo_${promoRow.durationMonths}mo` : 'promo_lifetime';
            initialExpiresAt = promoRow.durationMonths
              ? new Date(Date.now() + promoRow.durationMonths * 30 * 24 * 60 * 60 * 1000).toISOString()
              : null;
            initialPromoUsed = promoRow.code;
            try {
              execute('UPDATE promo_codes SET timesUsed = timesUsed + 1 WHERE code = ?', [promoRow.code]);
            } catch {}
          } else {
            recordFailedPromoAttempt(promoRateKey);
            return res.status(400).json({
              error: 'This beta invite code has already reached its maximum redemptions.',
            });
          }
        } else {
          recordFailedPromoAttempt(promoRateKey);
          return res.status(400).json({
            error: `Beta invite code "${promoInput}" is invalid or expired. Please check the code and try again.`,
          });
        }
      }

      execute(
        'INSERT INTO households (id, name, inviteCode, createdAt, subscriptionStatus, subscriptionPlan, subscriptionExpiresAt, promoCodeUsed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [targetHouseholdId, cleanHouseName, code, now, initialStatus, initialPlan, initialExpiresAt, initialPromoUsed]
      );
      createDefaultAisles(targetHouseholdId);
    } else if (action === 'join_household') {
      if (!inviteCode || !String(inviteCode).trim()) {
        return res.status(400).json({ error: 'Invite code is required to join a family.' });
      }

      const inviteKey = req.ip || 'ip';
      if (!checkInviteRateLimit(inviteKey)) {
        return res.status(429).json({
          error: 'Too many invalid invite code attempts. Please try again in 15 minutes.',
        });
      }

      const cleanCode = String(inviteCode).trim().toUpperCase();
      const foundHousehold = queryOne<{ id: string }>('SELECT id FROM households WHERE UPPER(inviteCode) = ?', [cleanCode]);
      if (!foundHousehold) {
        recordFailedInviteAttempt(inviteKey);
        return res.status(404).json({ error: `No household found with invite code "${cleanCode}".` });
      }
      clearFailedInviteAttempts(inviteKey);
      targetHouseholdId = foundHousehold.id;

      const promoInput = (req.body?.promoCode || '').trim().toUpperCase();
      if (promoInput) {
        const cleanPromo = promoInput.replace(/[\s\-_]/g, '');
        let promoRow = queryOne<any>(
          'SELECT * FROM promo_codes WHERE UPPER(code) = ? AND (isActive = 1 OR isActive = true)',
          [promoInput]
        );
        if (!promoRow) {
          promoRow = queryOne<any>(
            "SELECT * FROM promo_codes WHERE REPLACE(REPLACE(REPLACE(UPPER(code), '-', ''), ' ', ''), '_', '') = ? AND (isActive = 1 OR isActive = true)",
            [cleanPromo]
          );
        }
        if (!promoRow) {
          return res.status(400).json({
            error: `Beta invite code "${promoInput}" is invalid or expired. Please check the code and try again.`,
          });
        }

        const alreadyRedeemed = Boolean(
          queryOne('SELECT id FROM promo_redemptions WHERE UPPER(promoCode) = ? AND householdId = ?', [
            promoRow.code.toUpperCase(),
            targetHouseholdId,
          ])
        );
        const hasAvailableUses = !promoRow.maxUses || promoRow.timesUsed < promoRow.maxUses;
        if (hasAvailableUses || alreadyRedeemed) {
          const plan = promoRow.durationMonths ? `promo_${promoRow.durationMonths}mo` : 'promo_lifetime';
          const expires = promoRow.durationMonths
            ? new Date(Date.now() + promoRow.durationMonths * 30 * 24 * 60 * 60 * 1000).toISOString()
            : null;
          execute(
            'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ?, promoCodeUsed = ? WHERE id = ?',
            ['active', plan, expires, promoRow.code, targetHouseholdId]
          );
          initialPromoUsed = promoRow.code;
          if (!alreadyRedeemed) {
            try {
              execute('UPDATE promo_codes SET timesUsed = timesUsed + 1 WHERE code = ?', [promoRow.code]);
            } catch {}
          }
        } else {
          return res.status(400).json({
            error: 'This beta invite code has already reached its maximum redemptions.',
          });
        }
      }
    } else {
      return res.status(400).json({ error: 'Invalid registration action. Specify create_household or join_household.' });
    }

    const userId = `u_${Date.now()}`;
    execute(
      'INSERT INTO users (id, name, username, email, avatar, color, role, householdId, password, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [userId, displayName, cleanUsername, cleanEmail, '👤', avatarColor || '#10b981', safeRole, targetHouseholdId, hashedUserPassword, now]
    );

    if (initialPromoUsed) {
      try {
        const cleanHouseName = (householdName && typeof householdName === 'string' ? householdName.trim() : '') || `${displayName}'s Family`;
        execute(
          `UPDATE promo_codes 
           SET claimedByUserName = COALESCE(claimedByUserName, ?),
               claimedByUserEmail = COALESCE(claimedByUserEmail, ?),
               claimedByHouseholdName = COALESCE(claimedByHouseholdName, ?),
               claimedAt = COALESCE(claimedAt, ?)
           WHERE code = ?`,
          [displayName, cleanEmail, cleanHouseName, now, initialPromoUsed]
        );
        execute(
          `INSERT OR IGNORE INTO promo_redemptions (id, promoCode, householdId, householdName, userId, userName, userEmail, redeemedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [`red_${initialPromoUsed}_${targetHouseholdId}`, initialPromoUsed, targetHouseholdId, cleanHouseName, userId, displayName, cleanEmail, now]
        );
      } catch (promoErr) {
        console.warn('Error recording promo redemption:', promoErr);
      }
    }

    const user = {
      id: userId,
      name: displayName,
      username: cleanUsername,
      email: cleanEmail,
      avatar: '👤',
      color: avatarColor || '#10b981',
      role: safeRole,
      householdId: targetHouseholdId,
    };
    const household = ensureUserHousehold(user);

    const token = createSessionToken(userId, targetHouseholdId);

    res.json({
      token,
      user: formatUser(user),
      household: formatHousehold(household),
    });
  } catch (err: any) {
    console.error('Error in /api/auth/register:', err);
    res.status(500).json({ error: err.message || 'Registration failed. Please try again.' });
  }
});

// 0. Auth: Current User / Me
app.get('/api/auth/me', (req, res) => {
  try {
    healHouseholdSubscriptions();
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const household = ensureUserHousehold(user);
    res.json({ user: formatUser({ ...user, householdId: household.id }), household: formatHousehold(household) });
  } catch (err: any) {
    console.error('Error in /api/auth/me:', err);
    res.status(500).json({ error: err.message || 'Authentication check failed.' });
  }
});

// 0. Auth: Switch active profile within the same household
app.post('/api/auth/switch-user', (req, res) => {
  const authUser = getAuthUser(req);
  if (!authUser) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  if (!targetUserId) {
    return res.status(400).json({ error: 'userId is required' });
  }

  const targetUser = queryOne<any>('SELECT * FROM users WHERE id = ?', [targetUserId]);
  if (!targetUser || targetUser.householdId !== authUser.householdId) {
    return res.status(403).json({ error: 'Forbidden: user does not belong to your household' });
  }

  if ((targetUser.role || '').toLowerCase() === 'admin' && !isServerAdmin(authUser)) {
    return res.status(403).json({ error: 'Forbidden: cannot switch into an administrator account' });
  }

  const token = createSessionToken(targetUser.id, targetUser.householdId);
  res.json({ token, user: formatUser(targetUser) });
});

// 0. Auth: Demo Users across Households (Development only)
app.get('/api/auth/demo-users', (_req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ error: 'Not found' });
  }
  const demoUsers = queryAll<{ id: string; name: string; username: string; email: string; avatar: string; color: string; role: string; householdId: string }>(
    'SELECT id, name, username, email, avatar, color, role, householdId FROM users WHERE email IS NOT NULL'
  );
  const households = queryAll<{ id: string; name: string; inviteCode: string }>('SELECT * FROM households');

  const formatted = demoUsers.map((u) => {
    const h = households.find((h) => h.id === u.householdId);
    return {
      ...u,
      householdName: h?.name || 'Household',
      inviteCode: h?.inviteCode || '',
    };
  });

  res.json(formatted);
});

// ---------------- SUBSCRIPTION & PROMO CODE ROUTES ----------------

// Rate limiting failed promo code attempts: max 5 failed attempts per 15 minutes
const failedPromoAttempts = new Map<string, { count: number; lastAttempt: number }>();

function checkPromoRateLimit(key: string): boolean {
  const now = Date.now();
  const entry = failedPromoAttempts.get(key);
  if (!entry) return true;
  if (now - entry.lastAttempt > 15 * 60 * 1000) {
    failedPromoAttempts.delete(key);
    return true;
  }
  return entry.count < 5;
}

function recordFailedPromoAttempt(key: string) {
  const now = Date.now();
  const entry = failedPromoAttempts.get(key);
  if (!entry || now - entry.lastAttempt > 15 * 60 * 1000) {
    failedPromoAttempts.set(key, { count: 1, lastAttempt: now });
  } else {
    entry.count += 1;
    entry.lastAttempt = now;
  }
}

function clearFailedPromoAttempts(key: string) {
  failedPromoAttempts.delete(key);
}

// 1. Subscription status for active household
app.get('/api/subscription/status', (req, res) => {
  healHouseholdSubscriptions();
  const householdId = getHouseholdId(req);
  const rawH = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
  if (!rawH) {
    return res.status(404).json({ error: 'Household not found' });
  }
  const h = formatHousehold(rawH);
  res.json({
    householdId: h.id,
    householdName: h.name,
    subscriptionStatus: h.subscriptionStatus,
    subscriptionPlan: h.subscriptionPlan,
    subscriptionExpiresAt: h.subscriptionExpiresAt,
    promoCodeUsed: h.promoCodeUsed,
    hasActiveAccess: h.hasActiveAccess,
  });
});

// 2. Redeem a free access promo code
app.post('/api/subscription/redeem', (req, res) => {
  const householdId = getHouseholdId(req);
  const { code } = req.body;
  const rawCode = (code || '').trim().toUpperCase();

  if (!rawCode) {
    return res.status(400).json({ error: 'Please enter a beta invite code.' });
  }

  const clientKey = `${req.ip || 'ip'}_${householdId}`;
  if (!checkPromoRateLimit(clientKey)) {
    return res.status(429).json({
      error: 'Too many unsuccessful attempts. Please wait 15 minutes before trying again.',
    });
  }

  const cleanCode = rawCode.replace(/[\s\-_]/g, '');

  try {
    const isDeleted = queryOne<any>(
      'SELECT code FROM deleted_promo_codes WHERE UPPER(code) = ? OR REPLACE(REPLACE(REPLACE(UPPER(code), "-", ""), " ", ""), "_", "") = ?',
      [rawCode, cleanCode]
    );
    if (isDeleted) {
      recordFailedPromoAttempt(clientKey);
      return res.status(400).json({ error: 'This invite code is no longer valid or has been deleted.' });
    }
  } catch {}

  let promo = queryOne<any>(
    'SELECT * FROM promo_codes WHERE UPPER(code) = ?',
    [rawCode]
  );
  if (!promo) {
    promo = queryOne<any>(
      "SELECT * FROM promo_codes WHERE REPLACE(REPLACE(REPLACE(UPPER(code), '-', ''), ' ', ''), '_', '') = ?",
      [cleanCode]
    );
  }

  if (!promo) {
    // Check if the user mistakenly typed their family invite code
    const isInviteCode = queryOne<any>(
      'SELECT id FROM households WHERE UPPER(inviteCode) = ?',
      [rawCode]
    );
    if (isInviteCode) {
      recordFailedPromoAttempt(clientKey);
      return res.status(400).json({
        error: 'That code is a family invite code rather than a beta access pass. To join an existing household, sign out and choose "Join Family".',
      });
    }

    recordFailedPromoAttempt(clientKey);
    return res.status(400).json({ error: 'Invalid or expired beta invite code.' });
  }

  if (promo.isActive !== 1 && promo.isActive !== true && promo.isActive !== '1') {
    recordFailedPromoAttempt(clientKey);
    return res.status(400).json({ error: 'This invite code is currently disabled.' });
  }

  const authUser = getAuthUser(req);
  const targetHousehold = queryOne<any>('SELECT * FROM households WHERE id = ?', [householdId]);
  const primaryUser = authUser || queryOne<any>('SELECT * FROM users WHERE householdId = ? ORDER BY id ASC LIMIT 1', [householdId]);
  const personName = primaryUser?.name || null;
  const personEmail = primaryUser?.email || null;
  const houseName = targetHousehold?.name || 'Household';

  const alreadyRedeemedByHousehold = Boolean(
    queryOne('SELECT id FROM promo_redemptions WHERE UPPER(promoCode) = ? AND householdId = ?', [
      promo.code.toUpperCase(),
      householdId,
    ])
  );

  if (promo.maxUses && promo.maxUses > 0 && promo.timesUsed >= promo.maxUses && !alreadyRedeemedByHousehold) {
    recordFailedPromoAttempt(clientKey);
    return res.status(400).json({ error: 'This invite code has reached its maximum redemptions.' });
  }

  clearFailedPromoAttempts(clientKey);

  const durationMonths = promo.durationMonths ? Number(promo.durationMonths) : null;
  const expiresAt = durationMonths
    ? new Date(Date.now() + durationMonths * 30 * 24 * 60 * 60 * 1000).toISOString()
    : null;
  const planName = durationMonths ? `promo_${durationMonths}mo` : 'promo_lifetime';

  execute(
    'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ?, promoCodeUsed = ? WHERE id = ?',
    ['active', planName, expiresAt, promo.code, householdId]
  );

  const nowIso = new Date().toISOString();

  if (!alreadyRedeemedByHousehold) {
    execute(
      `UPDATE promo_codes 
       SET timesUsed = timesUsed + 1,
           claimedByUserName = COALESCE(claimedByUserName, ?),
           claimedByUserEmail = COALESCE(claimedByUserEmail, ?),
           claimedByHouseholdName = COALESCE(claimedByHouseholdName, ?),
           claimedAt = COALESCE(claimedAt, ?)
       WHERE code = ?`,
      [personName, personEmail, houseName, nowIso, promo.code]
    );
  }

  execute(
    `INSERT OR IGNORE INTO promo_redemptions (id, promoCode, householdId, householdName, userId, userName, userEmail, redeemedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [`red_${promo.code}_${householdId}`, promo.code, householdId, houseName, primaryUser?.id || null, personName, personEmail, nowIso]
  );

  const updatedHousehold = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
  const formatted = formatHousehold(updatedHousehold);

  const durationText = durationMonths
    ? `Beta invite code activated! ${durationMonths} months of beta access unlocked for your household.`
    : 'Beta invite code activated! Full closed beta access unlocked for your household.';

  res.json({
    success: true,
    message: durationText,
    household: formatted,
    durationMonths,
    expiresAt,
  });
});

// 3. Subscribe to a paid plan (Development/Admin only - production uses Stripe Checkout)
app.post('/api/subscription/subscribe', (req, res) => {
  const authUser = getAuthUser(req);
  if (process.env.NODE_ENV === 'production' || !authUser || !isServerAdmin(authUser)) {
    return res.status(403).json({ error: 'Direct subscription activation is disabled. Please use Stripe Checkout.' });
  }
  const householdId = getHouseholdId(req);
  const { plan } = req.body; // 'monthly' | 'annual'

  if (plan !== 'monthly' && plan !== 'annual') {
    return res.status(400).json({ error: 'Invalid subscription plan. Choose monthly or annual.' });
  }

  const isAnnual = plan === 'annual';
  const durationDays = isAnnual ? 365 : 30;
  const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();

  execute(
    'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ?, promoCodeUsed = NULL WHERE id = ?',
    ['active', plan, expiresAt, householdId]
  );

  const updatedHousehold = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
  const formatted = formatHousehold(updatedHousehold);

  res.json({
    success: true,
    message: isAnnual
      ? 'Annual subscription activated ($7/mo billed annually at $84/yr)!'
      : 'Monthly subscription activated ($10/mo)!',
    household: formatted,
  });
});

// 3.1. Create Stripe Checkout Session (Redirects to Stripe hosted checkout)
app.post('/api/subscription/create-checkout-session', async (req, res) => {
  const householdId = getHouseholdId(req);
  const { plan } = req.body; // 'monthly' | 'annual'

  if (plan !== 'monthly' && plan !== 'annual') {
    return res.status(400).json({ error: 'Invalid subscription plan. Choose monthly or annual.' });
  }

  const stripe = getStripe();
  const monthlyPriceId = (process.env.STRIPE_PRICE_MONTHLY || 'price_1UGUN3ENC8h8A0IWVonYj7bF').trim().replace(/^["']|["']$/g, '');
  const annualPriceId = (process.env.STRIPE_PRICE_ANNUAL || 'price_1UGUN3ENC8h8A0IWfTmFAHMM').trim().replace(/^["']|["']$/g, '');
  const priceId = plan === 'annual' ? annualPriceId : monthlyPriceId;

  if (!stripe) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({ error: 'Payment processing is not configured.' });
    }
    // In local development only, activate in simulated mode when Stripe secret key is not set
    const isAnnual = plan === 'annual';
    const durationDays = isAnnual ? 365 : 30;
    const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();

    execute(
      'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ?, promoCodeUsed = NULL WHERE id = ?',
      ['active', plan, expiresAt, householdId]
    );

    const updatedHousehold = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
    return res.json({
      simulated: true,
      message: `${isAnnual ? 'Annual ($7/mo)' : 'Monthly ($10/mo)'} subscription activated (Simulated mode - Add STRIPE_SECRET_KEY to enable live checkout).`,
      household: formatHousehold(updatedHousehold),
    });
  }

  try {
    const origin = (process.env.APP_URL || '').trim().replace(/\/$/, '') || getCleanOrigin(req);
    const user = getAuthUser(req);
    const household = queryOne<{ id: string; name: string; stripeCustomerId?: string }>(
      'SELECT id, name, stripeCustomerId FROM households WHERE id = ?',
      [householdId]
    );

    const validUserEmail = user?.email && user.email.includes('@') ? user.email.trim() : undefined;
    let customerId = household?.stripeCustomerId;
    if (!customerId && validUserEmail) {
      try {
        const customer = await stripe.customers.create({
          email: validUserEmail,
          name: user?.name || household?.name || 'Homebase Family',
          metadata: { householdId, userId: user?.id || '' },
        });
        customerId = customer.id;
        execute('UPDATE households SET stripeCustomerId = ? WHERE id = ?', [customerId, householdId]);
      } catch (e) {
        console.warn('Stripe customer creation note:', e);
      }
    }

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      customer: customerId || undefined,
      customer_email: !customerId ? validUserEmail : undefined,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      client_reference_id: householdId,
      metadata: {
        householdId,
        userId: user?.id || '',
        plan,
      },
      subscription_data: {
        metadata: {
          householdId,
          userId: user?.id || '',
          plan,
        },
      },
      success_url: `${origin}/?stripe_session_id={CHECKOUT_SESSION_ID}&stripe_status=success`,
      cancel_url: `${origin}/pricing?canceled=true`,
    });

    res.json({ checkoutUrl: session.url });
  } catch (err: any) {
    console.error('Stripe checkout session error:', err);
    res.status(500).json({ error: err.message || 'Failed to create checkout session' });
  }
});

// 3.1b. Stripe Integration Health & Diagnostics (Safe for public inspection)
app.get('/api/subscription/stripe-status', (_req, res) => {
  const stripe = getStripe();
  const rawKey = process.env.STRIPE_SECRET_KEY || '';
  const cleanKey = rawKey.trim().replace(/^["']|["']$/g, '');
  const monthlyPriceId = (process.env.STRIPE_PRICE_MONTHLY || 'price_1UGUN3ENC8h8A0IWVonYj7bF').trim().replace(/^["']|["']$/g, '');
  const annualPriceId = (process.env.STRIPE_PRICE_ANNUAL || 'price_1UGUN3ENC8h8A0IWfTmFAHMM').trim().replace(/^["']|["']$/g, '');

  res.json({
    configured: Boolean(stripe),
    mode: stripe ? (cleanKey.startsWith('sk_test_') ? 'test' : 'live') : 'simulated',
    hasPublishableKey: Boolean((process.env.STRIPE_PUBLISHABLE_KEY || '').trim()),
    monthlyPriceId,
    annualPriceId,
  });
});

// 3.2. Verify Stripe Checkout Session on return
app.get('/api/subscription/verify-checkout-session', async (req, res) => {
  const sessionId = req.query.session_id as string;
  if (!sessionId) {
    return res.status(400).json({ error: 'Session ID is required' });
  }

  const stripe = getStripe();
  if (!stripe) {
    return res.status(400).json({ error: 'Stripe is not configured' });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const authHouseholdId = getHouseholdId(req);
    const householdId = session.client_reference_id || session.metadata?.householdId;
    if (householdId && householdId !== authHouseholdId) {
      return res.status(403).json({ error: 'Forbidden: checkout session belongs to another household' });
    }
    const plan = session.metadata?.plan || 'annual';

    if (session.payment_status === 'paid' || session.status === 'complete') {
      if (householdId) {
        const isAnnual = plan === 'annual';
        const durationDays = isAnnual ? 365 : 30;
        const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
        const subId = typeof session.subscription === 'string' ? session.subscription : (session.subscription as any)?.id || null;
        const custId = typeof session.customer === 'string' ? session.customer : (session.customer as any)?.id || null;

        execute(
          'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ?, stripeCustomerId = ?, stripeSubscriptionId = ? WHERE id = ?',
          ['active', plan, expiresAt, custId, subId, householdId]
        );

        const updatedHousehold = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
        return res.json({
          success: true,
          message: 'Payment confirmed! Household access is active.',
          household: formatHousehold(updatedHousehold),
        });
      }
    }

    res.json({ success: false, status: session.status, paymentStatus: session.payment_status });
  } catch (err: any) {
    console.error('Verify checkout session error:', err);
    res.status(500).json({ error: err.message || 'Failed to verify session' });
  }
});

// (Stripe Webhook is registered before express.json() at the top of server/index.ts)

// 4. Generate new secure promo code (Owner/Admin tool)
app.post('/api/subscription/generate-code', (req, res) => {
  const authUser = getAuthUser(req);
  if (!authUser || !isServerAdmin(authUser)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  const { durationMonths, description, maxUses, assignedTo, customCode } = req.body;
  const parsedDuration = durationMonths === 3 || durationMonths === 6 ? durationMonths : null;
  const assigned = typeof assignedTo === 'string' && assignedTo.trim() ? assignedTo.trim() : null;

  let code = '';
  if (typeof customCode === 'string' && customCode.trim()) {
    const raw = customCode.trim().toUpperCase();
    const clean = raw.replace(/[\s\-_]/g, '');
    const existing = queryOne<any>(
      "SELECT code FROM promo_codes WHERE REPLACE(REPLACE(REPLACE(UPPER(code), '-', ''), ' ', ''), '_', '') = ?",
      [clean]
    );
    if (existing) {
      return res.status(400).json({ error: `Code "${customCode}" already exists. Please choose another code.` });
    }
    code = raw;
  } else {
    const prefix = parsedDuration === 3 ? 'HB3' : parsedDuration === 6 ? 'HB6' : 'HBL';
    code = generateSecureVoucherCode(prefix);
  }

  const now = new Date().toISOString();
  const desc =
    description && description.trim()
      ? description.trim()
      : assigned
      ? `${parsedDuration ? `${parsedDuration} Months` : 'Lifetime'} Access for ${assigned}`
      : parsedDuration
      ? `${parsedDuration} Months Complimentary Family Access`
      : 'Lifetime Complimentary Access';
  const uses = typeof maxUses === 'number' && maxUses > 0 ? maxUses : 1;

  // If this code was previously deleted, unmark it so it can be used afresh
  try {
    const cleanCode = code.replace(/[\s\-_]/g, '').toUpperCase();
    execute(
      'DELETE FROM deleted_promo_codes WHERE UPPER(code) = ? OR REPLACE(REPLACE(REPLACE(UPPER(code), "-", ""), " ", ""), "_", "") = ?',
      [code.toUpperCase(), cleanCode]
    );
  } catch {}

  execute(
    'INSERT INTO promo_codes (code, description, durationMonths, maxUses, timesUsed, isActive, assignedTo, createdByUserId, createdAt) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?)',
    [code, desc, parsedDuration, uses, assigned, authUser?.id || null, now]
  );

  res.json({
    code,
    description: desc,
    durationMonths: parsedDuration,
    maxUses: uses,
    timesUsed: 0,
    isActive: true,
    assignedTo: assigned,
    createdAt: now,
  });
});

// 5. List promo codes with assigned household and redemption tracking
app.get('/api/subscription/promo-codes', (req, res) => {
  const authUser = getAuthUser(req);
  if (!authUser || !isServerAdmin(authUser)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  try {
    const codes = queryAll<any>(`
      SELECT 
        p.*,
        COALESCE(
          p.claimedByHouseholdName,
          (
            SELECT group_concat(DISTINCT h.name)
            FROM households h
            WHERE REPLACE(REPLACE(REPLACE(UPPER(h.promoCodeUsed), '-', ''), ' ', ''), '_', '') = REPLACE(REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', ''), '_', '')
          )
        ) as claimedByHouseholdName,
        COALESCE(
          p.claimedByUserName,
          (
            SELECT group_concat(DISTINCT u.name)
            FROM households h
            JOIN users u ON u.householdId = h.id
            WHERE REPLACE(REPLACE(REPLACE(UPPER(h.promoCodeUsed), '-', ''), ' ', ''), '_', '') = REPLACE(REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', ''), '_', '')
          )
        ) as claimedByUserName,
        COALESCE(
          p.claimedByUserEmail,
          (
            SELECT group_concat(DISTINCT u.email)
            FROM households h
            JOIN users u ON u.householdId = h.id
            WHERE u.email IS NOT NULL AND REPLACE(REPLACE(REPLACE(UPPER(h.promoCodeUsed), '-', ''), ' ', ''), '_', '') = REPLACE(REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', ''), '_', '')
          )
        ) as claimedByUserEmail,
        COALESCE(
          p.claimedByHouseholdName,
          (
            SELECT group_concat(DISTINCT h.name)
            FROM households h
            WHERE REPLACE(REPLACE(REPLACE(UPPER(h.promoCodeUsed), '-', ''), ' ', ''), '_', '') = REPLACE(REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', ''), '_', '')
          )
        ) as redeemedBy
      FROM promo_codes p
      WHERE UPPER(p.code) NOT IN (SELECT UPPER(code) FROM deleted_promo_codes)
      ORDER BY p.createdAt DESC
      LIMIT 200
    `);

    let redemptions: any[] = [];
    try {
      redemptions = queryAll<any>('SELECT * FROM promo_redemptions ORDER BY redeemedAt DESC');
    } catch {}

    const redemptionsByCode = new Map<string, any[]>();
    for (const r of redemptions) {
      const key = (r.promoCode || '').toUpperCase().replace(/[\s\-_]/g, '');
      if (!redemptionsByCode.has(key)) redemptionsByCode.set(key, []);
      redemptionsByCode.get(key)!.push(r);
    }

    const enriched = codes.map((c) => {
      const key = (c.code || '').toUpperCase().replace(/[\s\-_]/g, '');
      const items = redemptionsByCode.get(key) || [];
      const isClaimed = items.length > 0 || !!c.claimedByHouseholdName || !!c.claimedByUserName || (c.timesUsed > 0);
      const effectiveTimesUsed = Math.max(c.timesUsed || 0, items.length, isClaimed ? 1 : 0);

      return {
        ...c,
        isActive: c.isActive === 1 || c.isActive === true || c.isActive === '1',
        timesUsed: effectiveTimesUsed,
        redemptions: items,
      };
    });

    res.json(enriched);
  } catch (err: any) {
    console.error('Error fetching promo codes:', err);
    res.status(500).json({ error: 'Failed to fetch promo codes', details: err?.message });
  }
});

// 6. Update promo code (assign recipient or toggle active)
app.patch('/api/subscription/promo-codes/:code', (req, res) => {
  const authUser = getAuthUser(req);
  if (!authUser || !isServerAdmin(authUser)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  const codeParam = req.params.code;
  const { assignedTo, isActive } = req.body;

  const row = queryOne<any>('SELECT * FROM promo_codes WHERE UPPER(code) = ?', [codeParam.toUpperCase()]);
  if (!row) {
    return res.status(404).json({ error: 'Promo code not found' });
  }

  const updates: string[] = [];
  const params: any[] = [];

  if (assignedTo !== undefined) {
    updates.push('assignedTo = ?');
    params.push(typeof assignedTo === 'string' && assignedTo.trim() ? assignedTo.trim() : null);
  }

  if (isActive !== undefined) {
    updates.push('isActive = ?');
    params.push((isActive === true || isActive === 1 || isActive === '1') ? 1 : 0);
  }

  if (updates.length > 0) {
    params.push(row.code);
    execute(`UPDATE promo_codes SET ${updates.join(', ')} WHERE code = ?`, params);
  }

  const updated = queryOne<any>(`
    SELECT p.*,
      (
        SELECT group_concat(h.name, ', ')
        FROM households h
        WHERE REPLACE(REPLACE(REPLACE(UPPER(h.promoCodeUsed), '-', ''), ' ', ''), '_', '') = REPLACE(REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', ''), '_', '')
      ) as redeemedBy
    FROM promo_codes p
    WHERE p.code = ?
  `, [row.code]);

  res.json({
    ...updated,
    isActive: updated ? (updated.isActive === 1 || updated.isActive === true || updated.isActive === '1') : true,
  });
});

// 7. Delete promo code permanently
app.delete('/api/subscription/promo-codes/:code', (req, res) => {
  const authUser = getAuthUser(req);
  if (!authUser || !isServerAdmin(authUser)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  const codeParam = req.params.code;
  const rawCode = (codeParam || '').trim().toUpperCase();
  const cleanCode = rawCode.replace(/[\s\-_]/g, '');

  const row = queryOne<any>(
    'SELECT * FROM promo_codes WHERE UPPER(code) = ? OR REPLACE(REPLACE(REPLACE(UPPER(code), "-", ""), " ", ""), "_", "") = ?',
    [rawCode, cleanCode]
  );

  const targetCode = row ? row.code : rawCode;
  const targetClean = targetCode.toUpperCase().replace(/[\s\-_]/g, '');
  const now = new Date().toISOString();

  // 1. Permanently record in deleted_promo_codes so it never gets resurrected by seeds or background scripts
  try {
    execute('INSERT OR REPLACE INTO deleted_promo_codes (code, deletedAt) VALUES (?, ?)', [targetCode.toUpperCase(), now]);
    if (targetClean !== targetCode.toUpperCase()) {
      execute('INSERT OR REPLACE INTO deleted_promo_codes (code, deletedAt) VALUES (?, ?)', [targetClean, now]);
    }
  } catch (e) {
    console.error('Error tracking deleted promo code:', e);
  }

  // 2. Delete from promo_codes table
  execute(
    'DELETE FROM promo_codes WHERE UPPER(code) = ? OR REPLACE(REPLACE(REPLACE(UPPER(code), "-", ""), " ", ""), "_", "") = ?',
    [targetCode.toUpperCase(), targetClean]
  );

  // 3. Delete from promo_redemptions table
  try {
    execute(
      'DELETE FROM promo_redemptions WHERE UPPER(promoCode) = ? OR REPLACE(REPLACE(REPLACE(UPPER(promoCode), "-", ""), " ", ""), "_", "") = ?',
      [targetCode.toUpperCase(), targetClean]
    );
  } catch {}

  // 4. Detach from households so no background queries or references reconstruct the code
  try {
    execute(
      'UPDATE households SET promoCodeUsed = NULL WHERE UPPER(promoCodeUsed) = ? OR REPLACE(REPLACE(REPLACE(UPPER(promoCodeUsed), "-", ""), " ", ""), "_", "") = ?',
      [targetCode.toUpperCase(), targetClean]
    );
  } catch {}

  res.json({ success: true, message: `Promo code ${targetCode} permanently deleted` });
});

// 6. Test helper to toggle or set subscription state (Development/Admin only)
app.post('/api/subscription/test-set-state', (req, res) => {
  const authUser = getAuthUser(req);
  if (process.env.NODE_ENV === 'production' || !authUser || !isServerAdmin(authUser)) {
    return res.status(404).json({ error: 'Not found' });
  }
  const householdId = getHouseholdId(req);
  const { status, plan, expiresAt } = req.body;
  const validStatus = status === 'active' || status === 'unpaid' || status === 'expired' ? status : 'unpaid';

  execute(
    'UPDATE households SET subscriptionStatus = ?, subscriptionPlan = ?, subscriptionExpiresAt = ? WHERE id = ?',
    [validStatus, plan || null, expiresAt || null, householdId]
  );

  const updatedHousehold = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
  res.json({
    success: true,
    household: formatHousehold(updatedHousehold),
  });
});

// ---------------- API ROUTES ----------------

// 1. Assistant Route (Gemini Multimodal + Tool Calling)
app.post('/api/assistant', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const {
      prompt,
      imageBase64,
      imageMimeType,
      customApiKey,
      activeMemberId,
      history,
      clientDate,
      clientDay,
      clientTime,
      timezone,
    } = req.body;

    if (!prompt && !imageBase64) {
      return res.status(400).json({ error: 'Please provide a message or image' });
    }

    const actorId = sanitizeHouseholdMemberId(householdId, activeMemberId) || getAuthUser(req)?.id || null;

    const members = queryAll<{ id: string; name: string; role: string; color: string }>(
      'SELECT id, name, role, color FROM users WHERE householdId = ?',
      [householdId]
    );
    const aisles = queryAll<{ id: string; name: string; icon: string }>(
      'SELECT id, name, icon FROM aisles WHERE householdId = ? ORDER BY orderIndex ASC',
      [householdId]
    );

    const aisleNames = aisles.map((a) => a.name).join(', ');
    const { contextString, domainsIncluded } = buildSelectiveAssistantContext(
      householdId,
      prompt || '',
      clientDate,
      clientDay,
      clientTime,
      timezone
    );

    console.log(`[Assistant] Context domains included for "${(prompt || '').substring(0, 50)}":`, domainsIncluded);

    const contextAddition = `\nContext Information:
${contextString}
- Household Grocery Aisles (in order): ${aisleNames}
- Household ID: ${householdId}`;

    const model = getGeminiModel(customApiKey);

    // Sanitize and format previous turns for Gemini multi-turn chat
    const rawHistory = Array.isArray(history) ? history : [];
    const sanitizedHistory: Array<{ role: 'user' | 'model'; parts: [{ text: string }] }> = [];

    for (const h of rawHistory) {
      if (!h || typeof h.content !== 'string' || !h.content.trim()) continue;
      const role = h.role === 'assistant' ? 'model' : 'user';
      // First turn in Gemini history must be 'user'
      if (sanitizedHistory.length === 0 && role !== 'user') continue;

      const last = sanitizedHistory[sanitizedHistory.length - 1];
      if (last && last.role === role) {
        last.parts[0].text += `\n${h.content.trim()}`;
      } else {
        sanitizedHistory.push({
          role,
          parts: [{ text: h.content.trim() }],
        });
      }
    }

    // Ensure alternating pattern ending with 'model' before the new 'user' turn
    while (sanitizedHistory.length > 0 && sanitizedHistory[sanitizedHistory.length - 1].role === 'user') {
      sanitizedHistory.pop();
    }

    const parts: any[] = [];
    if (imageBase64) {
      parts.push({
        inlineData: {
          data: imageBase64.replace(/^data:image\/\w+;base64,/, ''),
          mimeType: imageMimeType || 'image/jpeg',
        },
      });
    }

    parts.push({
      text: `${prompt || 'Analyze this image and assist the family accordingly.'}\n${contextAddition}`,
    });

    const chat = model.startChat({
      history: sanitizedHistory,
    });

    const result = await chat.sendMessage(parts);
    const response = result.response;
    const functionCalls = response.functionCalls();

    const actionsExecuted: any[] = [];
    let assistantMessage = response.text() || '';

    if (functionCalls && functionCalls.length > 0) {
      // Avoid repeating pictures across recipes created in this batch or recently
      const recentRecipeImages = queryAll<{ imageUrl: string }>(
        'SELECT imageUrl FROM recipes WHERE householdId = ? AND imageUrl IS NOT NULL ORDER BY createdAt DESC LIMIT 30',
        [householdId]
      ).map((r) => r.imageUrl).filter(Boolean);
      const usedImagesInBatch = new Set<string>(recentRecipeImages);

      for (const call of functionCalls) {
        const { name } = call;
        const toolArgs = (call.args || {}) as any;

        // Tool: add_grocery_items
        if (name === 'add_grocery_items' && toolArgs.items) {
          const itemsToAdd = toolArgs.items as Array<{
            name: string;
            category?: string;
            quantity?: string;
            note?: string;
          }>;

          const createdItems: any[] = [];
          for (const item of itemsToAdd) {
            const rawName = (item.name || '').trim();
            if (!rawName) continue;

            // Auto-filter plain water (boiling water, tap water, etc.) as it's never a grocery item
            const lowerName = rawName.toLowerCase();
            const isPlainWater = /^(?:[\d\s½⅓⅔¼¾⅛⅜⅝⅞/.,-]+\s*(?:cups?|c|tbsp|tsp|ml|oz|liters?|quarts?|gallons?)\s+)?(?:boiling|warm|hot|cold|tap|ice|lukewarm|filtered|clean)?\s*water$/i.test(lowerName) &&
              !/\b(?:sparkling|mineral|coconut|tonic|rose|seltzer|bottled)\b/i.test(lowerName);
            if (isPlainWater) {
              console.log(`[Assistant] Filtered out staple water item: "${rawName}"`);
              continue;
            }

            // Auto-filter basic pantry staples if identified as recipe ingredients
            const isRecipeIngredient = !!(item.note && /recipe|for:/i.test(item.note));
            if (isRecipeIngredient && isBasicPantryStaple(rawName)) {
              console.log(`[Assistant] Filtered out recipe pantry staple: "${rawName}"`);
              continue;
            }

            const resolved = resolveAisleForGroceryItem(householdId, item.name, aisles, item.category);

            const id = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const now = new Date().toISOString();

            execute(
              `INSERT INTO grocery_items (id, name, category, aisleId, quantity, note, checked, householdId, addedById, createdAt)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [id, item.name, resolved.category, resolved.aisleId, item.quantity || '1', item.note || null, 0, householdId, actorId, now]
            );

            createdItems.push({ id, name: item.name, category: resolved.category });
          }

          broadcastGroceryUpdate(householdId, 'assistant_added', { items: createdItems });

          actionsExecuted.push({
            type: 'grocery_added',
            summary: `Added ${createdItems.length} item(s) to grocery list`,
            data: createdItems,
          });

          sendPushNotificationToHousehold(
            householdId,
            {
              title: '🛒 Grocery List Updated',
              body: `Added: ${createdItems.map((i) => i.name).join(', ')}`,
              url: '/grocery',
            },
            {
              category: 'grocery_added',
              actorUserId: actorId || undefined,
            }
          );
        }

        // Tool: add_calendar_events
        else if (name === 'add_calendar_events' && toolArgs.events) {
          const eventsToAdd = toolArgs.events as Array<{
            title: string;
            date: string;
            startTime?: string;
            endTime?: string;
            category?: string;
            assignedMemberName?: string;
            location?: string;
            description?: string;
          }>;

          const createdEvents: any[] = [];
          for (const ev of eventsToAdd) {
            const matchedMember = members.find((m) =>
              m.name.toLowerCase().includes((ev.assignedMemberName || '').toLowerCase())
            );

            const id = `ev_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const now = new Date().toISOString();

            execute(
              `INSERT INTO calendar_events (id, title, description, date, startTime, endTime, category, location, assignedMemberId, householdId, createdAt, updatedAt)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [id, ev.title, ev.description || null, ev.date, ev.startTime || null, ev.endTime || null, ev.category || 'Family', ev.location || null, matchedMember?.id || null, householdId, now, now]
            );
            saveDb();

            const createdEv = queryOne('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);
            try {
              await pushEventToGoogleCalendar({ ...createdEv, timezone }, actorId || undefined, timezone);
            } catch (pushErr) {
              console.warn('Failed to push AI-scheduled event to Google Calendar:', pushErr);
            }

            createdEvents.push({ id, title: ev.title, date: ev.date });
          }

          actionsExecuted.push({
            type: 'calendar_event_added',
            summary: `Scheduled ${createdEvents.length} event(s) on family calendar`,
            data: createdEvents,
          });

          sendPushNotificationToHousehold(
            householdId,
            {
              title: '📅 New Calendar Event',
              body: createdEvents.map((e) => `${e.title} (${e.date})`).join(', '),
              url: '/calendar',
            },
            {
              category: 'calendar_events',
              actorUserId: actorId || undefined,
            }
          );
        }

        // Tool: delete_calendar_events
        else if (name === 'delete_calendar_events' && toolArgs.events) {
          const eventsToDelete = toolArgs.events as Array<{
            eventId?: string;
            title?: string;
            date?: string;
          }>;

          const deletedEvents: any[] = [];
          for (const ev of eventsToDelete) {
            let matchedRow: { id: string; title: string; date: string } | undefined;

            if (ev.eventId) {
              const rows = queryAll<{ id: string; title: string; date: string }>(
                'SELECT id, title, date FROM calendar_events WHERE id = ? AND householdId = ?',
                [ev.eventId, householdId]
              );
              if (rows.length > 0) matchedRow = rows[0];
            }

            if (!matchedRow && ev.title) {
              const query = ev.date
                ? 'SELECT id, title, date FROM calendar_events WHERE householdId = ? AND LOWER(title) LIKE ? AND date = ? LIMIT 1'
                : 'SELECT id, title, date FROM calendar_events WHERE householdId = ? AND LOWER(title) LIKE ? ORDER BY date DESC LIMIT 1';
              const params = ev.date
                ? [householdId, `%${ev.title.toLowerCase().trim()}%`, ev.date]
                : [householdId, `%${ev.title.toLowerCase().trim()}%`];
              const rows = queryAll<{ id: string; title: string; date: string }>(query, params);
              if (rows.length > 0) matchedRow = rows[0];
            }

            if (matchedRow) {
              try {
                await deleteEventFromGoogleCalendar(matchedRow.id, householdId);
              } catch (gcalErr) {
                console.warn('Failed to delete event from Google Calendar (AI tool):', gcalErr);
              }
              execute('DELETE FROM calendar_events WHERE id = ? AND householdId = ?', [matchedRow.id, householdId]);
              saveDb();
              deletedEvents.push(matchedRow);
            }
          }

          actionsExecuted.push({
            type: 'calendar_event_deleted',
            summary:
              deletedEvents.length > 0
                ? `Removed ${deletedEvents.length} event(s) from calendar: ${deletedEvents.map((e) => `"${e.title}"`).join(', ')}`
                : 'No matching calendar event found to remove',
            data: deletedEvents,
          });

          if (deletedEvents.length > 0) {
            sendPushNotificationToHousehold(
              householdId,
              {
                title: '📅 Calendar Event Removed',
                body: `Removed: ${deletedEvents.map((e) => e.title).join(', ')}`,
                url: '/calendar',
              },
              {
                category: 'calendar_events',
                actorUserId: actorId || undefined,
              }
            );
          }
        }

        // Tool: create_meal_plan
        else if (name === 'create_meal_plan' && toolArgs.meals) {
          const mealsToAdd = toolArgs.meals as Array<{
            date: string;
            mealType: string;
            title: string;
            notes?: string;
            addIngredientsToGrocery?: boolean;
            ingredients?: string[];
          }>;

          const createdMeals: any[] = [];
          for (const m of mealsToAdd) {
            const id = `m_${householdId}_${m.date}_${m.mealType}`;
            execute(
              `INSERT OR REPLACE INTO meal_plans (id, date, mealType, title, notes, householdId)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [id, m.date, m.mealType, m.title, m.notes || null, householdId]
            );

            // Also add to weekly_meals so it appears in the new Meals tab
            const wmId = `wm_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const now = new Date().toISOString();
            execute(
              `INSERT INTO weekly_meals (id, title, notes, isMade, madeDate, weekStartDate, householdId, createdAt)
               VALUES (?, ?, ?, 0, NULL, ?, ?, ?)`,
              [wmId, m.title, m.notes || null, m.date, householdId, now]
            );

            createdMeals.push({ id, title: m.title, date: m.date });

            if (m.addIngredientsToGrocery && m.ingredients && m.ingredients.length > 0) {
              const now = new Date().toISOString();
              for (const ing of m.ingredients) {
                const gId = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
                execute(
                  `INSERT INTO grocery_items (id, name, category, quantity, checked, householdId, addedById, createdAt)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                  [gId, ing, 'Produce', '1', 0, householdId, actorId, now]
                );
              }
              broadcastGroceryUpdate(householdId, 'assistant_added');
            }
          }

          actionsExecuted.push({
            type: 'meal_planned',
            summary: `Added ${createdMeals.length} meal(s) to this week's meals`,
            data: createdMeals,
          });

          sendPushNotificationToHousehold(
            householdId,
            {
              title: '🍳 Meals Planned',
              body: createdMeals.map((m) => `${m.title} (${m.date})`).join(', '),
              url: '/meal-planner',
            },
            {
              category: 'meal_plans',
              actorUserId: actorId || undefined,
            }
          );
        }

        // Tool: create_custom_list
        else if (name === 'create_custom_list') {
          const { name: listName, type, icon, color, items } = toolArgs as {
            name: string;
            type?: string;
            icon?: string;
            color?: string;
            items: string[];
          };

          const listId = `list_${Date.now()}`;
          const now = new Date().toISOString();

          execute(
            `INSERT INTO custom_lists (id, name, type, icon, color, householdId, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [listId, listName, type || 'packing', icon || '📋', color || '#10b981', householdId, now]
          );

          if (items && Array.isArray(items)) {
            for (const item of items) {
              const gId = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
              execute(
                `INSERT INTO grocery_items (id, name, category, checked, listId, householdId, addedById, createdAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [gId, item, 'Packing', 0, listId, householdId, actorId, now]
              );
            }
          }
          broadcastGroceryUpdate(householdId, 'list_created');

          actionsExecuted.push({
            type: 'list_created',
            summary: `Created custom checklist "${listName}" with ${items?.length || 0} items`,
            data: { id: listId, name: listName },
          });
        }

        // Tool: import_recipe_from_url
        else if (name === 'import_recipe_from_url' && toolArgs.url) {
          try {
            const parsed = await parseRecipeFromUrl(toolArgs.url as string, customApiKey);
            const recipeId = `r_${Date.now()}`;
            const now = new Date().toISOString();

            execute(
              `INSERT INTO recipes (id, title, description, imageUrl, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, householdId, createdAt)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                recipeId,
                parsed.title,
                parsed.description || null,
                parsed.imageUrl || null,
                parsed.prepTime || null,
                parsed.cookTime || null,
                parsed.servings || null,
                parsed.sourceUrl || null,
                JSON.stringify(parsed.ingredients),
                JSON.stringify(parsed.instructions),
                (parsed.tags || []).join(', '),
                householdId,
                now,
              ]
            );

            actionsExecuted.push({
              type: 'recipe_imported',
              summary: `Imported recipe: "${parsed.title}"`,
              data: { id: recipeId, title: parsed.title },
            });
          } catch (err: any) {
            console.error('Recipe parse error:', err);
          }
        }

        // Tool: create_recipe
        else if (name === 'create_recipe' && toolArgs.title) {
          const recipeId = `r_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const now = new Date().toISOString();

          // Normalize ingredients into structured objects
          const rawIngredients = Array.isArray(toolArgs.ingredients) ? toolArgs.ingredients : [];
          const formattedIngredients = rawIngredients.map((ing: any) => {
            if (typeof ing === 'string') return { item: ing };
            return {
              item: ing.item || ing.name || String(ing),
              amount: ing.amount ? String(ing.amount) : undefined,
              unit: ing.unit ? String(ing.unit) : undefined,
              category: ing.category || undefined,
            };
          });

          // Normalize instructions into strings
          const rawInstructions = Array.isArray(toolArgs.instructions) ? toolArgs.instructions : [];
          const formattedInstructions = rawInstructions.map((inst: any) => String(inst).trim()).filter(Boolean);

          // Normalize tags: ALWAYS ensure 'ai' is included
          const rawTags = Array.isArray(toolArgs.tags) ? toolArgs.tags : [];
          const tagSet = new Set<string>();
          tagSet.add('ai');
          for (const t of rawTags) {
            if (typeof t === 'string') {
              const clean = t.trim().replace(/^#/, '');
              if (clean) tagSet.add(clean);
            }
          }
          const tagsString = Array.from(tagSet).join(', ');

          // Determine photo: toolArgs.imageUrl or accurate matching food photo (signature/Wikipedia/curated)
          let imageUrl = toolArgs.imageUrl;
          if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.startsWith('http') || usedImagesInBatch.has(imageUrl)) {
            let imageQuery = toolArgs.imageQuery;
            if (!imageQuery) {
              const keyIngredients = formattedIngredients.slice(0, 4).map((i: any) => i.item).filter(Boolean);
              if (keyIngredients.length > 0) {
                imageQuery = `${toolArgs.title} with ${keyIngredients.join(', ')}`;
              }
            }
            imageUrl = await findAccurateRecipePhoto(
              toolArgs.title,
              toolArgs.description || '',
              Array.from(tagSet),
              imageQuery,
              usedImagesInBatch,
              formattedIngredients
            );
          }
          if (imageUrl) {
            usedImagesInBatch.add(imageUrl);
          }

          const prepTime = toolArgs.prepTime ? String(toolArgs.prepTime).replace(/[^0-9]/g, '') : null;
          const cookTime = toolArgs.cookTime ? String(toolArgs.cookTime).replace(/[^0-9]/g, '') : null;
          const servings = toolArgs.servings ? String(toolArgs.servings).replace(/[^0-9]/g, '') : null;

          execute(
            `INSERT INTO recipes (id, title, description, imageUrl, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, householdId, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              recipeId,
              toolArgs.title.trim(),
              toolArgs.description?.trim() || null,
              imageUrl,
              prepTime || null,
              cookTime || null,
              servings || null,
              'Created by AI Assistant',
              JSON.stringify(formattedIngredients),
              JSON.stringify(formattedInstructions),
              tagsString,
              householdId,
              now,
            ]
          );

          actionsExecuted.push({
            type: 'recipe_created',
            summary: `Created recipe: "${toolArgs.title.trim()}" (tagged #ai)`,
            data: { id: recipeId, title: toolArgs.title.trim(), tags: Array.from(tagSet), imageUrl },
          });

          sendPushNotificationToHousehold(
            householdId,
            {
              title: '🍳 New Recipe Created',
              body: `"${toolArgs.title.trim()}" was added to your recipe box with #ai tag`,
              url: '/recipes',
            },
            {
              category: 'recipes_added',
              actorUserId: actorId || undefined,
            }
          );
        }
      }
    }

    if (!assistantMessage && actionsExecuted.length > 0) {
      assistantMessage = `Done! I've ${actionsExecuted.map((a) => a.summary.toLowerCase()).join(' and ')}.`;
    }

    res.json({ message: assistantMessage, actions: actionsExecuted, domainsIncluded });
  } catch (err: any) {
    console.error('Assistant error:', err);
    res.status(500).json({ error: err.message, message: `I encountered an issue: ${err.message}` });
  }
});

// Assistant Status & Test Route
app.get('/api/assistant/status', (_req, res) => {
  const hasServerKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
  res.json({
    configured: hasServerKey,
    model: 'gemini-3.6-flash',
  });
});

app.post('/api/assistant/test', async (req, res) => {
  try {
    const { apiKey } = req.body;
    const keyToTest = apiKey || process.env.GEMINI_API_KEY;
    if (!keyToTest || !keyToTest.trim()) {
      return res.status(400).json({ error: 'Please provide an Assistant API key to test' });
    }

    const model = getGeminiModel(keyToTest.trim());
    const result = await model.generateContent('Say "Connected!" in 3 words or less.');
    const reply = result.response.text()?.trim() || 'Connected!';
    res.json({ success: true, message: reply });
  } catch (err: any) {
    console.error('Gemini test error:', err);
    res.status(500).json({ error: err.message || 'Failed to connect to Assistant API' });
  }
});

// 2. Grocery & Custom Lists API
app.get('/api/grocery', (req, res) => {
  const householdId = getHouseholdId(req);
  const listId = req.query.listId as string;
  const targetList = listId || 'grocery';

  const items = listId && listId !== 'grocery'
    ? queryAll('SELECT * FROM grocery_items WHERE householdId = ? AND listId = ? ORDER BY checked ASC, createdAt DESC', [householdId, listId])
    : queryAll('SELECT * FROM grocery_items WHERE householdId = ? AND (listId IS NULL OR listId = \'grocery\') ORDER BY checked ASC, createdAt DESC', [householdId]);

  const lists = queryAll('SELECT * FROM custom_lists WHERE householdId = ? ORDER BY createdAt ASC', [householdId]);
  const aisles = targetList === 'grocery'
    ? queryAll('SELECT * FROM aisles WHERE householdId = ? AND (listId = ? OR listId IS NULL) ORDER BY orderIndex ASC', [householdId, 'grocery'])
    : queryAll('SELECT * FROM aisles WHERE householdId = ? AND listId = ? ORDER BY orderIndex ASC', [householdId, targetList]);

  // Auto-heal any existing grocery items missing an aisleId or miscategorized deli items
  if (!listId) {
    const deliAisle = aisles.find((a) => /deli|prepared/i.test(a.name));
    for (const it of items) {
      if (!it.aisleId && it.category !== 'Other' && it.category !== 'Uncategorized') {
        const matched = resolveAisleForGroceryItem(householdId, it.name, aisles, it.category);
        if (matched && matched.aisleId) {
          it.aisleId = matched.aisleId;
          it.category = matched.category;
          execute('UPDATE grocery_items SET aisleId = ?, category = ? WHERE id = ? AND householdId = ?', [
            matched.aisleId,
            matched.category,
            it.id,
            householdId,
          ]);
        }
      } else if (deliAisle && /meat|seafood/i.test(it.category || '')) {
        const matched = resolveAisleForGroceryItem(householdId, it.name, aisles, it.category);
        if (matched && matched.aisleId === deliAisle.id) {
          it.aisleId = matched.aisleId;
          it.category = matched.category;
          execute('UPDATE grocery_items SET aisleId = ?, category = ? WHERE id = ? AND householdId = ?', [
            matched.aisleId,
            matched.category,
            it.id,
            householdId,
          ]);
        }
      }
    }
  }

  const suggestions = !listId || listId === 'grocery'
    ? getHouseholdGrocerySuggestions(householdId, aisles)
    : [];

  const stores = queryAll(
    'SELECT * FROM grocery_stores WHERE householdId = ? ORDER BY orderIndex ASC, createdAt ASC',
    [householdId]
  );

  res.json({
    items: items.map((i: any) => ({ ...i, checked: Boolean(i.checked) })),
    lists,
    aisles,
    stores: stores.map((s: any) => ({ ...s, is_default: Boolean(s.isDefault) })),
    suggestions,
  });
});

// In-memory real-time sync listeners for household grocery updates
type GrocerySyncListener = (event: { action: string; timestamp: number; payload?: any }) => void;
const grocerySyncListeners = new Map<string, Set<GrocerySyncListener>>();

export function broadcastGroceryUpdate(householdId: string, action: string = 'change', payload?: any) {
  if (!householdId) return;
  const set = grocerySyncListeners.get(householdId);
  if (!set || set.size === 0) return;
  const eventData = { action, timestamp: Date.now(), payload };
  for (const listener of set) {
    try {
      listener(eventData);
    } catch {}
  }
}

app.get('/api/grocery/events', (req, res) => {
  const householdId = getHouseholdId(req);
  if (!householdId) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Referrer-Policy': 'no-referrer',
  });

  if (typeof (res as any).flushHeaders === 'function') {
    (res as any).flushHeaders();
  }

  // Send initial connection confirmation
  res.write(`event: connected\ndata: ${JSON.stringify({ householdId, timestamp: Date.now() })}\n\n`);

  const listener: GrocerySyncListener = (data) => {
    try {
      res.write(`event: grocery_updated\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  if (!grocerySyncListeners.has(householdId)) {
    grocerySyncListeners.set(householdId, new Set());
  }
  grocerySyncListeners.get(householdId)!.add(listener);

  // Keep-alive heartbeat every 20 seconds to prevent network / proxy timeouts
  const keepAliveInterval = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {}
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAliveInterval);
    const set = grocerySyncListeners.get(householdId);
    if (set) {
      set.delete(listener);
      if (set.size === 0) {
        grocerySyncListeners.delete(householdId);
      }
    }
    try {
      res.end();
    } catch {}
  });
});

app.post('/api/grocery', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { name, category, aisleId, storeId, store, quantity, unit, note, listId, addedById, createList, icon, type } = req.body;

    // Create custom list
    if (createList && name) {
      const id = `list_${Date.now()}`;
      const now = new Date().toISOString();
      execute(
        `INSERT INTO custom_lists (id, name, type, icon, color, householdId, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, name, type || 'packing', icon || '📋', '#10b981', householdId, now]
      );
      broadcastGroceryUpdate(householdId, 'list_created', { id, name });
      return res.json({ id, name, icon: icon || '📋', type: type || 'packing' });
    }

    if (!name) return res.status(400).json({ error: 'Name is required' });

    const id = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();

    let finalAisleId = aisleId || null;
    let finalCategory = category || 'Other';
    let finalStoreId = storeId !== undefined ? storeId : null;
    let finalStore = store !== undefined ? store : null;

    // Auto-categorize using learned preferences + smart heuristics
    if (!listId || listId === 'grocery') {
      const aisles = queryAll<{ id: string; name: string }>(
        'SELECT id, name FROM aisles WHERE householdId = ? AND (listId = \'grocery\' OR listId IS NULL) ORDER BY orderIndex ASC',
        [householdId]
      );
      const resolved = resolveAisleForGroceryItem(householdId, name, aisles, category || undefined, aisleId || undefined);
      finalAisleId = resolved.aisleId;
      finalCategory = resolved.category;
      if (!finalStoreId && resolved.storeId) {
        finalStoreId = resolved.storeId;
        finalStore = resolved.store || null;
      }
      recordGroceryHistoryItem(householdId, name, finalAisleId, finalCategory, 'grocery', finalStoreId, finalStore);
    } else {
      const listAisles = queryAll<{ id: string; name: string }>(
        'SELECT id, name FROM aisles WHERE householdId = ? AND listId = ? ORDER BY orderIndex ASC',
        [householdId, listId]
      );
      if (listAisles.length > 0) {
        if (aisleId) {
          const match = listAisles.find((a) => a.id === aisleId);
          if (match) {
            finalAisleId = match.id;
            finalCategory = match.name;
          }
        } else if (category) {
          const match = listAisles.find((a) => a.name.toLowerCase() === category.toLowerCase());
          if (match) {
            finalAisleId = match.id;
            finalCategory = match.name;
          }
        }
      }
    }

    const actor = getAuthUser(req);
    const validAddedBy = sanitizeHouseholdMemberId(householdId, addedById) || actor?.id || null;

    execute(
      `INSERT INTO grocery_items (id, name, category, aisleId, storeId, store, quantity, unit, note, checked, listId, addedById, householdId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, name, finalCategory, finalAisleId, finalStoreId, finalStore, quantity || '1', unit || null, note || null, 0, listId || null, validAddedBy, householdId, now]
    );

    sendPushNotificationToHousehold(
      householdId,
      {
        title: '🛒 Added to Grocery List',
        body: `${name}${quantity && quantity !== '1' ? ` (${quantity})` : ''}`,
        url: '/grocery',
      },
      {
        category: 'grocery_added',
        actorUserId: validAddedBy || undefined,
      }
    );

    broadcastGroceryUpdate(householdId, 'item_added', { id, name });

    res.json({
      id,
      name,
      category: finalCategory,
      aisleId: finalAisleId,
      storeId: finalStoreId,
      store: finalStore,
      quantity: quantity || '1',
      unit,
      note,
      checked: false,
      listId,
      householdId,
      createdAt: now,
    });
  } catch (err: any) {
    console.error('Failed to add grocery item:', err);
    res.status(500).json({ error: err.message || 'Failed to add grocery item' });
  }
});

app.patch('/api/grocery/batch', (req, res) => {
  const householdId = getHouseholdId(req);
  const { items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items array is required' });
  for (const it of items) {
    if (!it.id) continue;
    if (it.quantity !== undefined) execute('UPDATE grocery_items SET quantity = ? WHERE id = ? AND householdId = ?', [it.quantity, it.id, householdId]);
    if (it.unit !== undefined) execute('UPDATE grocery_items SET unit = ? WHERE id = ? AND householdId = ?', [it.unit, it.id, householdId]);
    const note = it.note !== undefined ? it.note : it.notes;
    if (note !== undefined) execute('UPDATE grocery_items SET note = ? WHERE id = ? AND householdId = ?', [note, it.id, householdId]);
  }
  saveDb();
  broadcastGroceryUpdate(householdId, 'batch_update');
  return res.json({ success: true, count: items.length });
});

app.post('/api/grocery/recipe-batch', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    if (!householdId) return res.status(401).json({ error: 'Authentication required' });
    const { recipeTitle, multiplier, ingredients } = req.body;
    if (!recipeTitle || typeof multiplier !== 'number' || multiplier <= 0) {
      return res.status(400).json({ error: 'recipeTitle and positive multiplier are required' });
    }

    const trimmed = String(recipeTitle).trim();
    const pattern = `for: ${trimmed.toLowerCase()}%`;
    const existing = queryAll<any>(
      'SELECT * FROM grocery_items WHERE householdId = ? AND LOWER(note) LIKE ?',
      [householdId, pattern]
    );

    const newNote = formatRecipeBatchNote(trimmed, multiplier);

    for (const item of existing) {
      let newQty = item.quantity;
      if (Array.isArray(ingredients)) {
        const normItemName = (item.name || '').trim().toLowerCase();
        const match = ingredients.find(
          (ing: any) => ing?.item && (
            ing.item.trim().toLowerCase() === normItemName ||
            normItemName.includes(ing.item.trim().toLowerCase()) ||
            ing.item.toLowerCase().includes(normItemName)
          )
        );
        if (match && match.amount) {
          newQty = scaleAmountString(match.amount, multiplier);
        } else if (item.quantity) {
          const curMult = detectBatchMultiplierFromNote(item.note) || 1;
          if (curMult > 0 && curMult !== multiplier) {
            newQty = scaleAmountString(item.quantity, multiplier / curMult);
          }
        }
      } else if (item.quantity) {
        const curMult = detectBatchMultiplierFromNote(item.note) || 1;
        if (curMult > 0 && curMult !== multiplier) {
          newQty = scaleAmountString(item.quantity, multiplier / curMult);
        }
      }
      execute(
        'UPDATE grocery_items SET quantity = ?, note = ? WHERE id = ? AND householdId = ?',
        [newQty, newNote, item.id, householdId]
      );
    }
    saveDb();
    broadcastGroceryUpdate(householdId, 'recipe_batch', { recipeTitle, multiplier });
    return res.json({ success: true, count: existing.length, multiplier });
  } catch (err: any) {
    console.error('Failed to update recipe batch on grocery items:', err);
    res.status(500).json({ error: err.message || 'Failed to update recipe batch' });
  }
});

app.patch('/api/grocery', (req, res) => {
  const householdId = getHouseholdId(req);
  const { id, checked, name, quantity, unit, note, notes, aisleId, category, storeId, store } = req.body;
  if (!id) return res.status(400).json({ error: 'ID is required' });

  const existing = queryOne<any>('SELECT id FROM grocery_items WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!existing) return res.status(404).json({ error: 'Grocery item not found' });

  if (checked !== undefined) {
    execute('UPDATE grocery_items SET checked = ? WHERE id = ? AND householdId = ?', [checked ? 1 : 0, id, householdId]);
  }
  if (name !== undefined) execute('UPDATE grocery_items SET name = ? WHERE id = ? AND householdId = ?', [name.trim(), id, householdId]);
  if (quantity !== undefined) execute('UPDATE grocery_items SET quantity = ? WHERE id = ? AND householdId = ?', [quantity, id, householdId]);
  if (unit !== undefined) execute('UPDATE grocery_items SET unit = ? WHERE id = ? AND householdId = ?', [unit, id, householdId]);
  const effectiveNote = note !== undefined ? note : notes;
  if (effectiveNote !== undefined) execute('UPDATE grocery_items SET note = ? WHERE id = ? AND householdId = ?', [effectiveNote, id, householdId]);
  if (category !== undefined) execute('UPDATE grocery_items SET category = ? WHERE id = ? AND householdId = ?', [category, id, householdId]);
  if (aisleId !== undefined) execute('UPDATE grocery_items SET aisleId = ? WHERE id = ? AND householdId = ?', [aisleId, id, householdId]);
  if (storeId !== undefined) execute('UPDATE grocery_items SET storeId = ? WHERE id = ? AND householdId = ?', [storeId || null, id, householdId]);
  if (store !== undefined) execute('UPDATE grocery_items SET store = ? WHERE id = ? AND householdId = ?', [store || null, id, householdId]);
  saveDb();

  const updated = queryOne<any>('SELECT * FROM grocery_items WHERE id = ? AND householdId = ?', [id, householdId]);

  // If item's store or aisle/category was updated, update household preference (ONLY for grocery list items)
  if ((aisleId !== undefined || category !== undefined || storeId !== undefined || store !== undefined) && updated && (!updated.listId || updated.listId === 'grocery')) {
    if (aisleId === null || aisleId === '' || category === 'Other' || category === 'Uncategorized') {
      deleteCategoryPreference(householdId, updated.name);
    } else if (updated.aisleId) {
      saveCategoryPreference(householdId, updated.name, updated.aisleId, updated.category || 'Other', updated.storeId || null, updated.store || null);
    }
    if (storeId !== undefined || store !== undefined) {
      saveStorePreference(householdId, updated.name, updated.storeId || null, updated.store || null);
    }
    recordGroceryHistoryItem(householdId, updated.name, updated.aisleId, updated.category || 'Other', 'grocery', updated.storeId || null, updated.store || null);
  }

  if (checked === true && updated) {
    const actor = getAuthUser(req);
    sendPushNotificationToHousehold(
      householdId,
      {
        title: '🛒 Item Checked Off',
        body: `${updated.name || name} was checked off${actor ? ` by ${actor.name}` : ''}`,
        url: '/grocery',
      },
      {
        category: 'grocery_completed',
        actorUserId: actor?.id,
      }
    );
  }

  broadcastGroceryUpdate(householdId, 'item_updated', { id, checked });

  res.json(updated ? { ...updated, checked: Boolean(updated.checked) } : {});
});

app.delete('/api/grocery', (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  const clearChecked = req.query.clearChecked as string;
  const listId = req.query.listId as string;

  if (clearChecked === 'true') {
    if (listId) {
      execute('DELETE FROM grocery_items WHERE householdId = ? AND listId = ? AND checked = 1', [householdId, listId]);
    } else {
      execute('DELETE FROM grocery_items WHERE householdId = ? AND listId IS NULL AND checked = 1', [householdId]);
    }
    broadcastGroceryUpdate(householdId, 'clear_checked');
    return res.json({ success: true });
  }

  const recipeTitle = req.query.recipeTitle as string;

  if (recipeTitle) {
    const trimmed = recipeTitle.trim();
    const pattern = `for: ${trimmed.toLowerCase()}%`;
    execute(
      'DELETE FROM grocery_items WHERE householdId = ? AND (LOWER(note) = ? OR LOWER(note) LIKE ?)',
      [householdId, `for: ${trimmed.toLowerCase()}`, pattern]
    );
    saveDb();
    broadcastGroceryUpdate(householdId, 'recipe_removed');
    return res.json({ success: true });
  }

  if (id) {
    execute('DELETE FROM grocery_items WHERE id = ? AND householdId = ?', [id, householdId]);
    broadcastGroceryUpdate(householdId, 'item_deleted', { id });
    return res.json({ success: true });
  }

  if (listId) {
    execute('DELETE FROM custom_lists WHERE id = ? AND householdId = ?', [listId, householdId]);
    execute('DELETE FROM grocery_items WHERE listId = ? AND householdId = ?', [listId, householdId]);
    execute('DELETE FROM aisles WHERE listId = ? AND householdId = ?', [listId, householdId]);
    saveDb();
    broadcastGroceryUpdate(householdId, 'list_deleted', { listId });
    return res.json({ success: true });
  }

  res.status(400).json({ error: 'Invalid delete parameters' });
});

// 2b. Grocery Stores API
app.get('/api/grocery/stores', (req, res) => {
  const householdId = getHouseholdId(req);
  const stores = queryAll(
    'SELECT * FROM grocery_stores WHERE householdId = ? ORDER BY orderIndex ASC, createdAt ASC',
    [householdId]
  );
  res.json(stores.map((s: any) => ({ ...s, is_default: Boolean(s.isDefault) })));
});

app.post('/api/grocery/stores', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { name, icon = '🏪', color = '#10b981', isDefault = false, orderIndex = 0 } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Store name is required' });
    }
    const cleanName = name.trim();
    const id = `store_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date().toISOString();

    const existingStores = queryAll<any>('SELECT * FROM grocery_stores WHERE householdId = ?', [householdId]);
    if (existingStores.length === 0 && !isDefault) {
      const defaultId = `store_default_${Date.now()}`;
      execute(
        `INSERT INTO grocery_stores (id, householdId, name, icon, color, isDefault, orderIndex, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [defaultId, householdId, 'Main Store', '🛒', '#10b981', 1, 0, now]
      );
    }

    if (isDefault) {
      execute('UPDATE grocery_stores SET isDefault = 0 WHERE householdId = ?', [householdId]);
    }

    execute(
      `INSERT INTO grocery_stores (id, householdId, name, icon, color, isDefault, orderIndex, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(householdId, name) DO UPDATE SET
         icon = excluded.icon,
         color = excluded.color,
         isDefault = excluded.isDefault,
         orderIndex = excluded.orderIndex`,
      [id, householdId, cleanName, icon, color, isDefault ? 1 : 0, orderIndex, now]
    );
    saveDb();

    const saved = queryOne<any>(
      'SELECT * FROM grocery_stores WHERE householdId = ? AND LOWER(name) = LOWER(?)',
      [householdId, cleanName]
    );
    broadcastGroceryUpdate(householdId, 'stores_updated');
    res.json(saved ? { ...saved, is_default: Boolean(saved.isDefault) } : { id, name: cleanName, icon, color });
  } catch (err: any) {
    console.error('Failed to create store:', err);
    res.status(500).json({ error: err.message || 'Failed to create store' });
  }
});

app.patch('/api/grocery/stores/:id', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { id } = req.params;
    const { name, icon, color, isDefault, orderIndex } = req.body;

    const currentStore = queryOne<any>('SELECT * FROM grocery_stores WHERE id = ? AND householdId = ?', [id, householdId]);
    if (!currentStore) {
      return res.status(404).json({ error: 'Store not found' });
    }

    if (name !== undefined) {
      const cleanName = name.trim();
      if (!cleanName) {
        return res.status(400).json({ error: 'Store name cannot be empty' });
      }
      const duplicate = queryOne<any>(
        'SELECT id FROM grocery_stores WHERE householdId = ? AND LOWER(name) = LOWER(?) AND id != ?',
        [householdId, cleanName, id]
      );
      if (duplicate) {
        return res.status(400).json({ error: `A store named "${cleanName}" already exists.` });
      }

      execute('UPDATE grocery_stores SET name = ? WHERE id = ? AND householdId = ?', [cleanName, id, householdId]);
      execute('UPDATE grocery_items SET store = ? WHERE storeId = ? AND householdId = ?', [cleanName, id, householdId]);
      if (currentStore.name && currentStore.name !== cleanName) {
        execute('UPDATE grocery_items SET store = ? WHERE store = ? AND householdId = ?', [cleanName, currentStore.name, householdId]);
        execute('UPDATE grocery_category_preferences SET store = ? WHERE (storeId = ? OR store = ?) AND householdId = ?', [cleanName, id, currentStore.name, householdId]);
        execute('UPDATE grocery_history SET store = ? WHERE (storeId = ? OR store = ?) AND householdId = ?', [cleanName, id, currentStore.name, householdId]);
      }
    }

    if (isDefault) {
      execute('UPDATE grocery_stores SET isDefault = 0 WHERE householdId = ?', [householdId]);
    }

    if (icon !== undefined) execute('UPDATE grocery_stores SET icon = ? WHERE id = ? AND householdId = ?', [icon, id, householdId]);
    if (color !== undefined) execute('UPDATE grocery_stores SET color = ? WHERE id = ? AND householdId = ?', [color, id, householdId]);
    if (isDefault !== undefined) execute('UPDATE grocery_stores SET isDefault = ? WHERE id = ? AND householdId = ?', [isDefault ? 1 : 0, id, householdId]);
    if (orderIndex !== undefined) execute('UPDATE grocery_stores SET orderIndex = ? WHERE id = ? AND householdId = ?', [orderIndex, id, householdId]);
    saveDb();

    const updated = queryOne<any>('SELECT * FROM grocery_stores WHERE id = ? AND householdId = ?', [id, householdId]);
    broadcastGroceryUpdate(householdId, 'stores_updated');
    res.json(updated ? { ...updated, is_default: Boolean(updated.isDefault) } : {});
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to update store' });
  }
});

app.delete('/api/grocery/stores/:id', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { id } = req.params;

    // Reset any grocery items assigned to this store
    execute('UPDATE grocery_items SET storeId = NULL, store = NULL WHERE storeId = ? AND householdId = ?', [id, householdId]);
    // Reset preferences assigned to this store
    execute('UPDATE grocery_category_preferences SET storeId = NULL, store = NULL WHERE storeId = ? AND householdId = ?', [id, householdId]);
    // Delete store
    execute('DELETE FROM grocery_stores WHERE id = ? AND householdId = ?', [id, householdId]);
    saveDb();

    broadcastGroceryUpdate(householdId, 'stores_updated');
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to delete store' });
  }
});

// 3. Aisle Order & Custom Aisles API
app.get('/api/grocery/aisles', (req, res) => {
  const householdId = getHouseholdId(req);
  const listId = req.query.listId as string;
  const targetList = listId || 'grocery';
  const aisles = targetList === 'grocery'
    ? queryAll('SELECT * FROM aisles WHERE householdId = ? AND (listId = ? OR listId IS NULL) ORDER BY orderIndex ASC', [householdId, 'grocery'])
    : queryAll('SELECT * FROM aisles WHERE householdId = ? AND listId = ? ORDER BY orderIndex ASC', [householdId, targetList]);
  res.json(aisles);
});

app.post('/api/grocery/aisles', (req, res) => {
  const householdId = getHouseholdId(req);
  const { name, icon, listId } = req.body;
  if (!name) return res.status(400).json({ error: 'Aisle name is required' });

  const targetList = listId || 'grocery';
  const id = `a_${Date.now()}`;
  const max = queryOne<{ maxIdx: number }>(
    'SELECT MAX(orderIndex) as maxIdx FROM aisles WHERE householdId = ? AND (listId = ? OR (? = \'grocery\' AND (listId IS NULL OR listId = \'grocery\')))',
    [householdId, targetList, targetList]
  );
  const orderIndex = (max?.maxIdx ?? -1) + 1;

  execute('INSERT INTO aisles (id, name, icon, orderIndex, householdId, listId) VALUES (?, ?, ?, ?, ?, ?)', [
    id,
    name,
    icon || (targetList === 'grocery' ? '🛒' : '📁'),
    orderIndex,
    householdId,
    targetList,
  ]);
  saveDb();
  broadcastGroceryUpdate(householdId, 'aisles_updated');
  res.json({ id, name, icon: icon || (targetList === 'grocery' ? '🛒' : '📁'), orderIndex, householdId, listId: targetList });
});

app.put('/api/grocery/aisles', (req, res) => {
  const householdId = getHouseholdId(req);
  const { aisleOrders } = req.body;
  if (Array.isArray(aisleOrders)) {
    for (const item of aisleOrders) {
      execute('UPDATE aisles SET orderIndex = ? WHERE id = ? AND householdId = ?', [item.orderIndex, item.id, householdId]);
    }
  }
  saveDb();
  broadcastGroceryUpdate(householdId, 'aisles_updated');
  res.json({ success: true });
});

app.delete('/api/grocery/aisles', (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  if (!id) return res.status(400).json({ error: 'Aisle id is required' });

  // Delete aisle
  execute('DELETE FROM aisles WHERE id = ? AND householdId = ?', [id, householdId]);

  // Clean up any preferences pointing to this aisle
  execute('DELETE FROM grocery_category_preferences WHERE householdId = ? AND aisleId = ?', [householdId, id]);

  // Reset any grocery items in this aisle to unassigned/Other
  execute("UPDATE grocery_items SET aisleId = NULL, category = 'Other' WHERE householdId = ? AND aisleId = ?", [householdId, id]);
  saveDb();

  broadcastGroceryUpdate(householdId, 'aisles_updated');
  res.json({ success: true });
});

// 4. Recipes API
app.get('/api/recipes', (req, res) => {
  const householdId = getHouseholdId(req);
  const recipes = queryAll('SELECT * FROM recipes WHERE householdId = ? ORDER BY createdAt DESC', [householdId]);
  res.json(recipes);
});

app.post('/api/recipes', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { title, description, imageUrl, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, category } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Recipe title is required' });
    }
    const id = `r_${Date.now()}`;
    const now = new Date().toISOString();
    const tagStr = Array.isArray(tags) ? tags.join(', ') : (tags || '');
    execute(
      `INSERT INTO recipes (id, title, description, imageUrl, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, category, householdId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        title.trim(),
        description?.trim() || null,
        imageUrl || null,
        prepTime ? String(prepTime) : null,
        cookTime ? String(cookTime) : null,
        servings ? String(servings) : null,
        sourceUrl || null,
        typeof ingredients === 'string' ? ingredients : JSON.stringify(ingredients || []),
        typeof instructions === 'string' ? instructions : JSON.stringify(instructions || []),
        tagStr,
        category?.trim() || null,
        householdId,
        now,
      ]
    );
    saveDb();
    const saved = queryOne('SELECT * FROM recipes WHERE id = ?', [id]);
    res.json(saved);
  } catch (err: any) {
    console.error('Create recipe error:', err);
    res.status(500).json({ error: err.message || 'Failed to create recipe' });
  }
});

app.post('/api/recipes/generate-from-prompt', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { prompt, iteration, previousTitles, apiKey } = req.body;
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Recipe prompt is required' });
    }

    const recipe = await generateRecipeFromPrompt({
      prompt: prompt.trim(),
      iteration: typeof iteration === 'number' ? iteration : 1,
      previousTitles: Array.isArray(previousTitles) ? previousTitles : [],
      householdId,
      geminiApiKey: apiKey,
    });

    res.json({ success: true, recipe });
  } catch (err: any) {
    console.error('Generate recipe from prompt error:', err);
    res.status(500).json({ error: err.message || 'Failed to generate recipe from prompt' });
  }
});

app.post('/api/recipes/substitutions', async (req, res) => {
  try {
    const { ingredient, amount, unit, recipeTitle, apiKey } = req.body;
    if (!ingredient || !ingredient.trim()) {
      return res.status(400).json({ error: 'Ingredient is required' });
    }
    const substitutions = await getMergedSubstitutions(
      ingredient.trim(),
      amount ? String(amount).trim() : undefined,
      unit ? String(unit).trim() : undefined,
      recipeTitle ? String(recipeTitle).trim() : undefined,
      apiKey
    );
    res.json({ substitutions });
  } catch (err: any) {
    console.error('Substitutions error:', err);
    const fallback = getServerCuratedSubstitutions(req.body.ingredient, req.body.amount, req.body.unit);
    res.json({ substitutions: fallback });
  }
});

app.post('/api/recipes/import', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { url, html, rawText, apiKey } = req.body;
    if (!url && !html && !rawText) {
      return res.status(400).json({ error: 'URL, HTML, or recipe text is required.' });
    }

    let parsed: any;
    let finalSourceUrl = url ? url.trim() : '';
    if (finalSourceUrl && !finalSourceUrl.startsWith('http')) {
      finalSourceUrl = `https://${finalSourceUrl}`;
    }

    if (html || rawText) {
      const content = html || `<html><body><pre>${rawText}</pre></body></html>`;
      parsed = await parseRecipeFromHtml(content, finalSourceUrl, apiKey);
    } else {
      parsed = await parseRecipeFromUrl(finalSourceUrl, apiKey);
    }

    const id = `r_${Date.now()}`;
    const now = new Date().toISOString();

    execute(
      `INSERT INTO recipes (id, title, description, imageUrl, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, householdId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        parsed.title,
        parsed.description || null,
        parsed.imageUrl || null,
        parsed.prepTime || null,
        parsed.cookTime || null,
        parsed.servings || null,
        parsed.sourceUrl || finalSourceUrl || null,
        JSON.stringify(parsed.ingredients),
        JSON.stringify(parsed.instructions),
        (parsed.tags || []).join(', '),
        householdId,
        now,
      ]
    );

    const saved = queryOne('SELECT * FROM recipes WHERE id = ?', [id]);
    res.json({ success: true, recipe: saved });
  } catch (err: any) {
    console.error('Import error:', err);
    res.status(500).json({ error: err.message || 'Failed to import recipe' });
  }
});

// Import recipe from multiple photos / images using Gemini Vision
app.post('/api/recipes/import-images', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { images, coverImageIndex, apiKey } = req.body;
    if (!images || !Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: 'At least one recipe image is required.' });
    }

    const parsed = await parseRecipeFromImages(images, apiKey);

    // Determine the cover photo:
    // 1. User manual selection (coverImageIndex)
    // 2. Gemini's detected dish photo (parsed.dishPhotoIndex)
    // 3. Fallback to first uploaded photo
    let chosenCoverImage: string | null = null;
    let chosenMime: string = 'image/jpeg';
    if (typeof coverImageIndex === 'number' && coverImageIndex >= 0 && coverImageIndex < images.length) {
      chosenCoverImage = images[coverImageIndex].base64;
      chosenMime = images[coverImageIndex].mimeType || 'image/jpeg';
    } else if (typeof parsed.dishPhotoIndex === 'number' && parsed.dishPhotoIndex >= 0 && parsed.dishPhotoIndex < images.length) {
      chosenCoverImage = images[parsed.dishPhotoIndex].base64;
      chosenMime = images[parsed.dishPhotoIndex].mimeType || 'image/jpeg';
    } else if (images[0]?.base64) {
      chosenCoverImage = images[0].base64;
      chosenMime = images[0].mimeType || 'image/jpeg';
    }

    if (chosenCoverImage && !chosenCoverImage.startsWith('http') && !chosenCoverImage.startsWith('data:')) {
      chosenCoverImage = `data:${chosenMime};base64,${chosenCoverImage}`;
    }

    const id = `r_${Date.now()}`;
    const now = new Date().toISOString();

    execute(
      `INSERT INTO recipes (id, title, description, imageUrl, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, householdId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        parsed.title,
        parsed.description || null,
        chosenCoverImage,
        parsed.prepTime || null,
        parsed.cookTime || null,
        parsed.servings || null,
        'Scanned from Photos',
        JSON.stringify(parsed.ingredients),
        JSON.stringify(parsed.instructions),
        (parsed.tags || ['Scanned']).join(', '),
        householdId,
        now,
      ]
    );

    const saved = queryOne('SELECT * FROM recipes WHERE id = ?', [id]);
    res.json({ success: true, recipe: saved, detectedDishIndex: parsed.dishPhotoIndex });
  } catch (err: any) {
    console.error('Import images error:', err);
    let errorMsg = err.message || 'Failed to scan recipe from photos';
    if (/recitation|copyright/i.test(errorMsg)) {
      errorMsg = 'Automated text filter flagged this printed cookbook page. Try snapping the photo closer to the ingredients and steps (without the publisher/book title header), or paste the text directly.';
    }
    res.status(500).json({ error: errorMsg });
  }
});

app.delete('/api/recipes', (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  if (id) {
    execute('DELETE FROM recipes WHERE id = ? AND householdId = ?', [id, householdId]);
    saveDb();
  }
  res.json({ success: true });
});

app.patch('/api/recipes', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { id, title, description, prepTime, cookTime, servings, sourceUrl, ingredients, instructions, tags, imageUrl, category } = req.body;
    if (!id) return res.status(400).json({ error: 'Recipe ID is required' });

    const existing = queryOne('SELECT * FROM recipes WHERE id = ? AND householdId = ?', [id, householdId]);
    if (!existing) return res.status(404).json({ error: 'Recipe not found' });

    if (title !== undefined) execute('UPDATE recipes SET title = ? WHERE id = ? AND householdId = ?', [title.trim(), id, householdId]);
    if (description !== undefined) execute('UPDATE recipes SET description = ? WHERE id = ? AND householdId = ?', [description?.trim() || null, id, householdId]);
    if (prepTime !== undefined) execute('UPDATE recipes SET prepTime = ? WHERE id = ? AND householdId = ?', [prepTime ? String(prepTime) : null, id, householdId]);
    if (cookTime !== undefined) execute('UPDATE recipes SET cookTime = ? WHERE id = ? AND householdId = ?', [cookTime ? String(cookTime) : null, id, householdId]);
    if (servings !== undefined) execute('UPDATE recipes SET servings = ? WHERE id = ? AND householdId = ?', [servings ? String(servings) : null, id, householdId]);
    if (sourceUrl !== undefined) execute('UPDATE recipes SET sourceUrl = ? WHERE id = ? AND householdId = ?', [sourceUrl || null, id, householdId]);
    if (imageUrl !== undefined) execute('UPDATE recipes SET imageUrl = ? WHERE id = ? AND householdId = ?', [imageUrl || null, id, householdId]);
    if (ingredients !== undefined) execute('UPDATE recipes SET ingredients = ? WHERE id = ? AND householdId = ?', [typeof ingredients === 'string' ? ingredients : JSON.stringify(ingredients), id, householdId]);
    if (instructions !== undefined) execute('UPDATE recipes SET instructions = ? WHERE id = ? AND householdId = ?', [typeof instructions === 'string' ? instructions : JSON.stringify(instructions), id, householdId]);
    if (tags !== undefined) {
      const tagStr = Array.isArray(tags) ? tags.join(', ') : tags;
      execute('UPDATE recipes SET tags = ? WHERE id = ? AND householdId = ?', [tagStr, id, householdId]);
    }
    if (category !== undefined) {
      execute('UPDATE recipes SET category = ? WHERE id = ? AND householdId = ?', [category ? String(category).trim() : null, id, householdId]);
    }
    saveDb();

    const updated = queryOne('SELECT * FROM recipes WHERE id = ? AND householdId = ?', [id, householdId]);
    res.json(updated);
  } catch (err: any) {
    console.error('Update recipe error:', err);
    res.status(500).json({ error: err.message || 'Failed to update recipe' });
  }
});

// Endpoint: Regenerate recipe photo using Google Imagen 3 or free high-res photo search
app.post('/api/recipes/:id/regenerate-image', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { id } = req.params;

    const recipe = queryOne<{
      id: string;
      title: string;
      description: string | null;
      ingredients: string | null;
      tags: string | null;
      imageUrl?: string | null;
    }>('SELECT id, title, description, ingredients, tags, imageUrl FROM recipes WHERE id = ? AND householdId = ?', [
      id,
      householdId,
    ]);

    if (!recipe) {
      return res.status(404).json({ error: 'Recipe not found' });
    }

    let parsedIngredients = [];
    try {
      if (recipe.ingredients) parsedIngredients = JSON.parse(recipe.ingredients);
    } catch {}

    const { mode, customApiKey, customUrl, currentImageUrl, seenImageUrls } = req.body;
    const apiKey = customApiKey || process.env.GEMINI_API_KEY;

    let newImageUrl: string;

    if (customUrl && typeof customUrl === 'string' && customUrl.startsWith('http')) {
      newImageUrl = customUrl.trim();
    } else if (mode === 'imagen') {
      if (!apiKey) {
        return res.status(400).json({ error: 'Assistant API key is required for dish image generation.' });
      }
      newImageUrl = await generateRecipeImageWithImagen(
        {
          title: recipe.title,
          description: recipe.description || '',
          ingredients: parsedIngredients,
        },
        apiKey
      );
    } else {
      const tagList = (recipe.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
      const used = new Set<string>();
      if (Array.isArray(seenImageUrls)) {
        for (const u of seenImageUrls) {
          if (typeof u === 'string' && u.trim()) used.add(u.trim());
        }
      }
      if (currentImageUrl) used.add(currentImageUrl.trim());
      if (recipe.imageUrl) used.add(recipe.imageUrl.trim());

      const topIngredients = parsedIngredients
        .slice(0, 4)
        .map((i: any) => (typeof i === 'string' ? i : i.item || i.name))
        .filter(Boolean);
      const synthesizedQuery =
        topIngredients.length > 0 ? `${recipe.title} with ${topIngredients.join(' ')}` : undefined;

      newImageUrl = await findAccurateRecipePhoto(
        recipe.title,
        recipe.description || '',
        tagList,
        synthesizedQuery,
        used,
        parsedIngredients
      );
    }

    execute('UPDATE recipes SET imageUrl = ? WHERE id = ? AND householdId = ?', [
      newImageUrl,
      id,
      householdId,
    ]);
    saveDb();

    return res.json({ success: true, imageUrl: newImageUrl });
  } catch (err: any) {
    console.error('Regenerate image error:', err);
    return res.status(500).json({ error: err.message || 'Failed to regenerate image' });
  }
});

// 5. Meal Planner API
app.get('/api/meal-planner', (req, res) => {
  const householdId = getHouseholdId(req);
  const meals = queryAll('SELECT * FROM meal_plans WHERE householdId = ? ORDER BY date ASC', [householdId]);
  res.json(meals);
});

app.post('/api/meal-planner', (req, res) => {
  const householdId = getHouseholdId(req);
  const actor = getAuthUser(req);
  const { action, date, mealType, title, notes, recipeId, ingredients, addedById } = req.body;
  const validAddedBy = sanitizeHouseholdMemberId(householdId, addedById) || actor?.id || null;

  // Export ingredients to grocery
  if (action === 'export_ingredients' && Array.isArray(ingredients)) {
    const aisles = queryAll<{ id: string; name: string }>('SELECT id, name FROM aisles WHERE householdId = ?', [householdId]);
    const now = new Date().toISOString();

    for (const ing of ingredients) {
      const name = typeof ing === 'string' ? ing : ing.item;
      const cat = typeof ing === 'object' && ing.category ? ing.category : undefined;
      if (!name) continue;

      const resolved = resolveAisleForGroceryItem(householdId, name, aisles, cat);
      const gId = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      execute(
        `INSERT INTO grocery_items (id, name, category, aisleId, quantity, checked, householdId, addedById, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [gId, name, resolved.category, resolved.aisleId, '1', 0, householdId, validAddedBy, now]
      );
    }
    return res.json({ success: true });
  }

  if (!date || !mealType || !title) {
    return res.status(400).json({ error: 'Date, mealType, and title are required' });
  }

  const id = `m_${householdId}_${date}_${mealType}`;
  execute(
    `INSERT OR REPLACE INTO meal_plans (id, date, mealType, title, notes, recipeId, householdId)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, date, mealType, title, notes || null, recipeId || null, householdId]
  );

  sendPushNotificationToHousehold(
    householdId,
    {
      title: `🍳 Planned: ${title}`,
      body: `Scheduled for ${date} (${mealType})`,
      url: '/meal-planner',
    },
    {
      category: 'meal_plans',
      actorUserId: actor?.id,
    }
  );

  const saved = queryOne('SELECT * FROM meal_plans WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json(saved);
});

app.delete('/api/meal-planner', (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  if (id) execute('DELETE FROM meal_plans WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json({ success: true });
});

// 5b. Weekly Meals & Cooking Log API
app.get('/api/meals/week', (req, res) => {
  const householdId = getHouseholdId(req);
  const weekStartDate = req.query.weekStartDate as string;

  const meals = weekStartDate
    ? queryAll('SELECT * FROM weekly_meals WHERE householdId = ? AND weekStartDate = ? ORDER BY isMade ASC, createdAt DESC', [householdId, weekStartDate])
    : queryAll('SELECT * FROM weekly_meals WHERE householdId = ? ORDER BY isMade ASC, createdAt DESC', [householdId]);

  res.json(meals.map((m: any) => ({ ...m, isMade: Boolean(m.isMade) })));
});

app.post('/api/meals/week', (req, res) => {
  const householdId = getHouseholdId(req);
  const { title, recipeId, notes, weekStartDate, scheduledDate, calendarEventId } = req.body;

  if (!title) {
    return res.status(400).json({ error: 'Title is required' });
  }

  // If recipeId is provided and already unmade in shopped list, reuse it
  if (recipeId) {
    const existing = queryOne<{ id: string }>(
      'SELECT id FROM weekly_meals WHERE householdId = ? AND recipeId = ? AND isMade = 0',
      [householdId, recipeId]
    );
    if (existing) {
      if (scheduledDate !== undefined || calendarEventId !== undefined) {
        execute(
          'UPDATE weekly_meals SET scheduledDate = ?, calendarEventId = ? WHERE id = ? AND householdId = ?',
          [scheduledDate || null, calendarEventId || null, existing.id, householdId]
        );
      }
      const current = queryOne('SELECT * FROM weekly_meals WHERE id = ? AND householdId = ?', [existing.id, householdId]);
      return res.json(current ? { ...current, isMade: Boolean(current.isMade) } : { id: existing.id, title });
    }
  }

  const id = `wm_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();
  const weekStart = weekStartDate || now.split('T')[0];

  execute(
    `INSERT INTO weekly_meals (id, title, recipeId, notes, isMade, madeDate, scheduledDate, calendarEventId, weekStartDate, householdId, createdAt)
     VALUES (?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)`,
    [id, title, recipeId || null, notes || null, scheduledDate || null, calendarEventId || null, weekStart, householdId, now]
  );

  const actor = getAuthUser(req);
  sendPushNotificationToHousehold(
    householdId,
    {
      title: '🍳 Planned Dinner Added',
      body: `${title}${actor ? ` (by ${actor.name})` : ''}`,
      url: '/meal-planner',
    },
    {
      category: 'meal_plans',
      actorUserId: actor?.id,
    }
  );

  const saved = queryOne('SELECT * FROM weekly_meals WHERE id = ?', [id]);
  res.json(saved ? { ...saved, isMade: Boolean(saved.isMade) } : { id, title });
});

async function removeMealCalendarEvents(
  householdId: string,
  weeklyMealId?: string,
  title?: string,
  date?: string,
  calendarEventId?: string
) {
  try {
    const eventsToDelete: Array<{ id: string }> = [];

    // 1. By calendarEventId if known
    if (calendarEventId) {
      const ev = queryOne<{ id: string }>(
        'SELECT id FROM calendar_events WHERE id = ? AND householdId = ?',
        [calendarEventId, householdId]
      );
      if (ev) eventsToDelete.push(ev);
    }

    // 2. By title and date (handles raw title, emoji-prefixed title, or fuzzy match)
    if (title && date) {
      const cleanTitle = title.replace(/^[🍽️🍳🥘🥗🍲🍝🍕🍔🥪\s]+/, '').trim();
      const matched = queryAll<{ id: string }>(
        `SELECT id FROM calendar_events 
         WHERE householdId = ? 
           AND date = ? 
           AND (
             title = ? 
             OR title = ? 
             OR title = ? 
             OR LOWER(title) = LOWER(?)
             OR LOWER(title) LIKE LOWER(?)
           )`,
        [
          householdId,
          date,
          title,
          `🍽️ ${title}`,
          `🍽️ ${cleanTitle}`,
          cleanTitle,
          `%${cleanTitle}%`,
        ]
      );
      for (const m of matched) {
        if (!eventsToDelete.some((e) => e.id === m.id)) {
          eventsToDelete.push(m);
        }
      }
    }

    for (const ev of eventsToDelete) {
      try {
        await deleteEventFromGoogleCalendar(ev.id, householdId);
      } catch (gcalErr) {
        console.warn('Failed to delete meal event from Google Calendar:', gcalErr);
      }
      execute('DELETE FROM calendar_events WHERE id = ? AND householdId = ?', [ev.id, householdId]);
    }

    if (eventsToDelete.length > 0) {
      saveDb();
    }
  } catch (err) {
    console.error('Error removing meal calendar events:', err);
  }
}

app.patch('/api/meals/week', async (req, res) => {
  const { id, isMade, madeDate, title, notes, scheduledDate, calendarEventId } = req.body;
  const householdId = getHouseholdId(req);
  if (!id) return res.status(400).json({ error: 'ID is required' });

  const existing = queryOne<any>('SELECT * FROM weekly_meals WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!existing) return res.status(404).json({ error: 'Weekly meal not found' });

  if (isMade !== undefined) {
    execute('UPDATE weekly_meals SET isMade = ?, madeDate = ? WHERE id = ? AND householdId = ?', [
      isMade ? 1 : 0,
      isMade ? (madeDate || new Date().toISOString().split('T')[0]) : null,
      id,
      householdId,
    ]);
  }
  if (title !== undefined) execute('UPDATE weekly_meals SET title = ? WHERE id = ? AND householdId = ?', [title, id, householdId]);
  if (notes !== undefined) execute('UPDATE weekly_meals SET notes = ? WHERE id = ? AND householdId = ?', [notes, id, householdId]);
  if (calendarEventId !== undefined) {
    execute('UPDATE weekly_meals SET calendarEventId = ? WHERE id = ? AND householdId = ?', [calendarEventId || null, id, householdId]);
  }
  if (scheduledDate !== undefined) {
    execute('UPDATE weekly_meals SET scheduledDate = ? WHERE id = ? AND householdId = ?', [scheduledDate || null, id, householdId]);
    if (!scheduledDate && calendarEventId === undefined) {
      execute('UPDATE weekly_meals SET calendarEventId = NULL WHERE id = ? AND householdId = ?', [id, householdId]);
    }

    // If scheduledDate was cleared (unscheduled) or changed to a different date:
    if (existing.scheduledDate && (!scheduledDate || scheduledDate !== existing.scheduledDate)) {
      await removeMealCalendarEvents(householdId, existing.id, existing.title, existing.scheduledDate, existing.calendarEventId);
    }
  }

  saveDb();
  const updated = queryOne('SELECT * FROM weekly_meals WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json(updated ? { ...updated, isMade: Boolean(updated.isMade) } : {});
});

app.delete('/api/meals/week', async (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  if (id) {
    const existing = queryOne<any>('SELECT * FROM weekly_meals WHERE id = ? AND householdId = ?', [id, householdId]);
    if (existing && existing.scheduledDate) {
      await removeMealCalendarEvents(householdId, existing.id, existing.title, existing.scheduledDate, existing.calendarEventId);
    }
    execute('DELETE FROM weekly_meals WHERE id = ? AND householdId = ?', [id, householdId]);
    saveDb();
  }
  res.json({ success: true });
});

app.get('/api/meals/log', (req, res) => {
  const householdId = getHouseholdId(req);
  const logs = queryAll(
    'SELECT * FROM meal_logs WHERE householdId = ? ORDER BY date DESC, createdAt DESC',
    [householdId]
  );
  res.json(logs);
});

app.post('/api/meals/log', (req, res) => {
  const householdId = getHouseholdId(req);
  const { title, recipeId, date, notes, cookedByUserId, weeklyMealId } = req.body;

  if (!title) {
    return res.status(400).json({ error: 'Title is required' });
  }

  const id = `ml_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();
  const logDate = date || now.split('T')[0];
  const validCookedByUserId = cookedByUserId ? sanitizeHouseholdMemberId(householdId, cookedByUserId) : null;

  execute(
    `INSERT INTO meal_logs (id, title, recipeId, date, notes, cookedByUserId, householdId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, title, recipeId || null, logDate, notes || null, validCookedByUserId, householdId, now]
  );

  // If linked to a weekly meal, remove that meal from the weekly meals list
  if (weeklyMealId) {
    execute('DELETE FROM weekly_meals WHERE id = ? AND householdId = ?', [weeklyMealId, householdId]);
  } else if (recipeId) {
    execute('DELETE FROM weekly_meals WHERE householdId = ? AND recipeId = ?', [
      householdId,
      recipeId,
    ]);
  } else if (title) {
    execute('DELETE FROM weekly_meals WHERE householdId = ? AND LOWER(title) = LOWER(?)', [
      householdId,
      title.trim(),
    ]);
  }

  const saved = queryOne('SELECT * FROM meal_logs WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json(saved);
});

app.patch('/api/meals/log', (req, res) => {
  const householdId = getHouseholdId(req);
  const { id, title, recipeId, date, notes, cookedByUserId } = req.body;
  if (!id) return res.status(400).json({ error: 'ID is required' });

  const existing = queryOne('SELECT * FROM meal_logs WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!existing) return res.status(404).json({ error: 'Meal log not found' });

  if (title !== undefined) execute('UPDATE meal_logs SET title = ? WHERE id = ? AND householdId = ?', [title.trim(), id, householdId]);
  if (recipeId !== undefined) execute('UPDATE meal_logs SET recipeId = ? WHERE id = ? AND householdId = ?', [recipeId || null, id, householdId]);
  if (date !== undefined) execute('UPDATE meal_logs SET date = ? WHERE id = ? AND householdId = ?', [date, id, householdId]);
  if (notes !== undefined) execute('UPDATE meal_logs SET notes = ? WHERE id = ? AND householdId = ?', [notes ? notes.trim() : null, id, householdId]);
  if (cookedByUserId !== undefined) {
    const validCookedByUserId = cookedByUserId ? sanitizeHouseholdMemberId(householdId, cookedByUserId) : null;
    execute('UPDATE meal_logs SET cookedByUserId = ? WHERE id = ? AND householdId = ?', [validCookedByUserId, id, householdId]);
  }

  saveDb();
  const updated = queryOne('SELECT * FROM meal_logs WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json(updated);
});

app.delete('/api/meals/log', (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  if (id) execute('DELETE FROM meal_logs WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json({ success: true });
});

// 5b. Pantry & Inventory API
app.get('/api/inventory', (req, res) => {
  const householdId = getHouseholdId(req);
  const location = req.query.location as string;
  const filter = req.query.filter as string; // 'all' | 'expiring_soon' | 'expired' | 'staples'
  const search = ((req.query.search as string) || '').toLowerCase().trim();

  let sql = 'SELECT * FROM inventory_items WHERE householdId = ?';
  const params: any[] = [householdId];

  if (location && ['fridge', 'freezer', 'pantry'].includes(location)) {
    sql += ' AND location = ?';
    params.push(location);
  }

  if (filter === 'staples') {
    sql += ' AND isStock = 1';
  }

  sql += ' ORDER BY createdAt DESC';

  const rows = queryAll<any>(sql, params);

  let items = rows.map((item) => {
    const daysUntilExpiry = getDaysUntilExpiry(item.expiresAt);
    const freshness = getFreshnessStatus(item.expiresAt);
    return {
      ...item,
      isStock: Boolean(item.isStock),
      daysUntilExpiry,
      freshness,
    };
  });

  if (filter === 'expiring_soon') {
    items = items.filter((i) => i.freshness === 'expiring_soon');
  } else if (filter === 'expired') {
    items = items.filter((i) => i.freshness === 'expired');
  }

  if (search) {
    items = items.filter(
      (i) =>
        i.name.toLowerCase().includes(search) ||
        (i.category && i.category.toLowerCase().includes(search)) ||
        (i.location && i.location.toLowerCase().includes(search)) ||
        (i.unit && i.unit.toLowerCase().includes(search))
    );
  }

  // Prioritize expired and expiring_soon first
  const freshnessPriority: Record<string, number> = {
    expired: 0,
    expiring_soon: 1,
    fresh: 2,
  };
  items.sort((a, b) => {
    const diff = freshnessPriority[a.freshness] - freshnessPriority[b.freshness];
    if (diff !== 0) return diff;
    return (a.daysUntilExpiry ?? 999) - (b.daysUntilExpiry ?? 999);
  });

  res.json(items);
});

app.get('/api/inventory/categories', (req, res) => {
  const householdId = getHouseholdId(req);
  try {
    const customCats = queryAll<{ id: string; householdId: string; name: string; icon: string; createdAt: string }>(
      'SELECT * FROM pantry_categories WHERE householdId = ? ORDER BY createdAt ASC',
      [householdId]
    );
    res.json({
      customCategories: customCats,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to fetch pantry categories' });
  }
});

app.post('/api/inventory/categories', (req, res) => {
  const householdId = getHouseholdId(req);
  const { name, icon = '🏷️' } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Category name is required' });
  }
  const cleanName = name.trim();
  const cleanIcon = (icon && String(icon).trim()) || '🏷️';
  try {
    const existing = queryOne<any>(
      'SELECT * FROM pantry_categories WHERE householdId = ? AND LOWER(name) = LOWER(?)',
      [householdId, cleanName]
    );
    if (existing) {
      if (existing.icon !== cleanIcon) {
        execute('UPDATE pantry_categories SET icon = ? WHERE id = ?', [cleanIcon, existing.id]);
        saveDb();
        existing.icon = cleanIcon;
      }
      return res.json(existing);
    }
    const id = `pcat_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();
    execute(
      'INSERT INTO pantry_categories (id, householdId, name, icon, createdAt) VALUES (?, ?, ?, ?, ?)',
      [id, householdId, cleanName, cleanIcon, now]
    );
    saveDb();
    const created = queryOne<any>('SELECT * FROM pantry_categories WHERE id = ?', [id]);
    res.status(201).json(created);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to create category' });
  }
});

app.delete('/api/inventory/categories/:name', (req, res) => {
  const householdId = getHouseholdId(req);
  const categoryName = decodeURIComponent(req.params.name).trim();
  try {
    execute(
      'DELETE FROM pantry_categories WHERE householdId = ? AND LOWER(name) = LOWER(?)',
      [householdId, categoryName]
    );
    execute(
      `UPDATE inventory_items 
       SET category = CASE 
         WHEN location = 'fridge' THEN 'Fridge'
         WHEN location = 'freezer' THEN 'Freezer'
         ELSE 'Pantry'
       END
       WHERE householdId = ? AND LOWER(category) = LOWER(?)`,
      [householdId, categoryName]
    );
    saveDb();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to delete category' });
  }
});

// Recipe Categories Endpoints
app.get('/api/recipes/categories', (req, res) => {
  const householdId = getHouseholdId(req);
  try {
    const customCats = queryAll<{ id: string; householdId: string; name: string; icon: string; createdAt: string }>(
      'SELECT * FROM recipe_categories WHERE householdId = ? ORDER BY createdAt ASC',
      [householdId]
    );
    res.json({
      customCategories: customCats,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to fetch recipe categories' });
  }
});

app.post('/api/recipes/categories', (req, res) => {
  const householdId = getHouseholdId(req);
  const { name, icon = '🍽️' } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Category name is required' });
  }
  const cleanName = name.trim();
  const cleanIcon = (icon && String(icon).trim()) || '🍽️';
  try {
    const existing = queryOne<any>(
      'SELECT * FROM recipe_categories WHERE householdId = ? AND LOWER(name) = LOWER(?)',
      [householdId, cleanName]
    );
    if (existing) {
      if (existing.icon !== cleanIcon) {
        execute('UPDATE recipe_categories SET icon = ? WHERE id = ?', [cleanIcon, existing.id]);
        saveDb();
        existing.icon = cleanIcon;
      }
      return res.json(existing);
    }
    const id = `rcat_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();
    execute(
      'INSERT INTO recipe_categories (id, householdId, name, icon, createdAt) VALUES (?, ?, ?, ?, ?)',
      [id, householdId, cleanName, cleanIcon, now]
    );
    saveDb();
    const created = queryOne<any>('SELECT * FROM recipe_categories WHERE id = ?', [id]);
    res.status(201).json(created);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to create recipe category' });
  }
});

app.delete('/api/recipes/categories/:name', (req, res) => {
  const householdId = getHouseholdId(req);
  const categoryName = decodeURIComponent(req.params.name).trim();
  try {
    execute(
      'DELETE FROM recipe_categories WHERE householdId = ? AND LOWER(name) = LOWER(?)',
      [householdId, categoryName]
    );
    execute(
      `UPDATE recipes 
       SET category = NULL
       WHERE householdId = ? AND LOWER(category) = LOWER(?)`,
      [householdId, categoryName]
    );
    saveDb();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to delete recipe category' });
  }
});

app.post('/api/inventory', (req, res) => {
  const householdId = getHouseholdId(req);
  const {
    name,
    barcode,
    category = 'Pantry',
    location = 'pantry',
    quantity,
    unit,
    imageUrl,
    isStock = false,
    restockCadenceDays,
    expiresAt: customExpiresAt,
  } = req.body;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Item name is required' });
  }

  const now = new Date().toISOString();
  let cleanName = name.trim();
  const cleanBarcode = barcode ? String(barcode).trim() : null;
  let cleanQuantity = quantity ? String(quantity).trim() : null;
  let cleanUnit = unit ? String(unit).trim() : null;

  // Smart natural language fallback: e.g. "16oz can of tomato sauce and I have 12 of them"
  if (!cleanUnit) {
    const smart = parsePantryInput(cleanName);
    if (smart) {
      cleanName = smart.name;
      if (!cleanQuantity || cleanQuantity === '1') {
        cleanQuantity = smart.quantity || cleanQuantity || '1';
      }
      cleanUnit = smart.unit || cleanUnit;
    }
  }

  // Check if item already exists in this household
  let existing: any = null;
  if (cleanBarcode) {
    existing = queryOne<any>(
      'SELECT * FROM inventory_items WHERE householdId = ? AND barcode = ?',
      [householdId, cleanBarcode]
    );
  }

  if (!existing) {
    // Check exact name match in the same location
    existing = queryOne<any>(
      'SELECT * FROM inventory_items WHERE householdId = ? AND LOWER(TRIM(name)) = LOWER(?) AND location = ?',
      [householdId, cleanName, location]
    );
    // If not found in same location, check any location in this household
    if (!existing) {
      existing = queryOne<any>(
        'SELECT * FROM inventory_items WHERE householdId = ? AND LOWER(TRIM(name)) = LOWER(?)',
        [householdId, cleanName]
      );
    }
  }

  if (existing) {
    // Duplicate item found: increment existing quantity
    const newQuantity = addQuantities(existing.quantity, cleanQuantity);
    const calculatedExpiry = calculateExpiryDate(cleanName, existing.category || category, existing.location || location);
    const candidateExpiry = customExpiresAt || calculatedExpiry;
    const finalExpiresAt =
      candidateExpiry && (!existing.expiresAt || new Date(candidateExpiry) > new Date(existing.expiresAt))
        ? candidateExpiry
        : existing.expiresAt;

    execute(
      `UPDATE inventory_items SET
         quantity = ?,
         unit = COALESCE(?, unit),
         expiresAt = ?,
         barcode = COALESCE(barcode, ?),
         imageUrl = COALESCE(?, imageUrl),
         lastRestockedAt = ?,
         updatedAt = ?
       WHERE id = ?`,
      [
        newQuantity,
        cleanUnit || null,
        finalExpiresAt,
        cleanBarcode,
        imageUrl || null,
        now,
        now,
        existing.id,
      ]
    );
    saveDb();

    const updated = queryOne<any>('SELECT * FROM inventory_items WHERE id = ?', [existing.id]);
    return res.json({
      ...updated,
      isDuplicate: true,
      isStock: Boolean(updated.isStock),
      daysUntilExpiry: getDaysUntilExpiry(updated.expiresAt),
      freshness: getFreshnessStatus(updated.expiresAt),
    });
  }

  // Not a duplicate: insert new inventory item
  const id = `inv_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const expiresAt = customExpiresAt || calculateExpiryDate(cleanName, category, location);

  execute(
    `INSERT INTO inventory_items (
      id, householdId, name, barcode, category, location, quantity, unit,
      imageUrl, isStock, restockCadenceDays, lastRestockedAt, expiresAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      householdId,
      cleanName,
      cleanBarcode,
      category,
      location,
      cleanQuantity,
      cleanUnit,
      imageUrl || null,
      isStock ? 1 : 0,
      restockCadenceDays ? parseInt(String(restockCadenceDays), 10) : null,
      isStock ? now : null,
      expiresAt,
      now,
      now,
    ]
  );
  saveDb();

  const saved = queryOne<any>('SELECT * FROM inventory_items WHERE id = ?', [id]);
  if (!saved) return res.status(500).json({ error: 'Failed to create inventory item' });

  res.json({
    ...saved,
    isDuplicate: false,
    isStock: Boolean(saved.isStock),
    daysUntilExpiry: getDaysUntilExpiry(saved.expiresAt),
    freshness: getFreshnessStatus(saved.expiresAt),
  });
});

app.post('/api/inventory/batch', (req, res) => {
  const householdId = getHouseholdId(req);
  const { items } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Items array is required' });
  }

  const now = new Date().toISOString();
  const addedIds: string[] = [];

  for (const it of items) {
    if (!it.name || !it.name.trim()) continue;
    let cleanName = it.name.trim();
    const cleanBarcode = it.barcode ? String(it.barcode).trim() : null;
    const loc = it.location || 'pantry';
    const cat = it.category || 'Pantry';
    let cleanQuantity = it.quantity ? String(it.quantity).trim() : null;
    let cleanUnit = it.unit ? String(it.unit).trim() : null;

    if (!cleanUnit) {
      const smart = parsePantryInput(cleanName);
      if (smart) {
        cleanName = smart.name;
        if (!cleanQuantity || cleanQuantity === '1') {
          cleanQuantity = smart.quantity || cleanQuantity || '1';
        }
        cleanUnit = smart.unit || cleanUnit;
      }
    }

    let existing: any = null;
    if (cleanBarcode) {
      existing = queryOne<any>(
        'SELECT * FROM inventory_items WHERE householdId = ? AND barcode = ?',
        [householdId, cleanBarcode]
      );
    }
    if (!existing) {
      existing = queryOne<any>(
        'SELECT * FROM inventory_items WHERE householdId = ? AND LOWER(TRIM(name)) = LOWER(?) AND location = ?',
        [householdId, cleanName, loc]
      ) || queryOne<any>(
        'SELECT * FROM inventory_items WHERE householdId = ? AND LOWER(TRIM(name)) = LOWER(?)',
        [householdId, cleanName]
      );
    }

    if (existing) {
      const newQuantity = addQuantities(existing.quantity, cleanQuantity);
      const calculatedExpiry = calculateExpiryDate(cleanName, existing.category || cat, existing.location || loc);
      const candidateExpiry = it.expiresAt || calculatedExpiry;
      const finalExpiresAt =
        candidateExpiry && (!existing.expiresAt || new Date(candidateExpiry) > new Date(existing.expiresAt))
          ? candidateExpiry
          : existing.expiresAt;

      execute(
        `UPDATE inventory_items SET
           quantity = ?,
           unit = COALESCE(?, unit),
           expiresAt = ?,
           barcode = COALESCE(barcode, ?),
           imageUrl = COALESCE(?, imageUrl),
           lastRestockedAt = ?,
           updatedAt = ?
         WHERE id = ?`,
        [
          newQuantity,
          cleanUnit || null,
          finalExpiresAt,
          cleanBarcode,
          it.imageUrl || null,
          now,
          now,
          existing.id,
        ]
      );
      addedIds.push(existing.id);
    } else {
      const id = `inv_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const expiresAt = it.expiresAt || calculateExpiryDate(cleanName, cat, loc);
      execute(
        `INSERT INTO inventory_items (
          id, householdId, name, barcode, category, location, quantity, unit,
          imageUrl, isStock, restockCadenceDays, lastRestockedAt, expiresAt, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          householdId,
          cleanName,
          cleanBarcode,
          cat,
          loc,
          cleanQuantity,
          cleanUnit,
          it.imageUrl || null,
          it.isStock ? 1 : 0,
          it.restockCadenceDays ? parseInt(String(it.restockCadenceDays), 10) : null,
          it.isStock ? now : null,
          expiresAt,
          now,
          now,
        ]
      );
      addedIds.push(id);
    }
  }
  saveDb();

  res.json({ success: true, count: addedIds.length });
});

app.patch('/api/inventory/:id', (req, res) => {
  const householdId = getHouseholdId(req);
  const { id } = req.params;
  const existing = queryOne<any>('SELECT * FROM inventory_items WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!existing) return res.status(404).json({ error: 'Item not found' });

  const {
    name,
    category,
    location,
    quantity,
    unit,
    imageUrl,
    isStock,
    restockCadenceDays,
    expiresAt,
    lastRestockedAt,
  } = req.body;

  const now = new Date().toISOString();

  if (name !== undefined) execute('UPDATE inventory_items SET name = ? WHERE id = ? AND householdId = ?', [name.trim(), id, householdId]);
  if (category !== undefined) execute('UPDATE inventory_items SET category = ? WHERE id = ? AND householdId = ?', [category, id, householdId]);
  if (location !== undefined) execute('UPDATE inventory_items SET location = ? WHERE id = ? AND householdId = ?', [location, id, householdId]);
  if (quantity !== undefined) execute('UPDATE inventory_items SET quantity = ? WHERE id = ? AND householdId = ?', [quantity ? String(quantity).trim() : null, id, householdId]);
  if (unit !== undefined) execute('UPDATE inventory_items SET unit = ? WHERE id = ? AND householdId = ?', [unit ? String(unit).trim() : null, id, householdId]);
  if (imageUrl !== undefined) execute('UPDATE inventory_items SET imageUrl = ? WHERE id = ? AND householdId = ?', [imageUrl || null, id, householdId]);
  if (isStock !== undefined) execute('UPDATE inventory_items SET isStock = ? WHERE id = ? AND householdId = ?', [isStock ? 1 : 0, id, householdId]);
  if (restockCadenceDays !== undefined) execute('UPDATE inventory_items SET restockCadenceDays = ? WHERE id = ? AND householdId = ?', [restockCadenceDays ? parseInt(String(restockCadenceDays), 10) : null, id, householdId]);
  if (expiresAt !== undefined) execute('UPDATE inventory_items SET expiresAt = ? WHERE id = ? AND householdId = ?', [expiresAt, id, householdId]);
  if (lastRestockedAt !== undefined) execute('UPDATE inventory_items SET lastRestockedAt = ? WHERE id = ? AND householdId = ?', [lastRestockedAt, id, householdId]);

  execute('UPDATE inventory_items SET updatedAt = ? WHERE id = ? AND householdId = ?', [now, id, householdId]);
  saveDb();

  const updated = queryOne<any>('SELECT * FROM inventory_items WHERE id = ? AND householdId = ?', [id, householdId]);
  res.json({
    ...updated,
    isStock: Boolean(updated.isStock),
    daysUntilExpiry: getDaysUntilExpiry(updated.expiresAt),
    freshness: getFreshnessStatus(updated.expiresAt),
  });
});

app.delete('/api/inventory/:id', (req, res) => {
  const householdId = getHouseholdId(req);
  const { id } = req.params;
  execute('DELETE FROM inventory_items WHERE id = ? AND householdId = ?', [id, householdId]);
  saveDb();
  res.json({ success: true });
});

app.get('/api/inventory/barcode/:code', async (req, res) => {
  const { code } = req.params;
  if (!code) return res.status(400).json({ error: 'Barcode is required' });
  const data = await lookupBarcode(code);
  res.json(data);
});

app.post('/api/inventory/scan-vision', async (req, res) => {
  try {
    const { image, mimeType } = req.body;
    if (!image) return res.status(400).json({ error: 'Image is required' });
    const items = await scanInventoryVision(image, mimeType || 'image/jpeg');
    res.json({ items });
  } catch (err: any) {
    console.error('Vision scan error:', err);
    res.status(500).json({ error: err.message || 'Failed to scan image' });
  }
});

app.post('/api/inventory/check-ingredients', (req, res) => {
  const householdId = getHouseholdId(req);
  const { ingredients } = req.body;
  if (!Array.isArray(ingredients)) {
    return res.status(400).json({ error: 'Ingredients array is required' });
  }

  const items = queryAll<InventoryItemRow>('SELECT * FROM inventory_items WHERE householdId = ?', [householdId]);
  const result = matchRecipeIngredientsAgainstInventory(ingredients, items);
  res.json(result);
});

app.post('/api/inventory/:id/restock-to-grocery', (req, res) => {
  const householdId = getHouseholdId(req);
  const { id } = req.params;
  const item = queryOne<any>('SELECT * FROM inventory_items WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!item) return res.status(404).json({ error: 'Item not found' });

  const aisles = queryAll<{ id: string; name: string }>('SELECT id, name FROM aisles WHERE householdId = ?', [householdId]);
  const resolved = resolveAisleForGroceryItem(householdId, item.name, aisles, item.category);

  const now = new Date().toISOString();
  const groceryId = `g_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  
  execute(
    `INSERT INTO grocery_items (id, name, category, aisleId, quantity, unit, note, checked, householdId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      groceryId,
      item.name,
      resolved.category,
      resolved.aisleId,
      item.quantity || '1',
      item.unit || null,
      'From Pantry Restock',
      householdId,
      now,
    ]
  );

  // Update item's lastRestockedAt to now
  execute('UPDATE inventory_items SET lastRestockedAt = ?, updatedAt = ? WHERE id = ? AND householdId = ?', [now, now, id, householdId]);
  saveDb();

  res.json({ success: true, groceryItemId: groceryId });
});

app.delete('/api/inventory/:id/restock-to-grocery', (req, res) => {
  const householdId = getHouseholdId(req);
  const { id } = req.params;
  const item = queryOne<any>('SELECT * FROM inventory_items WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!item) return res.status(404).json({ error: 'Item not found' });

  execute(
    `DELETE FROM grocery_items 
     WHERE householdId = ? 
       AND checked = 0 
       AND LOWER(name) = LOWER(?)`,
    [householdId, item.name.trim()]
  );
  saveDb();

  res.json({ success: true });
});

// 6. Calendar API
app.get('/api/calendar', (req, res) => {
  const householdId = getHouseholdId(req);
  const memberId = req.query.memberId as string;

  // Immediately pull local events from SQLite database (<5ms response time)
  const events = memberId && memberId !== 'all'
    ? queryAll('SELECT * FROM calendar_events WHERE householdId = ? AND assignedMemberId = ? ORDER BY date ASC, startTime ASC', [householdId, memberId])
    : queryAll('SELECT * FROM calendar_events WHERE householdId = ? ORDER BY date ASC, startTime ASC', [householdId]);

  res.json(events);

  // Non-blocking background sync: check if Google Calendar has pending changes without delaying the response
  try {
    const statuses = getHouseholdGoogleSyncStatus(householdId);
    const twoMinAgo = Date.now() - 2 * 60 * 1000;
    const needsSync = statuses.some((s) => !s.lastSyncedAt || new Date(s.lastSyncedAt).getTime() < twoMinAgo);
    if (needsSync) {
      syncAllConnectedHouseholdCalendars(householdId).catch((syncErr) => {
        console.warn('Background auto-sync error:', syncErr);
      });
    }
  } catch (syncErr) {
    console.warn('Background sync status check error:', syncErr);
  }
});

function cleanDateStr(d: any): string {
  if (!d || typeof d !== 'string') return '';
  return d.split('T')[0].trim();
}

function cleanTimeStr(t: any): string | null {
  if (!t || typeof t !== 'string') return null;
  const trimmed = t.trim();
  if (!trimmed) return null;
  if (trimmed.includes('T')) {
    const afterT = trimmed.split('T')[1];
    return afterT ? afterT.substring(0, 5) : null;
  }
  return trimmed.substring(0, 5);
}

app.post('/api/calendar', async (req, res) => {
  const householdId = getHouseholdId(req);
  const { title, description, date, startTime, endTime, category, location, assignedMemberId, timezone, isAllDay } = req.body;
  const finalDate = cleanDateStr(date);
  const finalStart = cleanTimeStr(startTime);
  const finalEnd = cleanTimeStr(endTime);

  if (!title || !finalDate) return res.status(400).json({ error: 'Title and Date are required' });

  const id = `ev_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  const validAssignedMemberId = sanitizeHouseholdMemberId(householdId, assignedMemberId);

  execute(
    `INSERT INTO calendar_events (id, title, description, date, startTime, endTime, category, location, assignedMemberId, householdId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, title, description || null, finalDate, finalStart || null, finalEnd || null, category || 'Family', location || null, validAssignedMemberId, householdId, now, now]
  );
  saveDb();

  const actor = getAuthUser(req);
  sendPushNotificationToHousehold(
    householdId,
    {
      title: `📅 Event: ${title}`,
      body: `Scheduled for ${finalDate}${finalStart ? ` at ${finalStart}` : ''}`,
      url: '/calendar',
    },
    {
      category: 'calendar_events',
      actorUserId: actor?.id,
    }
  );

  const created = queryOne('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);

  // Immediately push event to Google Calendar if connected
  try {
    const pushed = await pushEventToGoogleCalendar({ ...created, timezone, isAllDay }, actor?.id, timezone);
    if (pushed) {
      const refreshed = queryOne('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);
      return res.json(refreshed || created);
    }
  } catch (pushErr) {
    console.warn('Failed to immediately push event to Google Calendar:', pushErr);
  }

  res.json(created);
});

// Calendar Vision Scan (Extract calendar events from photo of flyers, schedules, invites)
app.post('/api/calendar/scan-vision', async (req, res) => {
  try {
    const { image, mimeType, todayDate, timezone, apiKey } = req.body;
    if (!image) {
      return res.status(400).json({ error: 'Image is required for scanning.' });
    }

    const events = await scanCalendarVision(image, mimeType || 'image/jpeg', {
      todayDate,
      timezone,
      apiKey,
    });

    res.json({ events });
  } catch (err: any) {
    console.error('Calendar vision scan error:', err);
    res.status(500).json({ error: err.message || 'Failed to scan calendar image.' });
  }
});

// Batch create calendar events (e.g. from photo scan review)
app.post('/api/calendar/batch', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { events } = req.body;
    if (!events || !Array.isArray(events) || events.length === 0) {
      return res.status(400).json({ error: 'At least one event is required.' });
    }

    const actor = getAuthUser(req);
    const now = new Date().toISOString();
    const createdEvents: any[] = [];

    for (const ev of events) {
      const title = (ev.title || '').trim();
      const finalDate = cleanDateStr(ev.date);
      if (!title || !finalDate) continue;

      const finalStart = cleanTimeStr(ev.startTime);
      const finalEnd = cleanTimeStr(ev.endTime);
      const id = `ev_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const isAllDay = Boolean(ev.isAllDay) || !finalStart;
      const validAssignedMemberId = sanitizeHouseholdMemberId(householdId, ev.assignedMemberId);

      execute(
        `INSERT INTO calendar_events (id, title, description, date, startTime, endTime, category, location, assignedMemberId, householdId, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          title,
          ev.description || null,
          finalDate,
          isAllDay ? null : (finalStart || null),
          isAllDay ? null : (finalEnd || null),
          ev.category || 'Family',
          ev.location || null,
          validAssignedMemberId,
          householdId,
          now,
          now,
        ]
      );

      const created = queryOne('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);
      if (created) {
        createdEvents.push(created);
        try {
          await pushEventToGoogleCalendar({ ...created, timezone: ev.timezone, isAllDay }, actor?.id, ev.timezone);
        } catch (pushErr) {
          console.warn('Failed to push batch event to Google Calendar:', pushErr);
        }
      }
    }

    saveDb();

    if (createdEvents.length > 0) {
      sendPushNotificationToHousehold(
        householdId,
        {
          title: `📅 ${createdEvents.length} Event${createdEvents.length > 1 ? 's' : ''} Added`,
          body: `Added from photo scan: ${createdEvents.map((e: any) => e.title).slice(0, 3).join(', ')}${createdEvents.length > 3 ? '...' : ''}`,
          url: '/calendar',
        },
        {
          category: 'calendar_events',
          actorUserId: actor?.id,
        }
      );
    }

    res.json({ success: true, count: createdEvents.length, events: createdEvents });
  } catch (err: any) {
    console.error('Calendar batch add error:', err);
    res.status(500).json({ error: err.message || 'Failed to add calendar events batch.' });
  }
});

app.patch('/api/calendar', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { id, title, description, date, startTime, endTime, category, location, assignedMemberId, timezone, isAllDay } = req.body;
    if (!id) return res.status(400).json({ error: 'Event id is required' });

    const existing = queryOne<any>('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);
    if (!existing) return res.status(404).json({ error: 'Event not found' });

    const newTitle = title !== undefined ? title : existing.title;
    const newDesc = description !== undefined ? description : existing.description;
    const newDate = date !== undefined ? cleanDateStr(date) : existing.date;
    const newStart = startTime !== undefined ? cleanTimeStr(startTime) : existing.startTime;
    const newEnd = endTime !== undefined ? cleanTimeStr(endTime) : existing.endTime;
    const newCategory = category !== undefined ? category : existing.category;
    const newLocation = location !== undefined ? location : existing.location;
    const newMember =
      assignedMemberId !== undefined
        ? (assignedMemberId ? sanitizeHouseholdMemberId(householdId, assignedMemberId) : null)
        : existing.assignedMemberId;
    const nowIso = new Date().toISOString();

    execute(
      `UPDATE calendar_events
       SET title = ?,
           description = ?,
           date = ?,
           startTime = ?,
           endTime = ?,
           category = ?,
           location = ?,
           assignedMemberId = ?,
           updatedAt = ?
       WHERE id = ? AND householdId = ?`,
      [
        newTitle ?? null,
        newDesc ?? null,
        newDate ?? null,
        newStart ?? null,
        newEnd ?? null,
        newCategory ?? null,
        newLocation ?? null,
        newMember ?? null,
        nowIso,
        id,
        householdId,
      ]
    );
    saveDb();

    const updated = queryOne('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);

    // Immediately update in Google Calendar if connected
    try {
      if (updated) {
        const success = await updateEventInGoogleCalendar({ ...updated, timezone, isAllDay }, timezone);
        if (!success) {
          console.warn(`[PATCH /api/calendar] Google Calendar update did not succeed for event "${updated.title}" (${id})`);
        }
      }
    } catch (pushErr) {
      console.warn('Failed to immediately update event in Google Calendar:', pushErr);
    }

    const finalEvent = queryOne('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);
    res.json(finalEvent || updated);
  } catch (err: any) {
    console.error('Failed to update calendar event:', err);
    res.status(500).json({ error: err.message || 'Failed to update calendar event' });
  }
});

app.delete('/api/calendar', async (req, res) => {
  const householdId = getHouseholdId(req);
  const id = req.query.id as string;
  if (!id) {
    return res.status(400).json({ error: 'Event id is required' });
  }

  const ev = queryOne<any>('SELECT * FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);
  if (!ev) {
    return res.status(404).json({ error: 'Event not found' });
  }

  try {
    await deleteEventFromGoogleCalendar(id, householdId);
  } catch (gcalErr) {
    console.warn('Failed to delete event from Google Calendar:', gcalErr);
  }
  execute('DELETE FROM calendar_events WHERE id = ? AND householdId = ?', [id, householdId]);

  // If this calendar event was linked to a weekly meal, clear its scheduledDate and calendarEventId
  const cleanTitle = (ev.title || '').replace(/^[🍽️🍳🥘🥗🍲🍝🍕🍔🥪\s]+/, '').trim();
  execute(
    `UPDATE weekly_meals 
     SET scheduledDate = NULL, calendarEventId = NULL 
     WHERE householdId = ? 
       AND (calendarEventId = ? OR (scheduledDate = ? AND (title = ? OR title = ? OR LOWER(title) = LOWER(?))))`,
    [householdId, id, ev.date, ev.title, cleanTitle, cleanTitle]
  );

  saveDb();
  res.json({ success: true });
});

// Google Calendar OAuth & Sync Routes
app.get('/api/auth/google/url', (req, res) => {
  try {
    const authUser = getAuthUser(req)!;
    const householdId = authUser.householdId;
    const requestedUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
    let userId = authUser.id;
    if (requestedUserId && requestedUserId !== authUser.id) {
      const targetUser = queryOne<{ id: string; householdId: string }>('SELECT id, householdId FROM users WHERE id = ?', [requestedUserId]);
      if (!targetUser || targetUser.householdId !== householdId) {
        return res.status(403).json({ error: 'Forbidden: user does not belong to your household' });
      }
      userId = targetUser.id;
    }

    const host = req.get('host') || (req.headers.referer ? new URL(req.headers.referer).host : undefined);
    const url = getGoogleAuthUrl(householdId, userId, host);
    res.json({ url });
  } catch (err: any) {
    console.error('Failed to get Google Auth URL:', err);
    res.status(500).json({ error: err.message || 'Failed to generate Google auth URL' });
  }
});

let lastGoogleCallbackInfo: any = null;

const googleCallbackHandler: express.RequestHandler = async (req, res) => {
  const code = req.query.code as string;
  const state = req.query.state as string;
  const error = req.query.error as string;

  console.log('⚡ Google OAuth Callback received:', {
    path: req.path,
    hasCode: Boolean(code),
    hasState: Boolean(state),
    error: error || null,
  });

  lastGoogleCallbackInfo = {
    receivedAt: new Date().toISOString(),
    path: req.path,
    hasCode: Boolean(code),
    hasState: Boolean(state),
    rawError: error || null,
  };

  if (error) {
    console.warn('Google OAuth error callback:', error);
    lastGoogleCallbackInfo.failureReason = error;
    return res.redirect('/?tab=settings&google_sync=error&message=' + encodeURIComponent(error));
  }

  if (!code || !state) {
    lastGoogleCallbackInfo.failureReason = 'Missing code or state';
    return res.redirect('/?tab=settings&google_sync=error&message=' + encodeURIComponent('Missing code or state'));
  }

  const result = await handleGoogleAuthCallback(code, state);
  console.log('⚡ Google Auth result:', result);
  lastGoogleCallbackInfo.result = {
    success: result.success,
    email: result.email || null,
    userId: result.userId || null,
    householdId: result.householdId || null,
    error: result.error || null,
  };

  if (!result.success) {
    return res.redirect('/?tab=settings&google_sync=error&message=' + encodeURIComponent(result.error || 'Sync failed'));
  }

  res.redirect(
    '/?tab=settings&google_sync=processing&email=' +
      encodeURIComponent(result.email || '') +
      '&userId=' +
      encodeURIComponent(result.userId || '')
  );
};

app.get('/api/auth/google/callback', googleCallbackHandler);
app.get('/auth/google/callback', googleCallbackHandler);
app.get('/api/google/callback', googleCallbackHandler);
app.get('/auth/callback', googleCallbackHandler);

// Diagnostic Endpoint for Live Debugging (Development + Admin only)
app.get('/api/debug/google', (req, res) => {
  const authUser = getAuthUser(req);
  if (process.env.NODE_ENV === 'production' || !authUser || !isServerAdmin(authUser)) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const { clientId, clientSecret, defaultRedirectUri } = getGoogleCredentials();
    const records = queryAll<{
      id: string;
      userId: string;
      householdId: string;
      googleEmail: string;
      hasAccessToken: number;
      hasRefreshToken: number;
      selectedCalendarIds: string;
      calendarMemberMap: string;
      lastSyncedAt: string;
      createdAt: string;
    }>(
      `SELECT id, userId, householdId, googleEmail,
              CASE WHEN accessToken IS NOT NULL AND LENGTH(accessToken) > 0 THEN 1 ELSE 0 END as hasAccessToken,
              CASE WHEN refreshToken IS NOT NULL AND LENGTH(refreshToken) > 0 THEN 1 ELSE 0 END as hasRefreshToken,
              selectedCalendarIds, calendarMemberMap, lastSyncedAt, createdAt
       FROM user_google_sync`
    );
    const households = queryAll('SELECT id, name, inviteCode FROM households');
    const users = queryAll('SELECT id, name, username, email, householdId FROM users');
    const googleEvents = queryAll(
      'SELECT id, title, isGoogleEvent, googleCalendarId, householdId, date, startTime FROM calendar_events WHERE isGoogleEvent = 1 LIMIT 10'
    );

    res.json({
      hasClientId: Boolean(clientId),
      clientIdPreview: clientId ? `${clientId.slice(0, 15)}...${clientId.slice(-15)}` : null,
      hasClientSecret: Boolean(clientSecret),
      clientSecretLength: clientSecret ? clientSecret.length : 0,
      clientSecretPreview: clientSecret ? `${clientSecret.slice(0, 4)}...${clientSecret.slice(-4)}` : null,
      defaultRedirectUri,
      lastCallback: lastGoogleCallbackInfo,
      syncRecords: records,
      households,
      users,
      syncedEventsCount: googleEvents.length,
      sampleEvents: googleEvents,
      serverTime: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/google/status', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const status = getHouseholdGoogleSyncStatus(householdId);
    res.json(status);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to get sync status' });
  }
});

app.get('/api/auth/google/calendars', async (req, res) => {
  try {
    const authUser = getAuthUser(req)!;
    const householdId = authUser.householdId;
    const userId = (req.query.userId as string) || authUser.id;
    const targetUser = queryOne<{ householdId: string }>('SELECT householdId FROM users WHERE id = ?', [userId]);
    if (!targetUser || targetUser.householdId !== householdId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const result = await getUserGoogleCalendars(householdId, userId);
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }
    res.json(result.calendars);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to fetch calendars' });
  }
});

app.put('/api/auth/google/calendars', async (req, res) => {
  try {
    const authUser = getAuthUser(req)!;
    const householdId = authUser.householdId;
    const { userId, calendarIds, calendarSelections, memberMap } = req.body;
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'userId is required' });
    }
    const targetUser = queryOne<{ id: string; householdId: string }>('SELECT id, householdId FROM users WHERE id = ?', [userId.trim()]);
    if (!targetUser || targetUser.householdId !== householdId) {
      return res.status(403).json({ error: 'Forbidden: user does not belong to your household' });
    }
    if (targetUser.id !== authUser.id) {
      const callerRole = (authUser.role || '').toLowerCase();
      if (callerRole !== 'parent' && callerRole !== 'admin') {
        return res.status(403).json({ error: 'Only parents or administrators can modify another family member\'s Google Calendar sync' });
      }
    }
    const selections = calendarSelections || calendarIds;
    if (!Array.isArray(selections)) {
      return res.status(400).json({ error: 'calendarSelections or calendarIds array is required' });
    }
    const result = await updateUserSelectedCalendars(householdId, targetUser.id, selections, memberMap);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to update calendars' });
  }
});

app.post('/api/auth/google/disconnect', (req, res) => {
  try {
    const authUser = getAuthUser(req)!;
    const householdId = authUser.householdId;
    const { userId } = req.body;
    if (!userId || typeof userId !== 'string') return res.status(400).json({ error: 'userId is required' });
    const targetUser = queryOne<{ id: string; householdId: string }>('SELECT id, householdId FROM users WHERE id = ?', [userId.trim()]);
    if (!targetUser || targetUser.householdId !== householdId) {
      return res.status(403).json({ error: 'Forbidden: user does not belong to your household' });
    }
    if (targetUser.id !== authUser.id) {
      const callerRole = (authUser.role || '').toLowerCase();
      if (callerRole !== 'parent' && callerRole !== 'admin') {
        return res.status(403).json({ error: 'Only parents or administrators can disconnect another family member\'s Google Calendar' });
      }
    }
    const result = disconnectUserGoogleCalendar(householdId, targetUser.id);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to disconnect Google Calendar' });
  }
});

app.post('/api/calendar/sync/google', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const result = await syncAllConnectedHouseholdCalendars(householdId);
    const pushResult = await pushUnsyncedLocalEventsToGoogle(householdId);
    res.json({ success: true, totalSynced: result.totalSynced, totalPushed: pushResult.pushedCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to sync Google Calendar' });
  }
});

// Home Assistant Smart Home API
app.get('/api/home-assistant/config', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const config = getHomeAssistantConfig(householdId);
    res.json(config);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to get Home Assistant config' });
  }
});

app.post('/api/home-assistant/test', async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    if (!isParentOrAdmin(authUser)) {
      return res.status(403).json({ error: 'Only parents or administrators can test Home Assistant settings.' });
    }
    const { haUrl, haToken } = req.body;
    if (!haUrl || !haToken) {
      return res.status(400).json({ error: 'haUrl and haToken are required.' });
    }
    const result = await testHomeAssistantConnection(haUrl, haToken);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Home Assistant connection failed' });
  }
});

app.post('/api/home-assistant/config', async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    if (!isParentOrAdmin(authUser)) {
      return res.status(403).json({ error: 'Only parents or administrators can modify Home Assistant settings.' });
    }
    const householdId = getHouseholdId(req);
    const { haUrl, haToken, enabled } = req.body;
    if (!haUrl) {
      return res.status(400).json({ error: 'haUrl is required' });
    }
    const result = await saveHomeAssistantConfig(householdId, haUrl, haToken, enabled !== false);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to save Home Assistant config' });
  }
});

app.delete('/api/home-assistant/config', (req, res) => {
  try {
    const authUser = getAuthUser(req);
    if (!isParentOrAdmin(authUser)) {
      return res.status(403).json({ error: 'Only parents or administrators can remove Home Assistant settings.' });
    }
    const householdId = getHouseholdId(req);
    const result = deleteHomeAssistantConfig(householdId);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to disconnect Home Assistant' });
  }
});

app.post('/api/home-assistant/visible-controls', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { visibleEntityIds } = req.body;
    const result = saveHomeAssistantVisibleEntities(householdId, visibleEntityIds || []);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to save visible controls' });
  }
});


app.post('/api/home-assistant/entity-customization', (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { entityId, customization } = req.body;
    if (!entityId) {
      return res.status(400).json({ error: 'entityId is required' });
    }
    const result = saveHomeAssistantEntityCustomization(householdId, entityId, customization);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to save entity customization' });
  }
});

app.get('/api/home-assistant/states', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const states = await fetchHomeAssistantStates(householdId);
    res.json({ states });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to fetch Home Assistant states' });
  }
});

app.get('/api/home-assistant/events', (req, res) => {
  const householdId = getHouseholdId(req);
  if (!householdId) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Referrer-Policy': 'no-referrer',
  });

  if (typeof (res as any).flushHeaders === 'function') {
    (res as any).flushHeaders();
  }

  // Subscribe to live Home Assistant state updates (bridge immediately sends actual initial status)
  const unsubscribe = subscribeToHomeAssistantEvents(householdId, ({ event, data }) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  });

  // Keep-alive heartbeat every 20 seconds to prevent network timeouts
  const keepAliveInterval = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {}
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAliveInterval);
    unsubscribe();
    try {
      res.end();
    } catch {}
  });
});


app.get('/api/home-assistant/image-proxy', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    if (!householdId) {
      return res.status(401).send('Authentication required');
    }
    const path = req.query.path as string;
    if (!path) {
      return res.status(400).send('path is required');
    }

    const { buffer, contentType } = await proxyHomeAssistantImage(householdId, path);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.send(buffer);
  } catch (err: any) {
    res.status(404).send(err.message || 'Image proxy failed');
  }
});

app.post('/api/home-assistant/call-service', async (req, res) => {
  try {
    const householdId = getHouseholdId(req);
    const { domain, service, serviceData } = req.body;
    if (!domain || !service) {
      return res.status(400).json({ error: 'domain and service are required' });
    }
    const result = await callHomeAssistantService(householdId, domain, service, serviceData);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to call Home Assistant service' });
  }
});

// 7. Family API
app.get('/api/family', (req, res) => {
  const householdId = getHouseholdId(req);
  const household = queryOne('SELECT * FROM households WHERE id = ?', [householdId]);
  const members = queryAll<any>('SELECT * FROM users WHERE householdId = ?', [householdId]);
  const cleanedMembers = members.map((m) => formatUser(m));
  res.json({ ...formatHousehold(household), members: cleanedMembers });
});

app.post('/api/family', (req, res) => {
  const authUser = getAuthUser(req)!;
  const householdId = authUser.householdId;
  const { action, inviteCode, name, username, avatar, color, role } = req.body;

  const sanitizeHandle = (raw: string) => {
    let handle = (raw || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9_-]/g, '');
    if (!handle) handle = `member_${Date.now().toString().slice(-4)}`;
    let candidate = handle;
    let counter = 1;
    while (true) {
      const check = queryOne<{ id: string }>('SELECT id FROM users WHERE LOWER(username) = ?', [candidate]);
      if (!check) break;
      counter++;
      candidate = `${handle}${counter}`;
    }
    return candidate;
  };

  if (action === 'join_with_code' && inviteCode) {
    const inviteKey = `${req.ip || 'ip'}_${authUser.id}`;
    if (!checkInviteRateLimit(inviteKey)) {
      return res.status(429).json({
        error: 'Too many invalid invite code attempts. Please try again in 15 minutes.',
      });
    }

    const found = queryOne<{ id: string }>('SELECT id FROM households WHERE UPPER(inviteCode) = ?', [
      String(inviteCode).trim().toUpperCase(),
    ]);
    if (!found) {
      recordFailedInviteAttempt(inviteKey);
      return res.status(404).json({ error: 'Invalid invite code' });
    }
    clearFailedInviteAttempts(inviteKey);

    execute('DELETE FROM user_google_sync WHERE userId = ?', [authUser.id]);
    execute('UPDATE push_subscriptions SET householdId = ? WHERE userId = ?', [found.id, authUser.id]);
    execute('UPDATE notification_preferences SET householdId = ? WHERE userId = ?', [found.id, authUser.id]);

    if (name && typeof name === 'string' && name.trim()) {
      execute('UPDATE users SET householdId = ?, name = ? WHERE id = ?', [found.id, name.trim(), authUser.id]);
    } else {
      execute('UPDATE users SET householdId = ? WHERE id = ?', [found.id, authUser.id]);
    }
    saveDb();

    const updatedUser = queryOne<any>('SELECT * FROM users WHERE id = ?', [authUser.id]);
    const h = queryOne('SELECT * FROM households WHERE id = ?', [found.id]);
    const m = queryAll('SELECT * FROM users WHERE householdId = ?', [found.id]);
    const token = createSessionToken(authUser.id, found.id);
    return res.json({
      token,
      user: formatUser(updatedUser),
      household: { ...formatHousehold(h), members: m.map(formatUser) },
    });
  }

  if (name) {
    if (!isParentOrAdmin(authUser)) {
      return res.status(403).json({ error: 'Only parents or administrators can add family members.' });
    }
    const uId = `u_${Date.now()}`;
    const cleanUsername = sanitizeHandle(username || name);
    const safeRole = typeof role === 'string' && role.trim().toLowerCase() === 'parent' ? 'Parent' : 'Member';
    const randomPass = hashPassword(crypto.randomBytes(16).toString('hex'));
    execute(
      'INSERT INTO users (id, name, username, email, avatar, color, role, householdId, password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [uId, name.trim(), cleanUsername, null, avatar || '👤', color || '#10b981', safeRole, householdId, randomPass]
    );
    return res.json({ id: uId, name: name.trim(), username: cleanUsername, avatar: avatar || '👤', role: safeRole, color: color || '#10b981' });
  }

  res.status(400).json({ error: 'Invalid request' });
});

function removeHouseholdMember(
  authUser: { id: string; role: string; householdId: string },
  memberId: string,
  missingError: string
): { status: number; body: Record<string, any> } {
  if (!memberId) return { status: 400, body: { error: missingError } };
  if (memberId === authUser.id) return { status: 400, body: { error: 'Cannot delete your own active account' } };

  const callerRole = (authUser.role || '').toLowerCase();
  if (callerRole !== 'parent' && callerRole !== 'admin') {
    return { status: 403, body: { error: 'Only parents or administrators can remove family members' } };
  }

  const target = queryOne<{ id: string; householdId: string; role: string }>(
    'SELECT id, householdId, role FROM users WHERE id = ?',
    [memberId]
  );
  if (!target || target.householdId !== authUser.householdId) {
    return { status: 403, body: { error: 'Forbidden: member does not belong to your household' } };
  }
  if ((target.role || '').toLowerCase() === 'admin' && !isServerAdmin(authUser)) {
    return { status: 403, body: { error: 'Forbidden: cannot remove an administrator account' } };
  }

  execute('DELETE FROM user_google_sync WHERE userId = ? AND householdId = ?', [memberId, authUser.householdId]);
  execute('DELETE FROM push_subscriptions WHERE userId = ? AND householdId = ?', [memberId, authUser.householdId]);
  execute('DELETE FROM notification_preferences WHERE userId = ? AND householdId = ?', [memberId, authUser.householdId]);
  execute('DELETE FROM users WHERE id = ? AND householdId = ?', [memberId, authUser.householdId]);
  saveDb();
  return { status: 200, body: { success: true } };
}

app.delete('/api/family', (req, res) => {
  const authUser = getAuthUser(req)!;
  const memberId = typeof req.query.memberId === 'string' ? req.query.memberId : '';
  const result = removeHouseholdMember(authUser, memberId, 'memberId is required');
  res.status(result.status).json(result.body);
});

app.delete('/api/users/:id', (req, res) => {
  const authUser = getAuthUser(req)!;
  const result = removeHouseholdMember(authUser, req.params.id || '', 'User ID is required');
  res.status(result.status).json(result.body);
});

// Update User Profile
app.put('/api/users/profile', (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const targetUserId = req.body.userId || authUser?.id;
    if (!targetUserId) {
      return res.status(401).json({ error: 'Unauthorized: missing user identifier' });
    }

    const existing = queryOne<{
      id: string;
      name: string;
      username: string;
      email: string;
      avatar: string;
      color: string;
      role: string;
      password: string;
      householdId: string;
    }>(
      'SELECT id, name, username, email, avatar, color, role, password, householdId FROM users WHERE id = ?',
      [targetUserId]
    );
    if (!existing) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Household isolation & permission check: only allow editing self or (if Parent/Admin) members within the same household
    if (!authUser || existing.householdId !== authUser.householdId) {
      return res.status(403).json({ error: 'Forbidden: member belongs to a different household' });
    }
    if ((existing.role || '').toLowerCase() === 'admin' && !isServerAdmin(authUser)) {
      return res.status(403).json({ error: 'Forbidden: cannot modify an administrator account' });
    }
    const callerRole = (authUser.role || '').toLowerCase();
    if (targetUserId !== authUser.id && callerRole !== 'parent' && callerRole !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: you can only edit your own profile' });
    }

    const { name, username, email, color, role, password, avatar } = req.body;

    let newUsername = existing.username;
    if (username !== undefined) {
      const cleanUsername = (username || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9_-]/g, '');
      if (cleanUsername && cleanUsername !== (existing.username || '').toLowerCase()) {
        const conflict = queryOne<{ id: string }>(
          'SELECT id FROM users WHERE LOWER(username) = ? AND id != ?',
          [cleanUsername, targetUserId]
        );
        if (conflict) {
          return res.status(400).json({ error: 'Username is already taken. Please choose another.' });
        }
        newUsername = cleanUsername;
      }
    }

    const newName = name && typeof name === 'string' && name.trim() ? name.trim() : existing.name;
    const newEmail = email !== undefined ? (typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null) : existing.email;
    const newColor = color && typeof color === 'string' && color.trim() ? color.trim() : (existing.color || '#10b981');

    // Never allow privilege escalation to 'admin' via profile update
    let newRole = existing.role || 'Member';
    if (role && typeof role === 'string' && role.trim()) {
      const lowerRole = role.trim().toLowerCase();
      if (lowerRole === 'admin' && isServerAdmin(authUser)) {
        newRole = 'Admin';
      } else if (
        (lowerRole === 'parent' || lowerRole === 'member' || lowerRole === 'child') &&
        (callerRole === 'parent' || callerRole === 'admin')
      ) {
        newRole = lowerRole === 'parent' ? 'Parent' : lowerRole === 'child' ? 'Child' : 'Member';
      }
    }

    const newPassword =
      password && typeof password === 'string' && password.trim()
        ? hashPassword(password.trim())
        : existing.password;

    // CRITICAL: users.avatar has a NOT NULL constraint in the database.
    // If avatar is empty string, not provided, or not an image data/url, safely store '' or '👤' instead of null.
    let newAvatar = existing.avatar || '👤';
    if (avatar !== undefined) {
      if (avatar && typeof avatar === 'string' && (avatar.startsWith('data:image') || avatar.startsWith('http://') || avatar.startsWith('https://'))) {
        newAvatar = avatar;
      } else {
        newAvatar = '';
      }
    }

    execute(
      'UPDATE users SET name = ?, username = ?, email = ?, color = ?, role = ?, password = ?, avatar = ? WHERE id = ? AND householdId = ?',
      [newName, newUsername, newEmail, newColor, newRole, newPassword, newAvatar, targetUserId, authUser.householdId]
    );
    saveDb();

    const updated = queryOne<{
      id: string;
      name: string;
      username: string;
      email: string;
      avatar: string;
      color: string;
      role: string;
      householdId: string;
    }>(
      'SELECT id, name, username, email, avatar, color, role, householdId FROM users WHERE id = ?',
      [targetUserId]
    );

    res.json({
      user: formatUser(updated),
    });
  } catch (err: any) {
    console.error('Error updating user profile:', err);
    res.status(500).json({ error: err.message || 'Failed to update user profile' });
  }
});

// 8. Push API & Notification Preferences
app.get('/api/push', (req, res) => {
  res.json({ publicKey: vapidPublicKey });
});

app.post('/api/push', async (req, res) => {
  const householdId = getHouseholdId(req);
  const authUser = getAuthUser(req);
  const { action, subscription, userId, title, message } = req.body;

  if (action === 'test_notification') {
    await sendPushNotificationToHousehold(
      householdId,
      {
        title: title || '✨ Homebase Notification',
        body: message || 'Push notifications are live on your device!',
        url: '/',
      },
      {
        category: 'test',
        actorUserId: undefined,
      }
    );
    return res.json({ success: true });
  }

  if (subscription && subscription.endpoint) {
    const id = `sub_${Date.now()}`;
    const now = new Date().toISOString();
    const effectiveUserId = (userId ? sanitizeHouseholdMemberId(householdId, userId) : null) || authUser?.id || null;
    execute('DELETE FROM push_subscriptions WHERE endpoint = ?', [subscription.endpoint]);
    execute(
      `INSERT OR REPLACE INTO push_subscriptions (id, endpoint, keys, userId, householdId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, subscription.endpoint, JSON.stringify(subscription.keys), effectiveUserId, householdId, now]
    );
    return res.json({ success: true });
  }

  res.status(400).json({ error: 'Invalid payload' });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const householdId = getHouseholdId(req);
  const authUser = getAuthUser(req);
  const { endpoint, userId } = req.body;

  if (endpoint) {
    execute('DELETE FROM push_subscriptions WHERE endpoint = ? AND householdId = ?', [endpoint, householdId]);
    return res.json({ success: true });
  }

  const targetUserId = (userId ? sanitizeHouseholdMemberId(householdId, userId) : null) || authUser?.id;
  if (targetUserId) {
    execute('DELETE FROM push_subscriptions WHERE userId = ? AND householdId = ?', [targetUserId, householdId]);
    return res.json({ success: true });
  }

  res.status(400).json({ error: 'Endpoint or userId required to unsubscribe' });
});

// Notification Preferences
app.get('/api/notifications/preferences', (req, res) => {
  const householdId = getHouseholdId(req);
  const authUser = getAuthUser(req);
  const rawUserId = typeof req.query.userId === 'string' ? req.query.userId : '';
  const targetUserId = (rawUserId ? sanitizeHouseholdMemberId(householdId, rawUserId) : null) || authUser?.id;
  if (!targetUserId) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const prefs = getNotificationPreferences(targetUserId, householdId);
  res.json(prefs);
});

app.put('/api/notifications/preferences', (req, res) => {
  const householdId = getHouseholdId(req);
  const authUser = getAuthUser(req);
  const rawUserId = typeof req.body?.userId === 'string' ? req.body.userId : '';
  const targetUserId = (rawUserId ? sanitizeHouseholdMemberId(householdId, rawUserId) : null) || authUser?.id;
  if (!targetUserId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (targetUserId !== authUser?.id && !isParentOrAdmin(authUser)) {
    return res.status(403).json({ error: 'Only parents or administrators can modify another member\'s notification preferences.' });
  }

  const saved = saveNotificationPreferences(targetUserId, householdId, req.body);
  res.json(saved);
});

// ---------------- FEEDBACK & BUG / FEATURE REQUESTS ----------------

function isServerAdmin(user: any): boolean {
  if (!user) return false;
  return (user.role || '').toLowerCase() === 'admin';
}

function formatFeedbackRowForCaller(row: any, caller: any) {
  let voters: string[] = [];
  try {
    voters = row.upvoters ? JSON.parse(row.upvoters) : [];
    if (!Array.isArray(voters)) voters = [];
  } catch {
    voters = [];
  }
  const upvotes = typeof row.upvotes === 'number' ? row.upvotes : (voters.length || 0);
  const hasUpvoted = Boolean(caller?.id && voters.includes(caller.id));

  if (isServerAdmin(caller)) {
    return {
      ...row,
      upvotes,
      upvoters: voters,
      hasUpvoted,
    };
  }

  const isAuthor = Boolean(caller?.id && caller.id === row.submittedByUserId);
  return {
    ...row,
    submittedByUserId: isAuthor ? row.submittedByUserId : null,
    submittedByUserEmail: null,
    householdId: null,
    householdName: null,
    upvotes,
    upvoters: [],
    hasUpvoted,
  };
}

app.get('/api/feedback', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Authentication required' });

  // Everyone can see all bug and feature requests (with PII redacted for non-admins)
  const rows = queryAll('SELECT * FROM feedback_requests ORDER BY upvotes DESC, createdAt DESC');
  res.json(rows.map((r) => formatFeedbackRowForCaller(r, user)));
});

app.post('/api/feedback/vote', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Authentication required to vote' });

  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'Request ID is required' });

  const existing = queryOne<any>('SELECT * FROM feedback_requests WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Request not found' });

  let voters: string[] = [];
  try {
    voters = existing.upvoters ? JSON.parse(existing.upvoters) : [];
    if (!Array.isArray(voters)) voters = [];
  } catch {
    voters = [];
  }

  const alreadyVotedIndex = voters.indexOf(user.id);

  if (alreadyVotedIndex >= 0) {
    // Toggle vote off if clicked again (undo vote)
    voters.splice(alreadyVotedIndex, 1);
  } else {
    // Add vote (strictly once per person)
    voters.push(user.id);
  }

  const nextUpvotes = voters.length;
  const nextVotersJson = JSON.stringify(voters);
  const now = new Date().toISOString();

  execute(
    `UPDATE feedback_requests 
     SET upvotes = ?, upvoters = ?, updatedAt = ?
     WHERE id = ?`,
    [nextUpvotes, nextVotersJson, now, id]
  );
  saveDb();

  const updated = queryOne<any>('SELECT * FROM feedback_requests WHERE id = ?', [id]);
  res.json(formatFeedbackRowForCaller(updated, user));
});

app.post('/api/feedback', (req, res) => {
  const user = getAuthUser(req);
  const { type, title, description, priority } = req.body;

  if (!title || !description) {
    return res.status(400).json({ error: 'Title and description are required' });
  }

  const id = `req_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();
  const household = user?.householdId
    ? queryOne<{ name: string }>('SELECT name FROM households WHERE id = ?', [user.householdId])
    : null;

  execute(
    `INSERT INTO feedback_requests (
      id, type, title, description, priority, status,
      submittedByUserId, submittedByUserName, submittedByUserEmail,
      householdId, householdName, adminResponse, adminRespondedAt, adminRespondedBy,
      upvotes, upvoters,
      createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      type === 'feature' ? 'feature' : 'bug',
      title.trim(),
      description.trim(),
      priority || 'medium',
      'open',
      user?.id || 'anonymous',
      user?.name || 'Anonymous User',
      user?.email || null,
      user?.householdId || null,
      household?.name || null,
      null,
      null,
      null,
      1, // Creator starts with 1 upvote
      JSON.stringify(user?.id ? [user.id] : []),
      now,
      now,
    ]
  );
  saveDb();

  const created = queryOne('SELECT * FROM feedback_requests WHERE id = ?', [id]);
  res.json(formatFeedbackRowForCaller(created, user));
});

app.patch('/api/feedback', async (req, res) => {
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const { id, title, description, type, priority, status, adminResponse } = req.body;
  if (!id) return res.status(400).json({ error: 'ID is required' });

  const existing = queryOne<any>('SELECT * FROM feedback_requests WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Request not found' });

  const isAdmin = isServerAdmin(user);
  const isCreator = user.id === existing.submittedByUserId || user.id === existing.submitted_by_user_id;

  if (!isAdmin && !isCreator) {
    return res.status(403).json({ error: 'You can only edit requests that you created' });
  }

  const now = new Date().toISOString();

  // Title, description, type, and priority can be edited by creator or admin
  const nextTitle = (title !== undefined && typeof title === 'string' && title.trim().length > 0) ? title.trim() : existing.title;
  const nextDescription = (description !== undefined && typeof description === 'string' && description.trim().length > 0) ? description.trim() : existing.description;
  const nextType = (type === 'bug' || type === 'feature') ? type : existing.type;
  const nextPriority = (priority && ['low', 'medium', 'high', 'critical'].includes(priority)) ? priority : existing.priority;

  // Status and official admin response are managed by admin (or creator can mark closed)
  let nextStatus = existing.status;
  if (isAdmin && status) {
    nextStatus = status;
  } else if (isCreator && status === 'closed') {
    nextStatus = 'closed';
  }

  const nextResponse = isAdmin && adminResponse !== undefined ? adminResponse : existing.adminResponse;
  const respondedAt = isAdmin && adminResponse !== undefined ? now : existing.adminRespondedAt;
  const respondedBy = isAdmin && adminResponse !== undefined ? user.name : existing.adminRespondedBy;

  execute(
    `UPDATE feedback_requests 
     SET title = ?, description = ?, type = ?, priority = ?, status = ?, adminResponse = ?, adminRespondedAt = ?, adminRespondedBy = ?, updatedAt = ?
     WHERE id = ?`,
    [nextTitle, nextDescription, nextType, nextPriority, nextStatus, nextResponse, respondedAt, respondedBy, now, id]
  );
  saveDb();

  const updated = queryOne<any>('SELECT * FROM feedback_requests WHERE id = ?', [id]);
  let voters: string[] = [];
  try {
    voters = updated.upvoters ? JSON.parse(updated.upvoters) : [];
  } catch {}

  let pushedToUser = false;
  let pushRecipientCount = 0;

  // Dispatch push notification to user if admin provided a response message or updated status
  const hasNewResponse =
    typeof adminResponse === 'string' &&
    adminResponse.trim().length > 0 &&
    adminResponse.trim() !== (existing.adminResponse || '').trim();
  const hasStatusChange = status && status !== existing.status;

  if (hasNewResponse || hasStatusChange) {
    try {
      const recipientUserId = existing.submittedByUserId;
      const recipientHouseholdId = existing.householdId;
      const typeLabel = existing.type === 'bug' ? 'Bug Report' : 'Feature Request';

      let pushTitle = `Update on your ${typeLabel}`;
      if (nextStatus === 'resolved') {
        pushTitle = `🎉 ${typeLabel} Completed!`;
      } else if (hasNewResponse) {
        pushTitle = `💬 Response to: "${existing.title.length > 32 ? existing.title.slice(0, 29) + '...' : existing.title}"`;
      }

      let pushBody = '';
      if (hasNewResponse) {
        const cleanMsg = adminResponse.trim();
        pushBody = `${user.name || 'Admin'}: "${cleanMsg.length > 120 ? cleanMsg.slice(0, 117) + '...' : cleanMsg}"`;
      } else if (hasStatusChange) {
        const statusDisplay = nextStatus.replace('_', ' ');
        pushBody = `Status changed to ${statusDisplay}: "${existing.title}"`;
      }

      // Send to the author if not the admin
      if (recipientUserId && recipientUserId !== user.id) {
        const pushRes = await sendPushNotificationToUser(
          recipientUserId,
          {
            title: pushTitle,
            body: pushBody,
            url: '/?tab=assistant&feedback=true',
            tag: `feedback-${id}`,
          },
          { householdId: recipientHouseholdId }
        );

        if (pushRes.success && pushRes.sentCount > 0) {
          pushedToUser = true;
          pushRecipientCount += pushRes.sentCount;
        }
      } else if (!recipientUserId && recipientHouseholdId && recipientHouseholdId !== user.householdId) {
        // Fallback for requests created without a specific userId
        const pushRes = await sendPushNotificationToUser(
          '',
          {
            title: pushTitle,
            body: pushBody,
            url: '/?tab=assistant&feedback=true',
            tag: `feedback-${id}`,
          },
          { householdId: recipientHouseholdId }
        );

        if (pushRes.success && pushRes.sentCount > 0) {
          pushedToUser = true;
          pushRecipientCount += pushRes.sentCount;
        }
      }

      // Also notify any other upvoters if status is resolved or there is a new response
      if (Array.isArray(voters) && voters.length > 0) {
        const otherVoters = voters.filter((vId) => vId !== user.id && vId !== recipientUserId);
        for (const voterId of otherVoters) {
          await sendPushNotificationToUser(voterId, {
            title: nextStatus === 'resolved' ? `🎉 Upvoted Feature Completed!` : `Update on "${existing.title}"`,
            body: hasNewResponse
              ? `${user.name || 'Admin'} replied: "${adminResponse.trim().slice(0, 80)}..."`
              : `Status updated to ${nextStatus.replace('_', ' ')}: "${existing.title}"`,
            url: '/?tab=assistant&feedback=true',
            tag: `feedback-${id}`,
          }).catch(() => {});
        }
      }
    } catch (pushErr) {
      console.warn('Failed to dispatch feedback push notification:', pushErr);
    }
  }

  res.json({
    ...formatFeedbackRowForCaller(updated, user),
    pushedToUser,
    pushRecipientCount,
  });
});

app.delete('/api/feedback', (req, res) => {
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const id = req.query.id as string;
  if (!id) return res.status(400).json({ error: 'ID is required' });

  const existing = queryOne<any>('SELECT * FROM feedback_requests WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Request not found' });

  const isAdmin = isServerAdmin(user);
  const isCreator = user.id === existing.submittedByUserId || user.id === existing.submitted_by_user_id;

  if (!isAdmin && !isCreator) {
    return res.status(403).json({ error: 'You can only delete requests that you created' });
  }

  execute('DELETE FROM feedback_requests WHERE id = ?', [id]);
  saveDb();

  res.json({ success: true, id });
});

// ---------------- ADMIN API ROUTES ----------------

app.get('/api/admin/db-download', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  if (process.env.NODE_ENV === 'production' && process.env.ENABLE_ADMIN_DB_EXPORT !== 'true') {
    return res.status(403).json({ error: 'Database export is disabled in production.' });
  }

  const dbPath =
    process.env.DATABASE_PATH ||
    (fs.existsSync('/var/data/famkit.db') ? '/var/data/famkit.db' : path.join(__dirname, '../famkit.db'));

  if (!fs.existsSync(dbPath)) {
    return res.status(404).json({ error: 'Database file not found', path: dbPath });
  }

  res.download(dbPath, 'famkit.db');
});

// Admin: Overview & Platform Analytics
app.get('/api/admin/overview', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  const totalUsersRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM users');
  const totalHouseholdsRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM households');
  const activeHouseholdsRow = queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM households WHERE subscriptionStatus IN ('active', 'lifetime_founder')"
  );
  const totalRecipesRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM recipes');
  const aiRecipesRow = queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM recipes WHERE tags LIKE '%ai%'"
  );
  const totalGroceryRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM grocery_items');
  const checkedGroceryRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM grocery_items WHERE checked = 1');
  const totalMealsRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM meal_plans');
  const totalWeeklyMealsRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM weekly_meals');
  const totalEventsRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM calendar_events');
  const totalFeedbackRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM feedback_requests');
  const openFeedbackRow = queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM feedback_requests WHERE status IN ('open', 'in_progress')"
  );
  const totalPromoRow = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM promo_codes');
  const claimedPromoRow = queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM promo_codes WHERE timesUsed > 0 OR claimedByUserName IS NOT NULL'
  );

  // Recent 10 users
  const recentUsers = queryAll<any>(`
    SELECT u.id, u.name, u.username, u.email, u.avatar, u.color, u.role, u.householdId,
           COALESCE(u.createdAt, h.createdAt, '') as createdAt,
           h.name as householdName, h.subscriptionStatus
    FROM users u
    LEFT JOIN households h ON u.householdId = h.id
    ORDER BY u.rowid DESC
    LIMIT 10
  `);

  // Recent 10 redemptions
  let recentRedemptions: any[] = [];
  try {
    recentRedemptions = queryAll<any>(`
      SELECT r.*, p.description as promoDescription, p.durationMonths
      FROM promo_redemptions r
      LEFT JOIN promo_codes p ON REPLACE(REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', ''), '_', '') = REPLACE(REPLACE(REPLACE(UPPER(r.promoCode), '-', ''), ' ', ''), '_', '')
      ORDER BY r.redeemedAt DESC
      LIMIT 10
    `);
  } catch {}

  // Recent 10 feedback requests
  const recentFeedback = queryAll<any>(`
    SELECT id, type, title, description, status, priority, submittedByUserName, householdName, upvotes, createdAt
    FROM feedback_requests
    ORDER BY createdAt DESC
    LIMIT 10
  `);

  // Recent 10 recipes created
  const recentRecipes = queryAll<any>(`
    SELECT r.id, r.title, r.imageUrl, r.tags, r.createdAt, h.name as householdName
    FROM recipes r
    LEFT JOIN households h ON r.householdId = h.id
    ORDER BY r.rowid DESC
    LIMIT 10
  `);

  res.json({
    stats: {
      totalUsers: totalUsersRow?.count || 0,
      totalHouseholds: totalHouseholdsRow?.count || 0,
      activeHouseholds: activeHouseholdsRow?.count || 0,
      totalRecipes: totalRecipesRow?.count || 0,
      aiRecipes: aiRecipesRow?.count || 0,
      totalGroceryItems: totalGroceryRow?.count || 0,
      checkedGroceryItems: checkedGroceryRow?.count || 0,
      totalMealPlans: (totalMealsRow?.count || 0) + (totalWeeklyMealsRow?.count || 0),
      totalCalendarEvents: totalEventsRow?.count || 0,
      totalFeedbackRequests: totalFeedbackRow?.count || 0,
      openFeedbackRequests: openFeedbackRow?.count || 0,
      totalPromoCodes: totalPromoRow?.count || 0,
      claimedPromoCodes: claimedPromoRow?.count || 0,
    },
    recentUsers,
    recentRedemptions,
    recentFeedback,
    recentRecipes,
  });
});

// Admin: Users List
app.get('/api/admin/users', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  healHouseholdSubscriptions();

  const users = queryAll<any>(`
    SELECT 
      u.id, u.name, u.username, u.email, u.avatar, u.color, u.role, u.householdId,
      COALESCE(u.createdAt, h.createdAt, '') as createdAt,
      h.name as householdName, h.inviteCode as householdInviteCode,
      h.subscriptionStatus, h.subscriptionPlan, h.subscriptionExpiresAt,
      (SELECT COUNT(*) FROM recipes WHERE householdId = u.householdId) as householdRecipeCount,
      (SELECT COUNT(*) FROM grocery_items WHERE householdId = u.householdId) as householdGroceryCount,
      (SELECT COUNT(*) FROM calendar_events WHERE householdId = u.householdId) as householdEventCount
    FROM users u
    LEFT JOIN households h ON u.householdId = h.id
    ORDER BY u.rowid DESC
  `);

  res.json(users);
});

// Admin: Update User (e.g. role, name, email)
app.patch('/api/admin/users/:id', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  const targetId = req.params.id;
  const { role, name, email } = req.body;

  const targetUser = queryOne<any>('SELECT * FROM users WHERE id = ?', [targetId]);
  if (!targetUser) {
    return res.status(404).json({ error: 'User not found.' });
  }

  const updates: string[] = [];
  const params: any[] = [];

  if (role !== undefined && typeof role === 'string' && role.trim()) {
    updates.push('role = ?');
    params.push(role.trim());
  }

  if (name !== undefined && typeof name === 'string' && name.trim()) {
    updates.push('name = ?');
    params.push(name.trim());
  }

  if (email !== undefined) {
    updates.push('email = ?');
    params.push(typeof email === 'string' && email.trim() ? email.trim() : null);
  }

  if (updates.length > 0) {
    params.push(targetId);
    execute(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
    saveDb();
  }

  const updated = queryOne<any>(`
    SELECT 
      u.id, u.name, u.username, u.email, u.avatar, u.color, u.role, u.householdId,
      COALESCE(u.createdAt, h.createdAt, '') as createdAt,
      h.name as householdName, h.inviteCode as householdInviteCode,
      h.subscriptionStatus, h.subscriptionPlan, h.subscriptionExpiresAt
    FROM users u
    LEFT JOIN households h ON u.householdId = h.id
    WHERE u.id = ?
  `, [targetId]);

  res.json(updated);
});

// Admin: Households Directory
app.get('/api/admin/households', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  healHouseholdSubscriptions();

  const households = queryAll<any>(`
    SELECT 
      h.*,
      (SELECT COUNT(*) FROM users WHERE householdId = h.id) as memberCount,
      (SELECT group_concat(name, ', ') FROM users WHERE householdId = h.id) as memberNames,
      (SELECT COUNT(*) FROM recipes WHERE householdId = h.id) as recipeCount,
      (SELECT COUNT(*) FROM grocery_items WHERE householdId = h.id) as groceryCount,
      (SELECT COUNT(*) FROM calendar_events WHERE householdId = h.id) as eventCount
    FROM households h
    ORDER BY h.createdAt DESC
  `);

  res.json(households);
});

// Admin: Update Household (e.g. subscriptionStatus, subscriptionPlan, name)
app.patch('/api/admin/households/:id', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  const targetId = req.params.id;
  const { subscriptionStatus, subscriptionPlan, subscriptionExpiresAt, name } = req.body;

  const targetHousehold = queryOne<any>('SELECT * FROM households WHERE id = ?', [targetId]);
  if (!targetHousehold) {
    return res.status(404).json({ error: 'Household not found.' });
  }

  const updates: string[] = [];
  const params: any[] = [];

  if (subscriptionStatus !== undefined && typeof subscriptionStatus === 'string' && subscriptionStatus.trim()) {
    updates.push('subscriptionStatus = ?');
    params.push(subscriptionStatus.trim());
  }

  if (subscriptionPlan !== undefined) {
    updates.push('subscriptionPlan = ?');
    params.push(typeof subscriptionPlan === 'string' && subscriptionPlan.trim() ? subscriptionPlan.trim() : null);
  }

  if (subscriptionExpiresAt !== undefined) {
    updates.push('subscriptionExpiresAt = ?');
    params.push(typeof subscriptionExpiresAt === 'string' && subscriptionExpiresAt.trim() ? subscriptionExpiresAt.trim() : null);
  }

  if (name !== undefined && typeof name === 'string' && name.trim()) {
    updates.push('name = ?');
    params.push(name.trim());
  }

  if (updates.length > 0) {
    params.push(targetId);
    execute(`UPDATE households SET ${updates.join(', ')} WHERE id = ?`, params);
    saveDb();
  }

  const updated = queryOne<any>('SELECT * FROM households WHERE id = ?', [targetId]);
  res.json(formatHousehold(updated));
});

// Admin: Delete User
app.delete('/api/admin/users/:id', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  const targetId = req.params.id;
  const targetUser = queryOne<any>('SELECT * FROM users WHERE id = ?', [targetId]);
  if (!targetUser) {
    return res.status(404).json({ error: 'User not found.' });
  }

  // Prevent admin from deleting their own active logged-in user account
  const isCurrentAdmin =
    user.id === targetId ||
    (user.username && targetUser.username && user.username.toLowerCase() === targetUser.username.toLowerCase()) ||
    (user.email && targetUser.email && user.email.toLowerCase() === targetUser.email.toLowerCase());

  if (isCurrentAdmin) {
    return res.status(400).json({ error: 'Cannot delete your own active administrator account.' });
  }

  execute('DELETE FROM user_google_sync WHERE userId = ?', [targetId]);
  execute('DELETE FROM push_subscriptions WHERE userId = ?', [targetId]);
  execute('DELETE FROM notification_preferences WHERE userId = ?', [targetId]);
  execute('DELETE FROM calendar_events WHERE householdId = ? AND assignedMemberId = ? AND isGoogleEvent = 1', [
    targetUser.householdId,
    targetId,
  ]);
  execute('UPDATE calendar_events SET assignedMemberId = NULL WHERE householdId = ? AND assignedMemberId = ?', [
    targetUser.householdId,
    targetId,
  ]);
  execute('DELETE FROM users WHERE id = ?', [targetId]);
  saveDb();

  res.json({ success: true, message: `User ${targetUser.name} deleted successfully.` });
});

// Admin: Delete Household
app.delete('/api/admin/households/:id', (req, res) => {
  const user = getAuthUser(req);
  if (!user || !isServerAdmin(user)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  const targetId = req.params.id;
  const targetHousehold = queryOne<any>('SELECT * FROM households WHERE id = ?', [targetId]);
  if (!targetHousehold) {
    return res.status(404).json({ error: 'Household not found.' });
  }

  // Prevent admin from deleting their own active household
  if (user.householdId === targetId) {
    return res.status(400).json({ error: 'Cannot delete the household you currently belong to.' });
  }

  disconnectHouseholdWebSocket(targetId);

  // Delete all data associated with this household
  execute('DELETE FROM home_assistant_config WHERE householdId = ?', [targetId]);
  execute('DELETE FROM user_google_sync WHERE householdId = ?', [targetId]);
  execute('DELETE FROM push_subscriptions WHERE householdId = ?', [targetId]);
  execute('DELETE FROM notification_preferences WHERE householdId = ?', [targetId]);
  execute('DELETE FROM weekly_meals WHERE householdId = ?', [targetId]);
  execute('DELETE FROM meal_logs WHERE householdId = ?', [targetId]);
  execute('DELETE FROM inventory_items WHERE householdId = ?', [targetId]);
  execute('DELETE FROM custom_lists WHERE householdId = ?', [targetId]);
  execute('DELETE FROM grocery_stores WHERE householdId = ?', [targetId]);
  execute('DELETE FROM grocery_category_preferences WHERE householdId = ?', [targetId]);
  execute('DELETE FROM grocery_item_history WHERE householdId = ?', [targetId]);
  execute('DELETE FROM promo_redemptions WHERE householdId = ?', [targetId]);
  execute('DELETE FROM users WHERE householdId = ?', [targetId]);
  execute('DELETE FROM grocery_items WHERE householdId = ?', [targetId]);
  execute('DELETE FROM recipes WHERE householdId = ?', [targetId]);
  execute('DELETE FROM calendar_events WHERE householdId = ?', [targetId]);
  execute('DELETE FROM meal_plans WHERE householdId = ?', [targetId]);
  execute('DELETE FROM aisles WHERE householdId = ?', [targetId]);
  execute('DELETE FROM households WHERE id = ?', [targetId]);
  saveDb();

  res.json({ success: true, message: `Household ${targetHousehold.name} and associated records deleted.` });
});

// Public Privacy Policy & Terms (for Google OAuth verification & branding)
app.get('/privacy', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Privacy Policy - Homebase</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; max-width: 760px; margin: 40px auto; padding: 0 20px; background: #080b12; color: #cbd5e1; }
    h1 { color: #f8fafc; font-size: 28px; margin-bottom: 4px; }
    h2 { color: #10b981; font-size: 18px; margin-top: 28px; margin-bottom: 8px; }
    p { margin-bottom: 14px; }
    a { color: #34d399; text-decoration: underline; }
    ul { margin-bottom: 14px; padding-left: 24px; }
    li { margin-bottom: 6px; }
    .box { background: rgba(16, 185, 129, 0.05); border: 1px solid rgba(16, 185, 129, 0.2); padding: 18px; border-radius: 12px; margin: 18px 0; }
    .back { display: inline-block; margin-bottom: 24px; color: #10b981; text-decoration: none; font-weight: 600; font-size: 14px; }
  </style>
</head>
<body>
  <a href="/" class="back">&larr; Back to Homebase</a>
  <h1>Privacy Policy</h1>
  <p><em>Last updated: September 16, 2026</em></p>
  
  <h2>1. Overview</h2>
  <p>Homebase (<a href="https://homebase.skyy.studio">https://homebase.skyy.studio</a>) is a private household management and family calendar application. Your privacy is paramount: we do not sell, rent, or monetize your personal data.</p>
  
  <div class="box">
    <h2 style="margin-top:0;">2. Google User Data & Google Calendar Sync</h2>
    <p>When you choose to connect your Google account to Homebase, our application accesses your Google Calendar data strictly for the following purposes:</p>
    <ul>
      <li>Reading metadata of your calendars to allow you to select which specific calendars are displayed.</li>
      <li>Reading your calendar events to display them on your family's unified schedule timeline.</li>
      <li>Allowing your household members to view family schedules in one synchronized place.</li>
    </ul>
    <p>Homebase does not share your Google Calendar data with any third parties, advertisers, or external services. Data is stored solely on your private household server instance.</p>
    
    <p><strong>Limited Use Policy:</strong> Homebase's use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
    
    <p>We do NOT use Google Calendar data to train generalized AI/ML models.</p>
  </div>
  
  <h2>3. Revoking Access & Data Deletion</h2>
  <p>You can disconnect your Google Calendar integration at any time directly in Homebase under Settings, or by visiting your <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener">Google Account Security Permissions</a>. Disconnecting immediately removes stored refresh tokens and deletes synced Google events from the schedule timeline.</p>
  
  <h2>4. Contact</h2>
  <p>For questions regarding this policy or data deletion requests, contact the Homebase team at <a href="mailto:support@famkit.app">support@famkit.app</a>.</p>
</body>
</html>`);
});

app.get('/terms', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Terms of Service - Homebase</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; max-width: 760px; margin: 40px auto; padding: 0 20px; background: #080b12; color: #cbd5e1; }
    h1 { color: #f8fafc; font-size: 28px; margin-bottom: 4px; }
    h2 { color: #10b981; font-size: 18px; margin-top: 28px; margin-bottom: 8px; }
    p { margin-bottom: 14px; }
    a { color: #34d399; text-decoration: underline; }
    .back { display: inline-block; margin-bottom: 24px; color: #10b981; text-decoration: none; font-weight: 600; font-size: 14px; }
  </style>
</head>
<body>
  <a href="/" class="back">&larr; Back to Homebase</a>
  <h1>Terms of Service</h1>
  <p><em>Last updated: September 16, 2026</em></p>
  <h2>1. Use of Service</h2>
  <p>Homebase (<a href="https://homebase.skyy.studio">https://homebase.skyy.studio</a>) is provided for personal, household use to coordinate family calendars, meals, and lists.</p>
  <h2>2. Accounts & Security</h2>
  <p>Users are responsible for safeguarding their account credentials and controlling access to their private household invite codes.</p>
  <h2>3. Third-Party Integrations</h2>
  <p>When connecting external services like Google Calendar, you agree to comply with applicable third-party terms of service.</p>
  <h2>4. Contact</h2>
  <p>For questions regarding these terms, contact <a href="mailto:support@famkit.app">support@famkit.app</a>.</p>
</body>
</html>`);
});

// Serve static frontend build in production
const distPath = path.join(__dirname, '../dist');
app.use(
  express.static(distPath, {
    setHeaders: (res, filePath) => {
      const normalized = filePath.replace(/\\/g, '/');
      if (normalized.includes('/assets/')) {
        // Hashed Vite assets can be aggressively cached for 1 year
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (
        normalized.endsWith('.html') ||
        normalized.endsWith('sw.js') ||
        normalized.endsWith('sw-push.js') ||
        normalized.endsWith('registerSW.js') ||
        normalized.endsWith('manifest.webmanifest')
      ) {
        // Core application shell, SW, and manifests must NEVER be cached
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
    },
  })
);

app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }

  // Never return index.html for missing static assets or files with extensions
  if (req.path.startsWith('/assets/') || path.extname(req.path)) {
    return res.status(404).type('text/plain').send('Not found');
  }

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(distPath, 'index.html'));
});

// Global Express error handler to prevent unformatted crashes and catch uncaught exceptions
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled server error:', err);
  const status = typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({ error: err?.message || 'Internal server error' });
});

// Initialize database & start server
getDb().then(() => {
  try {
    // Self-heal: update any existing Chicken Parm recipes that had the generic chicken bowl image
    execute(
      `UPDATE recipes 
       SET imageUrl = 'https://images.unsplash.com/photo-1632778149955-e80f8ceca2e8?w=800&auto=format&fit=crop&q=80' 
       WHERE (LOWER(title) LIKE '%parm%' OR LOWER(title) LIKE '%parmigiana%')
         AND (imageUrl LIKE '%1604908176997%' OR imageUrl LIKE '%546069901%')`
    );
    // Self-heal: update any Wild Rice / Mushroom Soup recipes that got the blurry or wrong chicken noodle soup image
    execute(
      `UPDATE recipes
       SET imageUrl = 'https://upload.wikimedia.org/wikipedia/commons/7/78/Porcini_Wild_Rice_Soup_%28140491721%29.jpeg'
       WHERE (LOWER(title) LIKE '%wild rice%' OR LOWER(title) LIKE '%mushroom soup%')
         AND (imageUrl LIKE '%Chicken_Noodle_Soup%' OR imageUrl LIKE '%547592166%' OR imageUrl LIKE '%pollinations%')`
    );
    // Self-heal: update Tuscan or Creamy Garlic Chicken recipes that mistakenly got the whole roast chicken carcass
    execute(
      `UPDATE recipes
       SET imageUrl = 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?w=800&auto=format&fit=crop&q=80'
       WHERE (LOWER(title) LIKE '%tuscan%' OR LOWER(title) LIKE '%creamy garlic%' OR LOWER(title) LIKE '%garlic chicken%')
         AND (imageUrl LIKE '%1598103442097%')`
    );
    // Self-heal: update Salmon / Tzatziki / Poke / Mediterranean bowls that got plain fillet or carcass
    execute(
      `UPDATE recipes
       SET imageUrl = 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=800&auto=format&fit=crop&q=80'
       WHERE (LOWER(title) LIKE '%bowl%' AND LOWER(title) LIKE '%salmon%')
         AND (imageUrl LIKE '%1519708227418%' OR imageUrl LIKE '%1598103442097%')`
    );
    // Self-heal: update Fajitas that mistakenly got the whole roast chicken carcass
    execute(
      `UPDATE recipes
       SET imageUrl = 'https://images.unsplash.com/photo-1534422298391-e4f8c172dddb?w=800&auto=format&fit=crop&q=80'
       WHERE LOWER(title) LIKE '%fajita%'
         AND (imageUrl LIKE '%1598103442097%')`
    );
    saveDb();
  } catch {}

  const server = app.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`⚡ Homebase server running on http://0.0.0.0:${PORT}`);
    initBackgroundGoogleSync();
    initBackgroundInventoryAlerts(sendPushNotificationToHousehold);
    initBackgroundHomeAssistantNotifications();
  });

  const sondeToken = (process.env.SONDE_TOKEN || '').trim();
  const sondePath = (process.env.SONDE_WS_PATH || '/ws').trim() || '/ws';
  if (sondeToken) {
    attachSondeAgent(server, { path: sondePath, token: sondeToken });
    console.log(`🛰️ Sonde agent listening on WebSocket path ${sondePath}`);
  }
});

