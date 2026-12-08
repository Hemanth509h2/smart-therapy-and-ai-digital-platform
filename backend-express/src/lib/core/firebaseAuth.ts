import { createRemoteJWKSet, decodeJwt, errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { clientEmail, googleAccessToken, projectId, serviceAccountKey } from '@/lib/core/google';
import { emulatorHostFor } from '@/lib/core/runtime';

// Firebase Auth admin operations over Google's REST API (Identity Toolkit)
// instead of firebase-admin, which doesn't run on Cloudflare Workers. The
// methods, return shapes and error codes match the firebase-admin ones this
// backend used, so call sites didn't change.
//
// Honors FIREBASE_AUTH_EMULATOR_HOST like firebase-admin does (local tests).

export interface UserInfo {
  uid: string;
  providerId: string;
  email?: string;
  displayName?: string;
}

export interface UserRecord {
  uid: string;
  email?: string;
  emailVerified: boolean;
  displayName?: string;
  disabled: boolean;
  customClaims?: Record<string, any>;
  providerData: UserInfo[];
  metadata: { creationTime?: string; lastSignInTime?: string };
  /** When the password was last set or reset (ms since epoch). Not in firebase-admin. */
  passwordUpdatedAt?: number;
}

export interface DecodedIdToken extends JWTPayload {
  uid: string;
  sub: string;
  email?: string;
  email_verified?: boolean;
  auth_time: number;
  [claim: string]: any;
}

/** Error with a firebase-admin style code, e.g. 'auth/user-not-found'. */
export class FirebaseAuthError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'FirebaseAuthError';
  }
}

// Identity Toolkit error names → firebase-admin codes (the ones callers check).
const ERROR_CODES: Record<string, string> = {
  USER_NOT_FOUND: 'auth/user-not-found',
  EMAIL_NOT_FOUND: 'auth/email-not-found',
  EMAIL_EXISTS: 'auth/email-already-exists',
  DUPLICATE_EMAIL: 'auth/email-already-exists',
  DUPLICATE_LOCAL_ID: 'auth/uid-already-exists',
  INVALID_EMAIL: 'auth/invalid-email',
  WEAK_PASSWORD: 'auth/invalid-password',
  INVALID_PASSWORD: 'auth/invalid-password',
  INVALID_CONTINUE_URI: 'auth/invalid-continue-uri',
  UNAUTHORIZED_DOMAIN: 'auth/unauthorized-continue-uri',
  INSUFFICIENT_PERMISSION: 'auth/insufficient-permission',
};

const emulatorHost = () => emulatorHostFor('FIREBASE_AUTH_EMULATOR_HOST');

async function call<T>(action: string, body: Record<string, unknown>): Promise<T> {
  const emulator = emulatorHost();
  const base = emulator
    ? `http://${emulator}/identitytoolkit.googleapis.com/v1`
    : 'https://identitytoolkit.googleapis.com/v1';
  const token = emulator ? 'owner' : await googleAccessToken();
  const res = await fetch(`${base}/projects/${projectId()}/${action}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    // e.g. "EMAIL_EXISTS" or "WEAK_PASSWORD : Password should be at least 6 characters"
    const message = String(json?.error?.message ?? `HTTP ${res.status}`);
    const name = message.split(/[\s:]/)[0];
    throw new FirebaseAuthError(ERROR_CODES[name] ?? 'auth/internal-error', message);
  }
  return json as T;
}

function toUserRecord(u: any): UserRecord {
  let customClaims: Record<string, any> | undefined;
  if (u.customAttributes) {
    try { customClaims = JSON.parse(u.customAttributes); } catch { customClaims = undefined; }
  }
  return {
    uid: u.localId,
    email: u.email,
    emailVerified: !!u.emailVerified,
    displayName: u.displayName,
    disabled: !!u.disabled,
    customClaims,
    providerData: (u.providerUserInfo ?? []).map((p: any) => ({
      uid: p.rawId,
      providerId: p.providerId,
      email: p.email,
      displayName: p.displayName,
    })),
    metadata: {
      creationTime: u.createdAt ? new Date(Number(u.createdAt)).toUTCString() : undefined,
      lastSignInTime: u.lastLoginAt ? new Date(Number(u.lastLoginAt)).toUTCString() : undefined,
    },
    passwordUpdatedAt: Number(u.passwordUpdatedAt) || undefined,
  };
}

async function lookup(query: { localId?: string[]; email?: string[] }): Promise<UserRecord> {
  const { users } = await call<{ users?: any[] }>('accounts:lookup', query);
  if (!users?.length) throw new FirebaseAuthError('auth/user-not-found', 'There is no user record corresponding to the provided identifier.');
  return toUserRecord(users[0]);
}

// ── ID tokens ────────────────────────────────────────────────────────────────

const JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
  { timeoutDuration: 10_000 },
);

async function verifyIdToken(idToken: string): Promise<DecodedIdToken> {
  const pid = projectId();
  let payload: JWTPayload;
  try {
    if (emulatorHost()) {
      // The emulator issues unsigned tokens; firebase-admin accepts them too.
      payload = decodeJwt(idToken);
      if (payload.aud !== pid) throw new joseErrors.JWTClaimValidationFailed('unexpected "aud" claim value', payload, 'aud');
    } else {
      ({ payload } = await jwtVerify(idToken, JWKS, {
        algorithms: ['RS256'],
        issuer: `https://securetoken.google.com/${pid}`,
        audience: pid,
      }));
    }
  } catch (e: any) {
    if (e instanceof joseErrors.JWTExpired) throw new FirebaseAuthError('auth/id-token-expired', 'Firebase ID token has expired.');
    if (e instanceof joseErrors.JOSEError && !(e instanceof joseErrors.JWKSTimeout)) {
      throw new FirebaseAuthError('auth/argument-error', `Firebase ID token is invalid: ${e.message}`);
    }
    // Couldn't fetch Google's keys: the caller retries these.
    throw new FirebaseAuthError('app/network-error', `fetch failed: ${e?.message ?? e}`);
  }
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    throw new FirebaseAuthError('auth/argument-error', 'Firebase ID token has an invalid "sub" claim.');
  }
  if (typeof payload.auth_time !== 'number' || payload.auth_time > now + 300) {
    throw new FirebaseAuthError('auth/argument-error', 'Firebase ID token has an invalid "auth_time" claim.');
  }
  return { ...payload, uid: payload.sub } as DecodedIdToken;
}

