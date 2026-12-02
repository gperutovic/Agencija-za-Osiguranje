import { timingSafeEqual } from 'node:crypto';

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  role: 'client' | 'agent' | 'admin';
}

interface JwkKey extends JsonWebKey {
  kid: string;
}

const GOOGLE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let cachedKeys: { keys: JwkKey[]; expiresAt: number } | null = null;

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function fetchGoogleJwks(fetchImpl: typeof fetch = fetch): Promise<JwkKey[]> {
  if (cachedKeys && Date.now() < cachedKeys.expiresAt) {
    return cachedKeys.keys;
  }
  const res = await fetchImpl(GOOGLE_JWKS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase JWKS (${res.status})`);
  }
  const body = (await res.json()) as { keys?: JwkKey[] };
  const keys = body.keys ?? [];
  cachedKeys = {
    keys,
    expiresAt: Date.now() + 30 * 60_000,
  };
  return keys;
}

/**
 * Verifies a Firebase Auth ID token (RS256) strictly using Google's official JWKS
 * without requiring firebase-admin Node SDK. Extracts authoritative Custom Claim `role`.
 */
export async function verifyFirebaseIdToken(
  token: string,
  projectId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VerifiedFirebaseUser | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0]!))) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== 'RS256' || !header.kid) return null;

    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1]!))) as {
      iss?: string;
      aud?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      email?: string;
      role?: string;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (!payload.sub || typeof payload.sub !== 'string') return null;
    if (!payload.exp || payload.exp <= nowSec) return null;
    if (!payload.iat || payload.iat > nowSec + 300) return null;

    const jwks = await fetchGoogleJwks(fetchImpl);
    const jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) return null;

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signature = base64UrlToBytes(parts[2]!);
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      signature,
      signedData
    );
    if (!valid) return null;

    const role =
      payload.role === 'admin' ? 'admin' : payload.role === 'agent' ? 'agent' : 'client';
    return {
      uid: payload.sub,
      email: payload.email,
      role,
    };
  } catch {
    return null;
  }
}

export async function hashVerificationFactor(
  pepper: string,
  referenceNumber: string,
  factor: string
): Promise<string> {
  const normalized = `${pepper}::${referenceNumber.trim().toUpperCase()}::${factor.trim().toLowerCase()}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function constantTimeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const bufA = new TextEncoder().encode(a);
  const bufB = new TextEncoder().encode(b);
  return timingSafeEqual(bufA, bufB);
}
