import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { FUNCTIONS_REGION, RESEND_API_KEY } from '../config.js';
import {
  buildClaimReceiptEmail,
  buildClaimStatusUpdateEmail,
  buildComplaintReceiptEmail,
  buildComplaintResolvedEmail,
  buildEndorsementCompletedEmail,
  buildPolicyIssuedEmail,
  buildQuoteReceiptEmail,
  buildRenewalReminderEmail,
  buildSwitchReceiptEmail,
  sendTransactionalEmail,
} from '../services/emailService.js';

const STAGE_LABELS_HR: Record<string, string> = {
  received: 'Zaprimljeno',
  insurer_review: 'U obradi kod osiguratelja',
  assessment: 'Procjena',
  paid: 'Isplaćeno',
};

/**
 * Updates Cloud Storage customMetadata.ownerUid so storage.rules `isResourceOwnerByMetadata()`
 * immediately allows newly-linked clients to inspect files they originally uploaded as guests.
 */
async function assignStorageOwnerMetadata(
  storagePaths: Array<string | undefined>,
  ownerUid: string
): Promise<void> {
  const validPaths = storagePaths.filter(
    (p): p is string => typeof p === 'string' && p.length > 0 && !p.includes('..')
  );
  if (validPaths.length === 0) return;

  try {
    const bucket = getStorage().bucket();
    await Promise.all(
      validPaths.map(async (storagePath) => {
        try {
          const file = bucket.file(storagePath);
          const [exists] = await file.exists();
          if (!exists) return;
          const [meta] = await file.getMetadata();
          const existingCustom = (meta.metadata ?? {}) as Record<string, string>;
          if (existingCustom.ownerUid === ownerUid) return;
          await file.setMetadata({
            metadata: {
              ...existingCustom,
              ownerUid,
            },
          });
        } catch {
          // Ignore individual Storage metadata failures
        }
      })
    );
  } catch {
    // Ignore when Storage bucket is not initialized
  }
}

/**
 * Resolves a registered client's UID by policyNumber, OIB, or email so guest submissions
 * automatically appear inside their /moj-profil portal.
 * Ignores provisional `pending-*` policy UIDs so real Firebase Auth UIDs are preferred.
 */
export async function findMatchingUserUid(params: {
  policyNumber?: string;
  oib?: string;
  email?: string;
}): Promise<string | null> {
  const db = getFirestore();

  if (params.policyNumber) {
    const polSnap = await db
      .collection('policies')
      .where('policyNumber', '==', params.policyNumber.trim().toUpperCase())
      .limit(1)
      .get();
    if (!polSnap.empty) {
      const uid = polSnap.docs[0]!.data().userId;
      if (typeof uid === 'string' && uid.length > 0 && !uid.startsWith('pending-')) {
        return uid;
      }
    }
  }

  if (params.oib && /^\d{11}$/.test(params.oib.trim())) {
    const userByOib = await db
      .collection('users')
      .where('oib', '==', params.oib.trim())
      .limit(1)
      .get();
    if (!userByOib.empty) return userByOib.docs[0]!.id;
  }

  if (params.email && params.email.includes('@')) {
    const userByEmail = await db
      .collection('users')
      .where('email', '==', params.email.trim().toLowerCase())
      .limit(1)
      .get();
    if (!userByEmail.empty) return userByEmail.docs[0]!.id;
  }

  return null;
}

