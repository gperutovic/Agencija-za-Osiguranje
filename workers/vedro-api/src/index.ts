import { z } from 'zod';
import {
  constantTimeHexEquals,
  hashVerificationFactor,
  VerifiedFirebaseUser,
  verifyFirebaseIdToken,
} from './firebaseJwt.js';
import { runGeminiAdvisor, runGeminiPolicyOcr } from './geminiService.js';

const ALLOWED_ORIGINS = new Set<string>([
  'https://agencija-za-osiguranje.web.app',
  'https://agencija-za-osiguranje.firebaseapp.com',
  'https://vedro-osiguranje.hr',
  'https://www.vedro-osiguranje.hr',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
]);

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

const advisorBodySchema = z.object({
  question: z.string().trim().min(2).max(1500),
  language: z.enum(['hr', 'en']).default('hr'),
  history: z
    .array(
      z.object({
        sender: z.enum(['user', 'assistant']),
        text: z.string().max(1500),
      })
    )
    .max(12)
    .default([]),
});

const parsePolicyJsonSchema = z.object({
  base64Data: z.string().min(16).max(15_000_000),
  mimeType: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']),
  fileName: z.string().trim().min(1).max(200),
  language: z.enum(['hr', 'en']).default('hr'),
});

const stageHistoryEntrySchema = z.object({
  stage: z.enum(['received', 'insurer_review', 'assessment', 'paid']),
  note: z.string().max(1000),
  timestamp: z.string().max(40),
  actor: z.string().max(120).optional(),
});

const registerTrackerSchema = z.object({
  referenceNumber: z.string().trim().min(4).max(64),
  policyNumber: z.string().trim().min(4).max(64),
  productLine: z.enum(['auto', 'imovina', 'zdravstveno', 'zivotno', 'putno', 'ljubimci', 'poslovno']),
  carrierName: z.string().trim().min(2).max(120),
  last4Oib: z.string().regex(/^\d{4}$/),
  email: z.string().trim().email().max(200),
  stageHistory: z.array(stageHistoryEntrySchema).min(1).max(5),
  updatedAt: z.string().max(40),
});

const syncTrackerSchema = z.object({
  referenceNumber: z.string().trim().min(4).max(64),
  stage: z.enum(['received', 'insurer_review', 'assessment', 'paid']),
  stageHistory: z.array(stageHistoryEntrySchema).min(1).max(30),
  updatedAt: z.string().max(40),
});

const trackClaimSchema = z.object({
  referenceNumber: z.string().trim().min(4).max(64),
  verificationFactor: z.string().trim().min(4).max(200),
});

interface StoredClaimTrackerRecord {
  referenceNumber: string;
  policyNumberMasked: string;
  productLine: string;
  carrierName: string;
  stage: 'received' | 'insurer_review' | 'assessment' | 'paid';
  stageHistory: Array<{
    stage: 'received' | 'insurer_review' | 'assessment' | 'paid';
    note: string;
    timestamp: string;
    actor?: string;
  }>;
  updatedAt: string;
  oibLast4Hash: string;
  emailHash: string;
}

export interface WorkerRuntimeEnv {
  CLAIMS_TRACKER_KV: KVNamespace;
  GEMINI_MODEL: string;
  FIREBASE_PROJECT_ID: string;
  BRAND_NAME: string;
  LEGAL_NAME: string;
  HANFA_REGISTRATION: string;
  GEMINI_API_KEY?: string;
  TRACKER_PEPPER?: string;
}

export interface WorkerHandlerDeps {
  fetchImpl?: typeof fetch;
  verifyToken?: (token: string, projectId: string) => Promise<VerifiedFirebaseUser | null>;
}

function maskPolicyNumber(policyNumber: string): string {
  const trimmed = policyNumber.trim();
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-3)}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Firebase-AppCheck',
    'Access-Control-Max-Age': '3600',
    Vary: 'Origin',
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(
  data: unknown,
  status: number,
  origin: string | null,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...buildCorsHeaders(origin),
      ...extraHeaders,
    },
  });
}