// ── Custom tokens ────────────────────────────────────────────────────────────

const CUSTOM_TOKEN_AUDIENCE = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';

async function createCustomToken(uid: string, developerClaims?: Record<string, unknown>): Promise<string> {
  if (!uid || uid.length > 128) throw new FirebaseAuthError('auth/invalid-uid', 'uid must be a non-empty string of at most 128 characters.');
  const claims = { uid, ...(developerClaims ? { claims: developerClaims } : {}) };
  if (emulatorHost()) {
    // Unsigned, as firebase-admin does for the emulator.
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const email = process.env.FIREBASE_CLIENT_EMAIL || 'firebase-auth-emulator@example.com';
    return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ ...claims, iss: email, sub: email, aud: CUSTOM_TOKEN_AUDIENCE, iat: now, exp: now + 3600 })}.`;
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(clientEmail())
    .setSubject(clientEmail())
    .setAudience(CUSTOM_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(await serviceAccountKey());
}

// ── Public API (the firebase-admin Auth methods this backend uses) ───────────

export interface FirebaseAuth {
  verifyIdToken(idToken: string): Promise<DecodedIdToken>;
  createCustomToken(uid: string, developerClaims?: Record<string, unknown>): Promise<string>;
  getUser(uid: string): Promise<UserRecord>;
  getUserByEmail(email: string): Promise<UserRecord>;
  createUser(props: { uid?: string; email?: string; password?: string; displayName?: string; emailVerified?: boolean; disabled?: boolean }): Promise<UserRecord>;
  updateUser(uid: string, props: { email?: string; password?: string; displayName?: string; emailVerified?: boolean; disabled?: boolean }): Promise<UserRecord>;
  deleteUser(uid: string): Promise<void>;
  setCustomUserClaims(uid: string, claims: Record<string, unknown> | null): Promise<void>;
  revokeRefreshTokens(uid: string): Promise<void>;
  generatePasswordResetLink(email: string, actionCodeSettings?: { url: string; handleCodeInApp?: boolean }): Promise<string>;
}

export const firebaseAuth: FirebaseAuth = {
  verifyIdToken,
  createCustomToken,

  getUser: (uid) => lookup({ localId: [uid] }),
  getUserByEmail: (email) => lookup({ email: [email] }),

  async createUser(props) {
    const { localId } = await call<{ localId: string }>('accounts', {
      ...(props.uid ? { localId: props.uid } : {}),
      email: props.email,
      password: props.password,
      displayName: props.displayName,
      emailVerified: props.emailVerified,
      disabled: props.disabled,
    });
    return lookup({ localId: [localId] });
  },

  async updateUser(uid, props) {
    await call('accounts:update', {
      localId: uid,
      email: props.email,
      password: props.password,
      displayName: props.displayName,
      emailVerified: props.emailVerified,
      disableUser: props.disabled,
    });
    return lookup({ localId: [uid] });
  },

  async deleteUser(uid) {
    // The API answers success for an unknown uid; firebase-admin reports it.
    await lookup({ localId: [uid] });
    await call('accounts:delete', { localId: uid });
  },

  async setCustomUserClaims(uid, claims) {
    await call('accounts:update', { localId: uid, customAttributes: JSON.stringify(claims ?? {}) });
  },

  async revokeRefreshTokens(uid) {
    // As firebase-admin does: refresh tokens issued before `validSince` (in
    // seconds) stop working. An unknown uid is reported like firebase-admin
    // (auth/user-not-found), which the API itself would not do.
    await lookup({ localId: [uid] });
    await call('accounts:update', { localId: uid, validSince: String(Math.floor(Date.now() / 1000)) });
  },

  async generatePasswordResetLink(email, actionCodeSettings) {
    const { oobLink } = await call<{ oobLink?: string }>('accounts:sendOobCode', {
      requestType: 'PASSWORD_RESET',
      email,
      returnOobLink: true,
      ...(actionCodeSettings?.url ? { continueUrl: actionCodeSettings.url } : {}),
      ...(actionCodeSettings?.handleCodeInApp ? { canHandleCodeInApp: true } : {}),
    });
    if (!oobLink) throw new FirebaseAuthError('auth/internal-error', 'Firebase returned no password reset link.');
    return oobLink;
  },
};