export const onQuoteCreated = onDocumentCreated(
  {
    document: 'quotes/{quoteId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();

    if (!data.userId) {
      const matchedUid = await findMatchingUserUid({
        oib: data.customer?.oib,
        email: data.customer?.email,
      });
      if (matchedUid) {
        await snap.ref.update({ userId: matchedUid, updatedAt: new Date().toISOString() });
      }
    }

    if (data.customer?.email) {
      await sendTransactionalEmail(
        buildQuoteReceiptEmail({
          to: data.customer.email,
          customerName: data.customer.fullName || 'Poštovani',
          referenceNumber: data.referenceNumber || snap.id,
          carrierName: data.selectedOffer?.carrierName || 'Partnerski osiguratelj',
          annualPriceEur: Number(data.selectedOffer?.annualPrice || 0),
          productLine: String(data.productLine || 'osiguranje'),
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onSwitchAnalysisCreated = onDocumentCreated(
  {
    document: 'switch_analyses/{analysisId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();

    if (!data.userId && data.customerEmail) {
      const matchedUid = await findMatchingUserUid({ email: data.customerEmail });
      if (matchedUid) {
        await snap.ref.update({ userId: matchedUid, updatedAt: new Date().toISOString() });
        await assignStorageOwnerMetadata([data.storagePath], matchedUid);
      }
    }

    if (data.customerEmail) {
      await sendTransactionalEmail(
        buildSwitchReceiptEmail({
          to: data.customerEmail,
          customerName: data.customerName || 'Poštovani',
          referenceNumber: data.referenceNumber || snap.id,
          insurer: data.extractedPolicy?.insurer || 'Postojeći osiguratelj',
          estimatedSavingsEur: Number(data.estimatedAnnualSavings || 0),
          reminderDate: String(data.reminderScheduledFor || ''),
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onClaimCreated = onDocumentCreated(
  {
    document: 'claims/{claimId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();

    if (!data.userId) {
      const matchedUid = await findMatchingUserUid({
        policyNumber: data.policyNumber,
        oib: data.claimantOib,
        email: data.claimantEmail,
      });
      if (matchedUid) {
        await snap.ref.update({ userId: matchedUid, updatedAt: new Date().toISOString() });
        const paths = Array.isArray(data.attachments)
          ? data.attachments.map((a: { storagePath?: string }) => a?.storagePath)
          : [];
        await assignStorageOwnerMetadata(paths, matchedUid);
      }
    }

    if (data.claimantEmail) {
      await sendTransactionalEmail(
        buildClaimReceiptEmail({
          to: data.claimantEmail,
          claimantName: data.claimantName || 'Poštovani',
          referenceNumber: data.referenceNumber || snap.id,
          policyNumber: data.policyNumber || '',
          carrierName: data.carrierName || '',
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onClaimUpdated = onDocumentUpdated(
  {
    document: 'claims/{claimId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    const stageChanged = before.stage !== after.stage;
    const historyGrew =
      Array.isArray(after.stageHistory) &&
      Array.isArray(before.stageHistory) &&
      after.stageHistory.length > before.stageHistory.length;

    if ((stageChanged || historyGrew) && after.claimantEmail) {
      const latestEntry = Array.isArray(after.stageHistory)
        ? after.stageHistory[after.stageHistory.length - 1]
        : null;
      await sendTransactionalEmail(
        buildClaimStatusUpdateEmail({
          to: after.claimantEmail,
          claimantName: after.claimantName || 'Poštovani',
          referenceNumber: after.referenceNumber || event.params.claimId,
          stageLabel: STAGE_LABELS_HR[after.stage] || String(after.stage),
          note: latestEntry?.note || 'Status vaše prijave je ažuriran.',
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onComplaintCreated = onDocumentCreated(
  {
    document: 'complaints/{complaintId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();

    if (data.email) {
      await sendTransactionalEmail(
        buildComplaintReceiptEmail({
          to: data.email,
          fullName: data.fullName || 'Poštovani',
          protocolNumber: data.protocolNumber || snap.id,
          statutoryDeadlineDate: String(data.statutoryDeadlineDate || ''),
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onComplaintUpdated = onDocumentUpdated(
  {
    document: 'complaints/{complaintId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    if (before.status !== 'resolved' && after.status === 'resolved' && after.email) {
      await sendTransactionalEmail(
        buildComplaintResolvedEmail({
          to: after.email,
          fullName: after.fullName || 'Poštovani',
          protocolNumber: after.protocolNumber || event.params.complaintId,
          resolutionNotes:
            after.resolutionNotes || 'Vaš prigovor je obrađen i riješen od strane naše agencije.',
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onPolicyCreated = onDocumentCreated(
  {
    document: 'policies/{policyId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();
    const userId = typeof data.userId === 'string' ? data.userId : '';
    if (!userId || userId.startsWith('pending-')) return;

    const db = getFirestore();
    const userSnap = await db.collection('users').doc(userId).get();
    const clientEmail = userSnap.data()?.email;
    if (typeof clientEmail === 'string' && clientEmail.includes('@')) {
      await sendTransactionalEmail(
        buildPolicyIssuedEmail({
          to: clientEmail,
          clientName: String(data.clientName || 'Poštovani'),
          policyNumber: String(data.policyNumber || snap.id),
          carrierName: String(data.carrierName || ''),
          assetSummary: String(data.assetSummary || ''),
          expiryDate: String(data.expiryDate || ''),
        }),
        RESEND_API_KEY.value()
      );
    }
  }
);

export const onPolicyUpdated = onDocumentUpdated(
  {
    document: 'policies/{policyId}',
    region: FUNCTIONS_REGION,
    secrets: [RESEND_API_KEY],
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    const db = getFirestore();
    const getClientEmail = async (): Promise<string | null> => {
      if (typeof after.userId !== 'string' || !after.userId || after.userId.startsWith('pending-')) {
        return null;
      }
      const userSnap = await db.collection('users').doc(after.userId).get();
      const email = userSnap.data()?.email;
      return typeof email === 'string' && email.includes('@') ? email : null;
    };

    if (before.renewalReminderSentAt !== after.renewalReminderSentAt && after.renewalReminderSentAt) {
      const clientEmail = await getClientEmail();
      if (clientEmail) {
        await sendTransactionalEmail(
          buildRenewalReminderEmail({
            to: clientEmail,
            clientName: after.clientName || 'Poštovani',
            policyNumber: after.policyNumber || event.params.policyId,
            carrierName: after.carrierName || '',
            expiryDate: String(after.expiryDate || ''),
            assetSummary: after.assetSummary || '',
          }),
          RESEND_API_KEY.value()
        );
      }
    }

    // Notify client whenever an agent completes a requested policy endorsement
    const beforeEnds = Array.isArray(before.endorsements)
      ? (before.endorsements as Array<{ id?: string; status?: string }>)
      : [];
    const afterEnds = Array.isArray(after.endorsements)
      ? (after.endorsements as Array<{
          id?: string;
          status?: string;
          summary?: string;
          agentNote?: string;
          resolvedBy?: string;
        }>)
      : [];

    const newlyCompleted = afterEnds.filter((e) => {
      if (e.status !== 'completed' || !e.id) return false;
      const prev = beforeEnds.find((b) => b.id === e.id);
      return prev && prev.status !== 'completed';
    });

    if (newlyCompleted.length > 0) {
      const clientEmail = await getClientEmail();
      if (clientEmail) {
        for (const end of newlyCompleted) {
          await sendTransactionalEmail(
            buildEndorsementCompletedEmail({
              to: clientEmail,
              clientName: String(after.clientName || 'Poštovani'),
              policyNumber: String(after.policyNumber || event.params.policyId),
              summary: String(end.summary || 'Izmjena police'),
              agentNote: typeof end.agentNote === 'string' ? end.agentNote : undefined,
              resolvedBy: typeof end.resolvedBy === 'string' ? end.resolvedBy : undefined,
            }),
            RESEND_API_KEY.value()
          );
        }
      }
    }
  }
);

/**
 * When a new client registers, backfill any prior guest quotes, claims, switch analyses,
 * and provisional `pending-{oib}` policies onto their real Firebase Auth UID.
 */
export const onUserCreated = onDocumentCreated(
  {
    document: 'users/{uid}',
    region: FUNCTIONS_REGION,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const uid = event.params.uid;
    const data = snap.data();
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    const oib = typeof data.oib === 'string' ? data.oib.trim() : '';
    const db = getFirestore();
    const nowIso = new Date().toISOString();

    // 1. Migrate provisional pending-{oib} policies
    if (/^\d{11}$/.test(oib)) {
      const pendingPolicies = await db
        .collection('policies')
        .where('userId', '==', `pending-${oib}`)
        .limit(50)
        .get();
      for (const polDoc of pendingPolicies.docs) {
        await polDoc.ref.update({ userId: uid, updatedAt: nowIso });
        await assignStorageOwnerMetadata([polDoc.data().policyPdfPath], uid);
      }
    }

    // 2. Link unlinked guest claims matching OIB or email
    if (/^\d{11}$/.test(oib)) {
      const claimsByOib = await db.collection('claims').where('claimantOib', '==', oib).limit(50).get();
      for (const cDoc of claimsByOib.docs) {
        const cData = cDoc.data();
        if (!cData.userId) {
          await cDoc.ref.update({ userId: uid, updatedAt: nowIso });
          const paths = Array.isArray(cData.attachments)
            ? cData.attachments.map((a: { storagePath?: string }) => a?.storagePath)
            : [];
          await assignStorageOwnerMetadata(paths, uid);
        }
      }
    }

    if (email) {
      const claimsByEmail = await db.collection('claims').where('claimantEmail', '==', email).limit(50).get();
      for (const cDoc of claimsByEmail.docs) {
        const cData = cDoc.data();
        if (!cData.userId) {
          await cDoc.ref.update({ userId: uid, updatedAt: nowIso });
          const paths = Array.isArray(cData.attachments)
            ? cData.attachments.map((a: { storagePath?: string }) => a?.storagePath)
            : [];
          await assignStorageOwnerMetadata(paths, uid);
        }
      }

      // 3. Link unlinked guest quotes & switch analyses matching email
      const quotesByEmail = await db
        .collection('quotes')
        .where('customer.email', '==', email)
        .limit(50)
        .get();
      for (const qDoc of quotesByEmail.docs) {
        if (!qDoc.data().userId) {
          await qDoc.ref.update({ userId: uid, updatedAt: nowIso });
        }
      }

      const switchesByEmail = await db
        .collection('switch_analyses')
        .where('customerEmail', '==', email)
        .limit(50)
        .get();
      for (const swDoc of switchesByEmail.docs) {
        const swData = swDoc.data();
        if (!swData.userId) {
          await swDoc.ref.update({ userId: uid, updatedAt: nowIso });
          await assignStorageOwnerMetadata([swData.storagePath], uid);
        }
      }
    }
  }
);

/**
 * When an existing user later adds or updates their 11-digit Croatian OIB in Profile Settings,
 * backfill any provisional `pending-{oib}` policies and unlinked guest claims onto their UID.
 */
export const onUserUpdated = onDocumentUpdated(
  {
    document: 'users/{uid}',
    region: FUNCTIONS_REGION,
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after) return;

    const prevOib = typeof before.oib === 'string' ? before.oib.trim() : '';
    const nextOib = typeof after.oib === 'string' ? after.oib.trim() : '';
    if (prevOib === nextOib || !/^\d{11}$/.test(nextOib)) return;

    const uid = event.params.uid;
    const db = getFirestore();
    const nowIso = new Date().toISOString();

    const pendingPolicies = await db
      .collection('policies')
      .where('userId', '==', `pending-${nextOib}`)
      .limit(50)
      .get();
    for (const polDoc of pendingPolicies.docs) {
      await polDoc.ref.update({ userId: uid, updatedAt: nowIso });
      await assignStorageOwnerMetadata([polDoc.data().policyPdfPath], uid);
    }

    const claimsByOib = await db.collection('claims').where('claimantOib', '==', nextOib).limit(50).get();
    for (const cDoc of claimsByOib.docs) {
      const cData = cDoc.data();
      if (!cData.userId) {
        await cDoc.ref.update({ userId: uid, updatedAt: nowIso });
        const paths = Array.isArray(cData.attachments)
          ? cData.attachments.map((a: { storagePath?: string }) => a?.storagePath)
          : [];
        await assignStorageOwnerMetadata(paths, uid);
      }
    }
  }
);