export function createWorkerHandler(deps: WorkerHandlerDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const verifyTokenImpl =
    deps.verifyToken ?? ((token, projectId) => verifyFirebaseIdToken(token, projectId, fetchImpl));

  return async (request: Request, env: WorkerRuntimeEnv): Promise<Response> => {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: buildCorsHeaders(origin) });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      console.log(JSON.stringify({ event: 'cors_blocked', origin, path }));
      return jsonResponse({ error: 'Origin not allowed.' }, 403, null);
    }

    const brand = {
      brandName: env.BRAND_NAME || 'Vedro',
      legalName: env.LEGAL_NAME || 'Vedro d.o.o. za zastupanje u osiguranju',
      hanfaRegistration: env.HANFA_REGISTRATION || 'HR-HANFA-ZO-2026-0412',
    };
    const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const pepper = env.TRACKER_PEPPER || 'vedro-default-pepper-rotate';

    try {
      // 1. Health check
      if (request.method === 'GET' && (path === '/' || path === '/api/health')) {
        return jsonResponse(
          {
            status: 'ok',
            service: `${brand.brandName.toLowerCase()}-api-worker`,
            model,
            geminiConfigured: Boolean(env.GEMINI_API_KEY),
            timestamp: new Date().toISOString(),
          },
          200,
          origin
        );
      }

      // 2. POST /api/ai/advisor — Live Gemini 3.5 Flash Lite Croatian/English Advisor
      if (request.method === 'POST' && path === '/api/ai/advisor') {
        const rawBody = await request.json().catch(() => null);
        const parsed = advisorBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Neispravan format upita.', details: parsed.error.flatten() },
            400,
            origin
          );
        }

        const result = await runGeminiAdvisor(
          {
            question: parsed.data.question,
            history: parsed.data.history,
            language: parsed.data.language,
            brand,
            model,
          },
          env.GEMINI_API_KEY,
          fetchImpl
        );
        console.log(
          JSON.stringify({
            event: 'ai_advisor_completed',
            source: result.source,
            line: result.recommendedProductLine,
            language: parsed.data.language,
          })
        );
        return jsonResponse(result, 200, origin);
      }

      // 3. POST /api/ai/parse-policy — Live Gemini 3.5 Flash Lite Multimodal Policy OCR
      if (request.method === 'POST' && path === '/api/ai/parse-policy') {
        const contentType = request.headers.get('Content-Type') || '';
        let base64Data = '';
        let mimeType = 'application/pdf';
        let fileName = 'polica.pdf';
        let language: 'hr' | 'en' = 'hr';

        if (contentType.includes('multipart/form-data')) {
          const formData = await request.formData();
          const uploaded = formData.get('file');
          const langField = formData.get('language');
          if (langField === 'en') language = 'en';

          if (!uploaded || typeof uploaded === 'string') {
            return jsonResponse({ error: 'Nedostaje datoteka police.' }, 400, origin);
          }
          const file = uploaded as File;
          if (file.size === 0 || file.size > MAX_FILE_BYTES) {
            return jsonResponse(
              { error: 'Datoteka mora biti manja od 10 MB.' },
              413,
              origin
            );
          }
          mimeType = file.type || 'application/pdf';
          if (!ALLOWED_MIME_TYPES.has(mimeType)) {
            return jsonResponse(
              { error: 'Podržani formati su PDF, JPG, PNG i WEBP.' },
              400,
              origin
            );
          }
          fileName = file.name.slice(0, 200) || 'polica.pdf';
          const buffer = new Uint8Array(await file.arrayBuffer());
          base64Data = bytesToBase64(buffer);
        } else {
          const rawBody = await request.json().catch(() => null);
          const parsed = parsePolicyJsonSchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonResponse(
              { error: 'Podržani formati su PDF, JPG, PNG i WEBP (do 10 MB).' },
              400,
              origin
            );
          }
          const byteEstimate = Math.ceil((parsed.data.base64Data.length * 3) / 4);
          if (byteEstimate > MAX_FILE_BYTES) {
            return jsonResponse(
              { error: 'Datoteka prelazi dopuštenu veličinu od 10 MB.' },
              413,
              origin
            );
          }
          base64Data = parsed.data.base64Data;
          mimeType = parsed.data.mimeType;
          fileName = parsed.data.fileName;
          language = parsed.data.language;
        }

        const result = await runGeminiPolicyOcr(
          { base64Data, mimeType, fileName, language, model },
          env.GEMINI_API_KEY,
          fetchImpl
        );
        console.log(
          JSON.stringify({
            event: 'ai_policy_ocr_completed',
            parsedVia: result.parsedVia,
            productLine: result.extracted.productLine,
            confidence: result.confidenceScore,
          })
        );
        return jsonResponse(result, 200, origin);
      }

      // 4. POST /api/claims/register-tracker — Store ZERO-PII salted digest in KV for Spark-plan guest tracking
      if (request.method === 'POST' && path === '/api/claims/register-tracker') {
        const rawBody = await request.json().catch(() => null);
        const parsed = registerTrackerSchema.safeParse(rawBody);
        if (!parsed.success) {
          return jsonResponse({ error: 'Neispravan format prijave za praćenje.' }, 400, origin);
        }

        const refUpper = parsed.data.referenceNumber.toUpperCase();
        const kvKey = `claim:${refUpper}`;
        const existing = await env.CLAIMS_TRACKER_KV.get(kvKey);
        if (existing) {
          return jsonResponse({ error: 'Referentni broj je već registriran.' }, 409, origin);
        }

        const [oibLast4Hash, emailHash] = await Promise.all([
          hashVerificationFactor(pepper, refUpper, parsed.data.last4Oib),
          hashVerificationFactor(pepper, refUpper, parsed.data.email),
        ]);

        const record: StoredClaimTrackerRecord = {
          referenceNumber: refUpper,
          policyNumberMasked: maskPolicyNumber(parsed.data.policyNumber),
          productLine: parsed.data.productLine,
          carrierName: parsed.data.carrierName,
          stage: 'received',
          stageHistory: parsed.data.stageHistory,
          updatedAt: parsed.data.updatedAt,
          oibLast4Hash,
          emailHash,
        };

        await env.CLAIMS_TRACKER_KV.put(kvKey, JSON.stringify(record), {
          expirationTtl: ONE_YEAR_SECONDS,
        });
        console.log(JSON.stringify({ event: 'claim_tracker_registered', ref: refUpper }));
        return jsonResponse({ registered: true, referenceNumber: refUpper }, 201, origin);
      }

      // 5. POST /api/claims/sync-tracker — Staff-only (verified Firebase Custom Claim JWT)
      if (request.method === 'POST' && path === '/api/claims/sync-tracker') {
        const authHeader = request.headers.get('Authorization') || '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const user = token
          ? await verifyTokenImpl(token, env.FIREBASE_PROJECT_ID || 'agencija-za-osiguranje')
          : null;

        if (!user || (user.role !== 'agent' && user.role !== 'admin')) {
          return jsonResponse(
            { error: 'Pristup dopušten isključivo ovlaštenim zastupnicima.' },
            403,
            origin
          );
        }

        const rawBody = await request.json().catch(() => null);
        const parsed = syncTrackerSchema.safeParse(rawBody);
        if (!parsed.success) {
          return jsonResponse({ error: 'Neispravan format ažuriranja statusa.' }, 400, origin);
        }

        const refUpper = parsed.data.referenceNumber.toUpperCase();
        const kvKey = `claim:${refUpper}`;
        const raw = await env.CLAIMS_TRACKER_KV.get(kvKey);
        if (!raw) {
          return jsonResponse({ updated: false }, 404, origin);
        }

        const existing = JSON.parse(raw) as StoredClaimTrackerRecord;
        const updated: StoredClaimTrackerRecord = {
          ...existing,
          stage: parsed.data.stage,
          stageHistory: parsed.data.stageHistory,
          updatedAt: parsed.data.updatedAt,
        };

        await env.CLAIMS_TRACKER_KV.put(kvKey, JSON.stringify(updated), {
          expirationTtl: ONE_YEAR_SECONDS,
        });
        console.log(
          JSON.stringify({ event: 'claim_tracker_synced', ref: refUpper, stage: updated.stage })
        );
        return jsonResponse({ updated: true, referenceNumber: refUpper }, 200, origin);
      }

      // 6. POST /api/claims/track — Secure 2nd-factor guest FNOL status lookup (zero PII returned)
      if (request.method === 'POST' && path === '/api/claims/track') {
        const rawBody = await request.json().catch(() => null);
        const parsed = trackClaimSchema.safeParse(rawBody);
        if (!parsed.success) {
          return jsonResponse(
            { error: 'Unesite referentni broj štete i zadnje 4 znamenke OIB-a ili e-mail prijavitelja.' },
            400,
            origin
          );
        }

        const refUpper = parsed.data.referenceNumber.toUpperCase();
        const raw = await env.CLAIMS_TRACKER_KV.get(`claim:${refUpper}`);
        if (!raw) {
          return jsonResponse(
            { error: 'Prijava nije pronađena ili verifikacijski podatak ne odgovara.' },
            404,
            origin
          );
        }

        const stored = JSON.parse(raw) as StoredClaimTrackerRecord;
        const candidateHash = await hashVerificationFactor(
          pepper,
          refUpper,
          parsed.data.verificationFactor
        );
        const matched =
          constantTimeHexEquals(candidateHash, stored.oibLast4Hash) ||
          constantTimeHexEquals(candidateHash, stored.emailHash);

        if (!matched) {
          return jsonResponse(
            { error: 'Prijava nije pronađena ili verifikacijski podatak ne odgovara.' },
            404,
            origin
          );
        }

        return jsonResponse(
          {
            referenceNumber: stored.referenceNumber,
            policyNumberMasked: stored.policyNumberMasked,
            productLine: stored.productLine,
            carrierName: stored.carrierName,
            stage: stored.stage,
            stageHistory: stored.stageHistory,
            updatedAt: stored.updatedAt,
          },
          200,
          origin
        );
      }

      return jsonResponse({ error: `Nepoznata API ruta: ${path}` }, 404, origin);
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'worker_unhandled_error',
          path,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return jsonResponse({ error: 'Privremena pogreška poslužitelja.' }, 500, origin);
    }
  };
}

const defaultHandler = createWorkerHandler();

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    return defaultHandler(request, env as WorkerRuntimeEnv);
  },
} satisfies ExportedHandler<Env>;
