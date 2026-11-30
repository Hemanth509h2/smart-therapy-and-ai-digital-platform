import { SignJWT, importPKCS8 } from 'jose';
import { firebasePrivateKey } from '@/lib/core/firebaseKey';

// Service-account credentials and OAuth access tokens for Google's REST APIs
// (Identity Toolkit for Firebase Auth, Firestore). Uses fetch and Web Crypto
// only, so it runs on Node and Cloudflare Workers alike.

export function projectId(): string {
  const id = process.env.FIREBASE_PROJECT_ID;
  if (!id) throw new Error('FIREBASE_PROJECT_ID is not set');
  return id;
}

export function clientEmail(): string {
  const email = process.env.FIREBASE_CLIENT_EMAIL;
  if (!email) throw new Error('FIREBASE_CLIENT_EMAIL is not set');
  return email;
}

let signingKey: { pem: string; key: CryptoKey } | null = null;

/** The service account's private key, imported for RS256 signing. */
export async function serviceAccountKey(): Promise<CryptoKey> {
  const pem = firebasePrivateKey();
  if (!pem) throw new Error('FIREBASE_PRIVATE_KEY is not set');
  if (signingKey?.pem !== pem) signingKey = { pem, key: await importPKCS8(pem, 'RS256') };
  return signingKey.key;
}

const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/identitytoolkit',
].join(' ');

// Only the token string is kept between requests (never a pending promise,
// which Workers won't let another request wait on).
let cachedToken: { token: string; expiresAt: number } | null = null;

/** An OAuth access token for the service account, cached until shortly before it expires. */
export async function googleAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - Date.now() > 5 * 60_000) return cachedToken.token;

  const assertion = await new SignJWT({ scope: SCOPES })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(clientEmail())
    .setSubject(clientEmail())
    .setAudience('https://oauth2.googleapis.com/token')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(await serviceAccountKey());

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    const err = new Error(`Google sign-in for the service account failed: ${body.error_description || body.error || res.status}`);
    (err as any).code = 'app/invalid-credential';
    throw err;
  }
  cachedToken = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}
