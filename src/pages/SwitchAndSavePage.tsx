import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  FileText,
  Upload,
} from 'lucide-react';
import { BRAND_CONFIG } from '../config/brand';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../i18n/LanguageContext';
import { PRODUCT_CATALOG } from '../i18n/translations';
import { agencyRepository } from '../services/agencyRepository';
import { analyzeUploadedPolicyFile } from '../services/aiService';
import {
  ExtractedPolicyFields,
  ProductLine,
  SwitchAnalysisRecord,
} from '../types/domain';
import {
  isValidCroatianPhone,
  isValidEmail,
  normalizeCroatianPhone,
} from '../utils/croatianValidators';
import { addDaysIso, formatDateHr, formatEur } from '../utils/formatters';
import { buildCompetingOffersFromExtracted } from '../utils/pricingEngine';
import { SwitchDocumentIllustration } from '../components/illustrations/EditorialIllustrations';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { useToast } from '../components/ui/Toast';

export const SwitchAndSavePage: React.FC = () => {
  const { user } = useAuth();
  const { language, t } = useLanguage();
  const { showToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [uploadedFileMeta, setUploadedFileMeta] = useState<{
    name: string;
    size: number;
    parsedVia: 'gemini_ai' | 'local_analyzer';
    confidenceScore: number;
    lowConfidenceFields: string[];
    warnings: string[];
    storagePath?: string;
    storageUrl?: string;
    degradedNotice?: string;
  } | null>(null);

  const [fields, setFields] = useState<ExtractedPolicyFields | null>(null);
  const [customerName, setCustomerName] = useState(user?.fullName ?? '');
  const [customerEmail, setCustomerEmail] = useState(user?.email ?? '');
  const [customerPhone, setCustomerPhone] = useState(user?.phone ?? '');
  const [formError, setFormError] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [savedRecord, setSavedRecord] = useState<SwitchAnalysisRecord | null>(null);

  useEffect(() => {
    if (!user) return;
    setCustomerName((prev) => prev || user.fullName);
    setCustomerEmail((prev) => prev || user.email);
    setCustomerPhone((prev) => prev || user.phone);
  }, [user]);

  const processFile = async (file: File) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
    if (file.type && !allowed.includes(file.type)) {
      showToast(
        t('Podržani formati su PDF, JPG, PNG i WEBP (do 10 MB).', 'Supported formats: PDF, JPG, PNG, WEBP (up to 10 MB).'),
        'error'
      );
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showToast(
        t('Datoteka je prevelika. Maksimalna veličina iznosi 10 MB.', 'File is too large. Maximum size is 10 MB.'),
        'error'
      );
      return;
    }

    setIsAnalyzing(true);
    setSavedRecord(null);
    setFormError('');
    try {
      const result = await analyzeUploadedPolicyFile(file, language);
      setUploadedFileMeta({
        name: file.name,
        size: file.size,
        parsedVia: result.parsedVia,
        confidenceScore: result.confidenceScore,
        lowConfidenceFields: result.lowConfidenceFields,
        warnings: result.warnings,
        storagePath: result.storagePath,
        storageUrl: result.storageUrl,
        degradedNotice: result.degradedNotice,
      });
      const rawInsurer = (result.extracted.insurer || '').trim();
      const matchedPartner = BRAND_CONFIG.partnerInsurers.find((p) => {
        const token = p.name.split(' ')[0]!.toLowerCase();
        return rawInsurer.toLowerCase().includes(token);
      });
      setFields({
        ...result.extracted,
        insurer: matchedPartner ? matchedPartner.name : rawInsurer ? 'Ostalo osiguranje' : BRAND_CONFIG.partnerInsurers[1]!.name,
      });
      showToast(
        result.parsedVia === 'gemini_ai'
          ? t('Polica je obrađena pomoću Gemini OCR-a. Provjerite izdvojena polja.', 'Policy extracted via Gemini OCR. Please verify the fields below.')
          : t('Polica je učitana — molimo provjerite i dopunite označena polja.', 'Policy loaded — please verify and confirm the flagged fields.'),
        'success'
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) void processFile(file);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void processFile(file);
  };

  const runSamplePolicy = () => {
    const sampleBlob = new Blob(['Sample Croatia Auto Kasko Policy 2026'], { type: 'application/pdf' });
    const sampleFile = new File([sampleBlob], 'croatia-auto-kasko-polica-2026.pdf', {
      type: 'application/pdf',
    });
    void processFile(sampleFile);
  };

  // Real multi-carrier Pricing Engine computation (never a flat 0.84 multiplier)
  const pricedComparison = useMemo(() => {
    if (!fields) return null;
    const safeFields: ExtractedPolicyFields = {
      ...fields,
      currentAnnualPremium:
        Number.isFinite(fields.currentAnnualPremium) && fields.currentAnnualPremium > 0
          ? fields.currentAnnualPremium
          : 0,
      deductible:
        typeof fields.deductible === 'number' && Number.isFinite(fields.deductible)
          ? Math.max(0, fields.deductible)
          : 0,
      areaSqm:
        typeof fields.areaSqm === 'number' && Number.isFinite(fields.areaSqm) && fields.areaSqm >= 15
          ? fields.areaSqm
          : 70,
    };
    return buildCompetingOffersFromExtracted(safeFields, language);
  }, [fields, language]);

  const estimatedNewPremium = pricedComparison?.estimatedNewAnnualPremium ?? 0;
  const estimatedSavings = pricedComparison?.estimatedAnnualSavings ?? 0;
  const reminderDate = fields ? addDaysIso(fields.expiryDate, -30) : '';

  const isLowConfidence = (fieldName: string) =>
    Boolean(uploadedFileMeta?.lowConfidenceFields.includes(fieldName));

  const handleRequestCompetingOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fields || !uploadedFileMeta) return;
    setFormError('');

    if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.expiryDate)) {
      setFormError(
        t('Unesite ispravan datum isteka police (skadencu).', 'Enter a valid policy expiry date.')
      );
      return;
    }
    if (!Number.isFinite(fields.currentAnnualPremium) || fields.currentAnnualPremium < 10) {
      setFormError(
        t(
          'Unesite trenutnu godišnju premiju (najmanje 10 €).',
          'Enter your current annual premium (at least €10).'
        )
      );
      return;
    }
    if (customerName.trim().length < 3) {
      setFormError(t('Unesite ime i prezime.', 'Enter your full name.'));
      return;
    }
    if (!isValidEmail(customerEmail)) {
      setFormError(t('Unesite ispravnu e-mail adresu.', 'Enter a valid e-mail address.'));
      return;
    }
    if (!isValidCroatianPhone(customerPhone)) {
      setFormError(
        t(
          'Unesite važeći hrvatski broj telefona (npr. +385 91 234 5678).',
          'Enter a valid Croatian phone number (e.g. +385 91 234 5678).'
        )
      );
      return;
    }

    const sanitizedExtracted: ExtractedPolicyFields = {
      ...fields,
      currentAnnualPremium: Math.round(fields.currentAnnualPremium * 100) / 100,
      deductible:
        typeof fields.deductible === 'number' && Number.isFinite(fields.deductible)
          ? Math.max(0, fields.deductible)
          : undefined,
      areaSqm:
        fields.productLine === 'imovina' &&
        typeof fields.areaSqm === 'number' &&
        Number.isFinite(fields.areaSqm)
          ? Math.max(5, Math.min(10000, fields.areaSqm))
          : undefined,
    };

    setIsSaving(true);
    try {
      const saved = await agencyRepository.saveSwitchAnalysis({
        userId: user?.uid,
        fileName: uploadedFileMeta.name,
        fileSizeBytes: uploadedFileMeta.size,
        storagePath: uploadedFileMeta.storagePath,
        storageUrl: uploadedFileMeta.storageUrl,
        parsedVia: uploadedFileMeta.parsedVia,
        confidenceScore: uploadedFileMeta.confidenceScore,
        warnings: uploadedFileMeta.warnings,
        extractedPolicy: sanitizedExtracted,
        estimatedNewAnnualPremium: estimatedNewPremium,
        estimatedAnnualSavings: estimatedSavings,
        reminderScheduledFor: reminderDate,
        customerName: customerName.trim(),
        customerEmail: customerEmail.trim(),
        customerPhone: normalizeCroatianPhone(customerPhone),
      });
      setSavedRecord(saved);
      showToast(
        t(
          `Zahtjev ${saved.referenceNumber} je spremljen i podsjetnik je zakazan.`,
          `Analysis ${saved.referenceNumber} saved and renewal reminder scheduled.`
        ),
        'success'
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : t('Spremanje analize nije uspjelo.', 'Failed to save policy analysis.');
      setFormError(msg);
      showToast(msg, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="bg-canvas py-14 sm:py-20">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12">
        {/* Editorial Page Header */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
          <div className="lg:col-span-8 space-y-3">
            <p className="text-xs font-semibold uppercase tracking-widest text-accent">
              {t('Usporedi i uštedi', 'Switch & Save')}
            </p>
            <h1 className="font-display text-4xl sm:text-5xl text-ink leading-tight">
              {t(
                'Već imaš policu? Pošalji nam je i pronaći ćemo bolju ponudu.',
                'Already insured? Upload your policy and let us beat it.'
              )}
            </h1>
            <p className="text-base text-ink-secondary leading-relaxed">
              {t(
                'Učitajte PDF ili fotografiju svoje trenutne police. Izdvojit ćemo ključne uvjete, usporediti ih kroz naš aktuarski model kod 7 hrvatskih osiguratelja i postaviti podsjetnik 30 dana prije isteka (skadence).',
                'Upload a PDF or photo of your current policy. We extract key coverage fields, run real multi-carrier comparisons across 7 Croatian insurers, and schedule a renewal reminder 30 days before expiry.'
              )}
            </p>
          </div>
          <div className="hidden lg:flex lg:col-span-4 justify-end">
            <SwitchDocumentIllustration />
          </div>
        </div>

        {/* Upload Dropzone */}
        <section className="rounded-editorial bg-canvas-warm border border-hairline p-6 sm:p-10">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`rounded-editorial border-2 border-dashed bg-canvas p-8 sm:p-12 text-center transition-colors ${
              isDragging ? 'border-accent bg-accent-soft/40' : 'border-hairline-strong'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,image/jpeg,image/png,image/webp"
              onChange={handleFileChange}
              className="hidden"
              aria-label={t('Učitaj postojeću policu', 'Upload existing policy')}
            />
            <div className="max-w-md mx-auto space-y-4">
              <div className="w-12 h-12 mx-auto rounded-full bg-canvas-warm border border-hairline flex items-center justify-center text-ink">
                <Upload className="w-5 h-5" strokeWidth={1.5} />
              </div>
              <div>
                <h2 className="font-sans text-base font-semibold text-ink">
                  {isAnalyzing
                    ? t('Analiziramo dokument vaše police...', 'Analyzing your policy document...')
                    : t('Povucite PDF, JPG ili PNG police ovdje', 'Drop your policy PDF, JPG, or PNG here')}
                </h2>
                <p className="text-xs text-ink-muted mt-1">
                  {t(
                    'Podržani su svi hrvatski osiguratelji • Do 10 MB • Zaštićeno GDPR standardom',
                    'All Croatian insurers supported • Max 10 MB • Encrypted GDPR storage'
                  )}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                <Button isLoading={isAnalyzing} onClick={() => fileInputRef.current?.click()}>
                  {t('Odaberi datoteku', 'Choose file')}
                </Button>
                <Button variant="outline" onClick={runSamplePolicy} disabled={isAnalyzing}>
                  {t('Testiraj s oglednom policom', 'Try with sample policy')}
                </Button>
              </div>
            </div>
          </div>
        </section>

        {/* Extracted Fields + Real Pricing Engine Competing Offers */}
        {fields && uploadedFileMeta && pricedComparison ? (
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-step">
            {/* Editable Extracted Policy Fields */}
            <div className="lg:col-span-7 rounded-editorial bg-canvas border border-hairline p-6 sm:p-8 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-hairline">
                <div className="flex items-center gap-2 text-sm font-semibold text-ink min-w-0">
                  <FileText className="w-4 h-4 text-accent shrink-0" strokeWidth={1.5} />
                  <span className="truncate">{uploadedFileMeta.name}</span>
                </div>
                <Badge variant={uploadedFileMeta.parsedVia === 'gemini_ai' ? 'accent' : 'warning'}>
                  {uploadedFileMeta.parsedVia === 'gemini_ai'
                    ? `Gemini AI OCR (${Math.round(uploadedFileMeta.confidenceScore * 100)}%)`
                    : t('Ručna provjera polja', 'Manual field verification')}
                </Badge>
              </div>

              {uploadedFileMeta.warnings.length > 0 || uploadedFileMeta.degradedNotice ? (
                <div className="rounded-lg bg-amber-50 border border-amber-200 p-3.5 text-xs text-ink space-y-1">
                  <div className="flex items-center gap-1.5 font-semibold text-status-warning">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{t('Polja označena za ručnu provjeru', 'Fields flagged for verification')}</span>
                  </div>
                  {uploadedFileMeta.warnings.map((w, i) => (
                    <p key={i} className="text-ink-secondary">
                      • {w}
                    </p>
                  ))}
                </div>
              ) : null}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-ink">
                    {t('Trenutni osiguratelj', 'Current insurer')}
                  </label>
                  <select
                    value={fields.insurer}
                    onChange={(e) => setFields({ ...fields, insurer: e.target.value })}
                    className="w-full h-11 rounded-lg border border-hairline-strong bg-canvas px-3 text-sm text-ink focus:outline-none focus:border-accent"
                  >
                    {BRAND_CONFIG.partnerInsurers.map((p) => (
                      <option key={p.id} value={p.name}>
                        {p.name}
                      </option>
                    ))}
                    <option value="Ostalo osiguranje">{t('Drugi osiguratelj', 'Other insurer')}</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-ink">
                    {t('Vrsta osiguranja', 'Insurance line')}
                  </label>
                  <select
                    value={fields.productLine}
                    onChange={(e) =>
                      setFields({ ...fields, productLine: e.target.value as ProductLine })
                    }
                    className="w-full h-11 rounded-lg border border-hairline-strong bg-canvas px-3 text-sm text-ink focus:outline-none focus:border-accent"
                  >
                    {PRODUCT_CATALOG.map((p) => (
                      <option key={p.id} value={p.id}>
                        {language === 'en' ? p.nameEn : p.nameHr}
                      </option>
                    ))}
                  </select>
                </div>

                <Input
                  label={
                    isLowConfidence('policyNumber')
                      ? t('Broj police (provjerite)', 'Policy number (verify)')
                      : t('Broj police', 'Policy number')
                  }
                  placeholder={t('Unesite broj police', 'Enter policy number')}
                  value={fields.policyNumber}
                  onChange={(e) => setFields({ ...fields, policyNumber: e.target.value })}
                  className={isLowConfidence('policyNumber') ? 'border-status-warning' : ''}
                  tabular
                />

                <Input
                  label={
                    isLowConfidence('expiryDate')
                      ? t('Datum isteka (provjerite)', 'Expiry date (verify)')
                      : t('Datum isteka police (skadenca)', 'Policy expiry date')
                  }
                  type="date"
                  value={fields.expiryDate}
                  onChange={(e) => setFields({ ...fields, expiryDate: e.target.value })}
                  className={isLowConfidence('expiryDate') ? 'border-status-warning' : ''}
                  tabular
                />

                <Input
                  label={
                    isLowConfidence('currentAnnualPremium')
                      ? t('Trenutna godišnja premija € (provjerite)', 'Current annual premium € (verify)')
                      : t('Trenutna godišnja premija (€)', 'Current annual premium (€)')
                  }
                  type="number"
                  min={10}
                  step={5}
                  value={Number.isNaN(fields.currentAnnualPremium) ? '' : fields.currentAnnualPremium}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setFields({
                      ...fields,
                      currentAnnualPremium: raw === '' ? Number.NaN : Number(raw),
                    });
                  }}
                  className={isLowConfidence('currentAnnualPremium') ? 'border-status-warning' : ''}
                  tabular
                />

                <Input
                  label={t('Franšiza (€)', 'Deductible (€)')}
                  type="number"
                  min={0}
                  step={50}
                  value={
                    fields.deductible === undefined || Number.isNaN(fields.deductible)
                      ? ''
                      : fields.deductible
                  }
                  onChange={(e) => {
                    const raw = e.target.value;
                    setFields({
                      ...fields,
                      deductible: raw === '' ? Number.NaN : Math.max(0, Number(raw)),
                    });
                  }}
                  tabular
                />

                {fields.productLine === 'auto' ? (
                  <Input
                    label={t('Registracija (opcionalno)', 'License plate (optional)')}
                    placeholder="ZG-1234-AB"
                    value={fields.vehiclePlate ?? ''}
                    onChange={(e) =>
                      setFields({ ...fields, vehiclePlate: e.target.value.toUpperCase() })
                    }
                    tabular
                  />
                ) : null}

                {fields.productLine === 'imovina' ? (
                  <Input
                    label={t('Površina (m²)', 'Property area (m²)')}
                    type="number"
                    min={15}
                    max={500}
                    value={
                      fields.areaSqm === undefined || Number.isNaN(fields.areaSqm)
                        ? ''
                        : fields.areaSqm
                    }
                    onChange={(e) => {
                      const raw = e.target.value;
                      setFields({
                        ...fields,
                        areaSqm: raw === '' ? Number.NaN : Number(raw),
                      });
                    }}
                    tabular
                  />
                ) : null}
              </div>

              {/* Real Competing Offers Preview from Pricing Engine */}
              <div className="pt-4 border-t border-hairline space-y-2.5">
                <div className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                  {t('Konkurentske ponude iz kalkulatora (uživo)', 'Live competing carrier offers')}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {pricedComparison.competingOffers.slice(0, 3).map((offer) => (
                    <div
                      key={offer.carrierId}
                      className="rounded-lg border border-hairline bg-canvas-warm/70 p-3 tabular-nums"
                    >
                      <div className="text-xs font-bold text-ink">{offer.carrierShortName}</div>
                      <div className="text-base font-bold text-ink mt-0.5">
                        {formatEur(offer.annualPrice)}
                      </div>
                      <div className="text-[11px] text-ink-muted">{offer.rating}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Right: Savings Card & Competing Offer Request */}
            <div className="lg:col-span-5 rounded-editorial bg-canvas-warm border border-hairline p-6 sm:p-8 space-y-6">
              <div className="space-y-1">
                <p className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                  {t('Procijenjena godišnja ušteda', 'Estimated annual savings')}
                </p>
                <div
                  className={`text-4xl font-bold tabular-nums ${
                    estimatedSavings > 0 ? 'text-status-success' : 'text-ink'
                  }`}
                >
                  {estimatedSavings > 0
                    ? formatEur(estimatedSavings)
                    : t('Već imate odličnu cijenu', 'Competitive rate')}
                </div>
                <p className="text-xs text-ink-secondary tabular-nums">
                  {t('Najpovoljnija konkurentska tarifa:', 'Best competing rate:')}{' '}
                  <strong>{formatEur(estimatedNewPremium)}</strong>{' '}
                  {t('umjesto', 'vs.')} {formatEur(fields.currentAnnualPremium)}
                </p>
              </div>

              <div className="rounded-lg bg-canvas border border-hairline p-3.5 flex items-start gap-2.5 text-xs text-ink-secondary">
                <CalendarClock className="w-4 h-4 text-accent shrink-0 mt-0.5" strokeWidth={1.5} />
                <span>
                  {t('Automatski podsjetnik prije isteka zakazujemo za', 'Automatic renewal reminder scheduled for')}{' '}
                  <strong className="text-ink tabular-nums">{formatDateHr(reminderDate)}</strong>{' '}
                  {t('(30 dana prije skadence).', '(30 days before expiry).')}
                </span>
              </div>

              {savedRecord ? (
                <div className="rounded-editorial bg-emerald-50 border border-emerald-200 p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2 className="w-5 h-5 text-status-success shrink-0 mt-0.5" />
                    <div className="text-xs text-ink space-y-1">
                      <p className="font-semibold">
                        {t(
                          `Analiza ${savedRecord.referenceNumber} je zaprimljena!`,
                          `Analysis ${savedRecord.referenceNumber} saved!`
                        )}
                      </p>
                      <p className="text-ink-secondary">
                        {t(
                          'Zastupnik priprema konkurentnu ponudu i podsjetit će vas prije isteka police.',
                          'A licensed advisor is preparing your competing offer and renewal reminder.'
                        )}
                      </p>
                    </div>
                  </div>
                  <Link
                    to={`/izracun/${fields.productLine}`}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-accent hover:underline"
                  >
                    <span>{t('Odmah pogledaj usporedbu uživo', 'Open live quote comparison')}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
              ) : (
                <form onSubmit={handleRequestCompetingOffer} className="space-y-3">
                  <Input
                    label={t('Ime i prezime *', 'Full name *')}
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Ana Horvat"
                  />
                  <Input
                    label={t('E-mail za dostavu ponude *', 'E-mail for quote delivery *')}
                    type="email"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    placeholder="ana@email.hr"
                  />
                  <Input
                    label={t('Mobitel *', 'Phone *')}
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="+385 91 234 5678"
                    tabular
                  />
                  {formError ? (
                    <p role="alert" className="text-xs font-medium text-status-danger">
                      {formError}
                    </p>
                  ) : null}
                  <Button type="submit" fullWidth size="lg" isLoading={isSaving}>
                    {t('Zatraži bolju ponudu i podsjetnik', 'Request Competing Offer & Reminder')}
                  </Button>
                </form>
              )}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
};
