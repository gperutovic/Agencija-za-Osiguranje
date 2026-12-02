import { describe, expect, it } from 'vitest';
import { createWorkerHandler, WorkerRuntimeEnv } from '../index.js';

function createMemoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

function makeEnv(kv = createMemoryKv()): WorkerRuntimeEnv {
  return {
    CLAIMS_TRACKER_KV: kv,
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    FIREBASE_PROJECT_ID: 'agencija-za-osiguranje',
    BRAND_NAME: 'Vedro',
    LEGAL_NAME: 'Vedro d.o.o. za zastupanje u osiguranju',
    HANFA_REGISTRATION: 'HR-HANFA-ZO-2026-0412',
    GEMINI_API_KEY: 'test-key-mocked',
    TRACKER_PEPPER: 'unit-test-pepper-1234',
  };
}

describe('Vedro Cloudflare Worker API', () => {
  it('returns health check with CORS header for allowed origin', async () => {
    const handler = createWorkerHandler();
    const req = new Request('https://vedro-api.workers.dev/api/health', {
      headers: { Origin: 'https://agencija-za-osiguranje.web.app' },
    });
    const res = await handler(req, makeEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://agencija-za-osiguranje.web.app');
    const body = (await res.json()) as { status: string; model: string };
    expect(body.status).toBe('ok');
    expect(body.model).toBe('gemini-3.5-flash-lite');
  });

  it('rejects disallowed CORS origins with 403', async () => {
    const handler = createWorkerHandler();
    const req = new Request('https://vedro-api.workers.dev/api/health', {
      headers: { Origin: 'https://evil.example.com' },
    });
    const res = await handler(req, makeEnv());
    expect(res.status).toBe(403);
  });

  it('returns live structured Gemini response from POST /api/ai/advisor', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      reply: 'Šteta na krovu od pada drona na Braču može se pokriti policom imovine (pad letjelice) ili preko odgovornosti vlasnika drona.',
                      recommendedProductLine: 'imovina',
                      shouldOfferEscalation: true,
                      suggestedCard: {
                        type: 'coverage_comparison',
                        title: 'Osiguranje doma i krovišta',
                        subtitle: 'Pokriće pada letjelica, oluje i potresa',
                        bullets: ['Pad letjelica i dronova', 'Oluja i tuča'],
                      },
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const handler = createWorkerHandler({ fetchImpl: mockFetch });
    const req = new Request('https://vedro-api.workers.dev/api/ai/advisor', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://agencija-za-osiguranje.web.app',
      },
      body: JSON.stringify({
        question: 'Susjedov dron je razbio crijep na Braču, pokriva li to osiguranje?',
        language: 'hr',
        history: [],
      }),
    });

    const res = await handler(req, makeEnv());
    expect(res.status).toBe(200);
    const data = (await res.json()) as { source: string; recommendedProductLine: string; reply: string };
    expect(data.source).toBe('gemini');
    expect(data.recommendedProductLine).toBe('imovina');
    expect(data.reply).toContain('Braču');
  });

  it('parses multipart PDF policy via Gemini OCR and returns competing carrier offers', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      insurer: 'CROATIA OSIGURANJE d.d.',
                      productLine: 'auto',
                      policyNumber: 'CRO-AO-2026-991122',
                      expiryDate: '2027-01-15',
                      currentAnnualPremium: 690,
                      bonusPercent: 50,
                      deductible: 150,
                      vehiclePlate: 'ZG-1234-AB',
                      confidenceScore: 0.94,
                      lowConfidenceFields: [],
                      warnings: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const handler = createWorkerHandler({ fetchImpl: mockFetch });
    const form = new FormData();
    form.append('file', new File(['%PDF-1.4 mock'], 'polica.pdf', { type: 'application/pdf' }));
    form.append('language', 'hr');

    const req = new Request('https://vedro-api.workers.dev/api/ai/parse-policy', {
      method: 'POST',
      headers: { Origin: 'https://agencija-za-osiguranje.web.app' },
      body: form,
    });

    const res = await handler(req, makeEnv());
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      parsedVia: string;
      extracted: { insurer: string; policyNumber: string };
      competingOffers: Array<{ carrierName: string }>;
    };
    expect(data.parsedVia).toBe('gemini_ai');
    expect(data.extracted.insurer).toBe('Croatia osiguranje d.d.');
    expect(data.extracted.policyNumber).toBe('CRO-AO-2026-991122');
    expect(data.competingOffers.length).toBeGreaterThan(0);
    expect(data.competingOffers.every((o) => !o.carrierName.includes('Croatia'))).toBe(true);
  });

  it('registers zero-PII FNOL tracker and enforces 2nd-factor hash verification', async () => {
    const kv = createMemoryKv();
    const env = makeEnv(kv);
    const handler = createWorkerHandler();

    const regReq = new Request('https://vedro-api.workers.dev/api/claims/register-tracker', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        referenceNumber: 'STETA-2026-7721',
        policyNumber: 'GEN-AO-2026-441082',
        productLine: 'auto',
        carrierName: 'Generali osiguranje d.d.',
        last4Oib: '5152',
        email: 'ana@example.hr',
        stageHistory: [
          { stage: 'received', note: 'Zaprimljeno', timestamp: '2026-12-02T10:00:00.000Z' },
        ],
        updatedAt: '2026-12-02T10:00:00.000Z',
      }),
    });
    const regRes = await handler(regReq, env);
    expect(regRes.status).toBe(201);

    // Raw PII must NOT exist in KV value
    const storedRaw = await kv.get('claim:STETA-2026-7721');
    expect(storedRaw).not.toContain('ana@example.hr');
    expect(storedRaw).not.toContain('5152');
    expect(storedRaw).not.toContain('441082');

    // Wrong 2nd factor -> 404
    const badRes = await handler(
      new Request('https://vedro-api.workers.dev/api/claims/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ referenceNumber: 'STETA-2026-7721', verificationFactor: '9999' }),
      }),
      env
    );
    expect(badRes.status).toBe(404);

    // Valid 2nd factor (last 4 OIB) -> 200 with masked policy number and zero PII
    const okRes = await handler(
      new Request('https://vedro-api.workers.dev/api/claims/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ referenceNumber: 'STETA-2026-7721', verificationFactor: '5152' }),
      }),
      env
    );
    expect(okRes.status).toBe(200);
    const tracked = (await okRes.json()) as Record<string, unknown>;
    expect(tracked.referenceNumber).toBe('STETA-2026-7721');
    expect(tracked.policyNumberMasked).toBe('GEN-••••082');
    expect(tracked).not.toHaveProperty('email');
    expect(tracked).not.toHaveProperty('oibLast4Hash');
  });
});
