"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { canCreateOperational } from "@/lib/auth";
import { getCurrentAccessContext, canAccessClub, recordAudit, userHasClubRole } from "@/lib/access";
import { notifyRegionalReview, notifyAuthor } from "@/lib/notifications/events";
import { getStorage } from "@/lib/storage";
import { isUploadedFile } from "@/lib/uploaded-file";
import { getRefundForContext, getActiveRefundDocuments, getClubTrainer } from "@/lib/refunds";
import {
  isRefundReturnType, isValidRefundDocumentType, refundSlots, isRefundDocumentSetComplete,
  validateRefundRequisites, normalizeRequisitesPartial, maskDigits,
} from "@/lib/refund-documents";
import {
  MAX_REFUND_DOC_AGGREGATE, validateDeclaredRefundDoc, validateRefundSignature,
  storeRefundDocument, safeFilename, sha256Hex, refundDocError, classifyStorageError,
} from "@/lib/refund-document-storage";
import { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { isDemo } from "@/lib/demo/config";
import {
  parseDateOnly, toLocalMidnight, parseContractAmountKopeks, computeMembershipRefund, REFUND_CALC_VERSION, diffDays, fromDate,
} from "@/lib/refund-membership";
import { computePersonalTrainingRefund, isPtMethod, PT_MIN_REASON_LEN, type PtMethod } from "@/lib/refund-personal-training";
import { REFUND_V2_STATUS, refundSubmissionReadiness, validateCorrectionComment, refundCalculationFingerprint } from "@/lib/refund-workflow";
import { monthClosedError } from "@/lib/month-close";

type State = { ok: boolean; error?: string; refundId?: string };

type Ctx = NonNullable<Awaited<ReturnType<typeof getCurrentAccessContext>>>;
type RefundCtx = NonNullable<Awaited<ReturnType<typeof getRefundForContext>>>;

async function clubCompanyId(clubId: string): Promise<string | null> {
  const club = await prisma.club.findUnique({ where: { id: clubId }, select: { companyId: true } });
  return club?.companyId ?? null;
}

// Object-scoped guard for editing a v2 DRAFT: company/club (via context), role,
// author-or-regional, correct version + status. Returns an error code or the row.
async function guardEditableDraft(refundId: string): Promise<{ ok: true; ctx: Ctx; refund: RefundCtx } | { ok: false; code: string }> {
  const ctx = await getCurrentAccessContext();
  if (!ctx) return { ok: false, code: "ACCESS_DENIED" };
  const refund = await getRefundForContext(ctx, refundId); // company + allowed-clubs check
  if (!refund) return { ok: false, code: "ACCESS_DENIED" };
  if (refund.entryVersion !== 2) return { ok: false, code: "NOT_EDITABLE" };
  // Editable only while a draft OR returned for correction — never once sent
  // to regional review or handed to accounting.
  if (refund.status !== "draft" && refund.status !== "needs_correction") return { ok: false, code: "NOT_EDITABLE" };
  if (!canCreateOperational(ctx.effectiveRoles)) return { ok: false, code: "ACCESS_DENIED" };
  const isCreator = refund.createdByUserId === ctx.user.id;
  const isRegional = ctx.effectiveRoles.includes("regional_director");
  if (!isCreator && !isRegional) return { ok: false, code: "ACCESS_DENIED" };
  return { ok: true, ctx, refund };
}

/** Create a v2 refund draft with a required, validated return type. */
export async function createRefundDraft(_prev: State | undefined, formData: FormData): Promise<State> {
  const ctx = await getCurrentAccessContext();
  // v2 refunds are created (and later submitted) by a manager only.
  if (!ctx || !ctx.effectiveRoles.includes("manager")) return { ok: false, error: "Создать возврат может только управляющий." };
  const clubId = String(formData.get("clubId") ?? "").trim();
  if (!clubId || !ctx.allowedClubIds.includes(clubId) || !(await canAccessClub(ctx.user.id, clubId))) return { ok: false, error: "Нет доступа к выбранному ресторану." };
  const companyId = await clubCompanyId(clubId);
  if (!companyId || companyId !== ctx.selectedCompanyId) return { ok: false, error: "Ресторан не найден." };
  const returnType = String(formData.get("returnType") ?? "").trim();
  if (!returnType) return { ok: false, error: "Выберите тип возврата." };
  if (!isRefundReturnType(returnType)) return { ok: false, error: "Недопустимый тип возврата." };
  if (isDemo() && returnType !== "membership") return { ok: false, error: "В универсальном демо доступен возврат по договору на услуги." };

  const refund = await prisma.refund.create({
    data: { companyId, clubId, createdByUserId: ctx.user.id, entryVersion: 2, returnType, status: "draft", confidence: "low" },
    select: { id: true },
  });
  await recordAudit({ action: "refund.draft_created", entityType: "Refund", entityId: refund.id, companyId, clubId, userId: ctx.user.id, metadata: { returnType } });
  revalidatePath("/refunds");
  return { ok: true, refundId: refund.id };
}

/** Change the draft's return type; soft-remove documents whose slot is now invalid. */
export async function changeRefundType(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  const newType = String(formData.get("returnType") ?? "").trim();
  if (!isRefundReturnType(newType)) return { ok: false, error: "Недопустимый тип возврата." };
  if (isDemo() && newType !== "membership") return { ok: false, error: "Этот тип возврата не используется в демо." };
  if (newType === refund.returnType) return { ok: true, refundId };

  const validKeys = new Set(refundSlots(newType).map((s) => s.key));
  const active = await getActiveRefundDocuments(refundId);
  const toRemove = active.filter((d) => !validKeys.has(d.documentType));
  await prisma.$transaction(async (tx) => {
    for (const d of toRemove) {
      await tx.refundDocument.updateMany({ where: { id: d.id, removedAt: null }, data: { removedAt: new Date(), removedByUserId: ctx.user.id, removalReason: "type_changed", activeSlotKey: null } });
    }
    await tx.refund.update({ where: { id: refundId }, data: { returnType: newType } });
  });
  await recordAudit({ action: "refund.type_changed", entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id, metadata: { from: refund.returnType, to: newType, removedDocuments: toRemove.length } });
  revalidatePath(`/refunds/new/${refundId}`);
  return { ok: true, refundId };
}

type UploadState = { ok: boolean; error?: string; code?: string; ref?: string };

/**
 * Structured, safe server log for an upload failure (NO document content). Emits a
 * short reference id that is also shown to the user for support.
 */
function logUploadFailure(code: string, meta: Record<string, unknown>): string {
  const ref = randomBytes(4).toString("hex");
  try {
    console.warn(JSON.stringify({ scope: "refund_upload", code, ref, storageProvider: process.env.STORAGE_PROVIDER ?? "local", ...meta }));
  } catch {
    /* logging must never throw */
  }
  return ref;
}

/** Attach a reference id to a user-facing error for support. */
function uploadError(code: string, ref?: string): UploadState {
  const base = refundDocError(code);
  return { ok: false, code, ref, error: ref ? `${base} (код: ${ref})` : base };
}

/** Upload exactly one document into a slot (replaces any current active one). */
export async function uploadRefundDocument(_prev: UploadState | undefined, formData: FormData): Promise<UploadState> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;

  const documentType = String(formData.get("documentType") ?? "").trim();
  if (!refund.returnType || !isValidRefundDocumentType(refund.returnType, documentType)) return { ok: false, error: refundDocError("SLOT_INVALID") };

  const files = (formData.getAll("file") as unknown[]).filter(isUploadedFile);
  const file = files[0];
  if (!file) return { ok: false, error: refundDocError("FILE_EMPTY") };

  const declared = validateDeclaredRefundDoc(file);
  if (!declared.ok) return { ok: false, error: refundDocError(declared.code) };

  let buffer: Buffer;
  try { buffer = Buffer.from(await file.arrayBuffer()); } catch { return { ok: false, error: refundDocError("FILE_INVALID") }; }
  const sig = validateRefundSignature(buffer, file.type);
  if (!sig.ok) return { ok: false, error: refundDocError(sig.code) };

  // Aggregate cap: replacing the same slot frees its current bytes.
  const active = await getActiveRefundDocuments(refundId);
  const aggregateExcludingSlot = active.filter((d) => d.documentType !== documentType).reduce((s, d) => s + d.sizeBytes, 0);
  if (aggregateExcludingSlot + buffer.length > MAX_REFUND_DOC_AGGREGATE) return uploadError("AGGREGATE_EXCEEDED");

  // Reject the exact same file already attached in a DIFFERENT slot of this refund.
  const digest = sha256Hex(buffer);
  const dup = await prisma.refundDocument.findFirst({
    where: { refundId, removedAt: null, sha256: digest, documentType: { not: documentType } },
    select: { id: true },
  });
  if (dup) return uploadError("DUPLICATE_FILE");

  const logMeta = { userId: ctx.user.id, companyId: refund.companyId, refundId, documentType, filename: safeFilename(file.name), mime: file.type, size: buffer.length };

  let stored;
  try {
    stored = await storeRefundDocument(buffer, file.type);
  } catch (e) {
    const code = classifyStorageError(e);
    const ref = logUploadFailure(code, { ...logMeta, cause: e instanceof Error ? e.message : String(e) });
    return uploadError(code, ref);
  }

  const activeSlotKey = `${refundId}:${documentType}`;
  let created: { id: string } | null = null;
  let dbError: unknown = null;
  try {
    created = await prisma.$transaction(async (tx) => {
      // Soft-remove any current active file in this slot, then create the new
      // one. The unique activeSlotKey guarantees only ONE active per slot and
      // makes overlapping uploads safe (SQLite serializes writers).
      await tx.refundDocument.updateMany({ where: { refundId, documentType, removedAt: null }, data: { removedAt: new Date(), removedByUserId: ctx.user.id, removalReason: "replaced", activeSlotKey: null } });
      return tx.refundDocument.create({
        data: {
          refundId, companyId: refund.companyId, clubId: refund.clubId, documentType,
          storageKey: stored!.storageKey, originalFilename: file.name.slice(0, 255), safeFilename: safeFilename(file.name),
          mimeType: file.type, sizeBytes: stored!.sizeBytes, sha256: digest, uploadedByUserId: ctx.user.id, activeSlotKey,
        },
        select: { id: true },
      });
    });
  } catch (e) { created = null; dbError = e; }
  if (!created) {
    await getStorage().delete(stored.storageKey).catch(() => {}); // orphan cleanup
    // A unique clash (concurrent upload into the same slot) is a real conflict; any
    // other DB failure is an infrastructure error, not a slot conflict.
    const isConflict = dbError instanceof Prisma.PrismaClientKnownRequestError && dbError.code === "P2002";
    const code = isConflict ? "SLOT_CONFLICT" : "DATABASE_WRITE_FAILED";
    const ref = isConflict ? undefined : logUploadFailure(code, { ...logMeta, cause: dbError instanceof Error ? dbError.message : String(dbError) });
    return uploadError(code, ref);
  }
  await recordAudit({ action: "refund.document_uploaded", entityType: "RefundDocument", entityId: created.id, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id, metadata: { refundId, returnType: refund.returnType, documentType, sizeBytes: stored.sizeBytes, mimeCategory: file.type.split("/")[0] } });
  revalidatePath(`/refunds/new/${refundId}`);
  return { ok: true };
}

type RemoveState = { ok: boolean; error?: string };

/** Soft-remove one active slot document (reason required). Idempotent. */
export async function removeRefundDocument(_prev: RemoveState | undefined, formData: FormData): Promise<RemoveState> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const documentId = String(formData.get("documentId") ?? "").trim();
  const reason = String(formData.get("reason") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  if (!reason) return { ok: false, error: refundDocError("REASON_REQUIRED") };

  const doc = await prisma.refundDocument.findUnique({ where: { id: documentId }, select: { refundId: true, removedAt: true } });
  if (!doc || doc.refundId !== refundId) return { ok: false, error: refundDocError("NOT_FOUND") };
  if (doc.removedAt) return { ok: true }; // idempotent

  const res = await prisma.refundDocument.updateMany({ where: { id: documentId, removedAt: null }, data: { removedAt: new Date(), removedByUserId: ctx.user.id, removalReason: reason.slice(0, 300), activeSlotKey: null } });
  if (res.count === 0) return { ok: true }; // concurrent → idempotent
  await recordAudit({ action: "refund.document_removed", entityType: "RefundDocument", entityId: documentId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id, metadata: { refundId, reason: reason.slice(0, 120) } });
  revalidatePath(`/refunds/new/${refundId}`);
  return { ok: true };
}

/** Validate + normalize + store the five bank requisites. */
export async function saveRefundRequisites(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;

  // Draft save allows a PARTIAL requisites block (missing fields ok); a provided
  // numeric field must be well-formed. Full presence is required only at «Далее».
  const v = normalizeRequisitesPartial({
    bankRecipientName: String(formData.get("bankRecipientName") ?? ""),
    bankName: String(formData.get("bankName") ?? ""),
    bankBik: String(formData.get("bankBik") ?? ""),
    bankAccount: String(formData.get("bankAccount") ?? ""),
    bankCorrAccount: String(formData.get("bankCorrAccount") ?? ""),
  });
  if (!v.ok) return { ok: false, error: v.error };

  await prisma.refund.update({ where: { id: refundId }, data: v.data });
  await recordAudit({
    action: "refund.requisites_updated", entityType: "Refund", entityId: refundId,
    companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id,
    metadata: { bik: maskDigits(v.data.bankBik), account: maskDigits(v.data.bankAccount), corrAccount: maskDigits(v.data.bankCorrAccount) },
  });
  revalidatePath(`/refunds/new/${refundId}`);
  return { ok: true, refundId };
}

/** Soft-cancel a draft (status → canceled). Never a hard delete. */
export async function cancelRefundDraft(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  const res = await prisma.refund.updateMany({ where: { id: refundId, status: { in: ["draft", "needs_correction"] } }, data: { status: "canceled" } });
  if (res.count === 0) return { ok: false, error: refundDocError("NOT_EDITABLE") };
  await recordAudit({ action: "refund.draft_cancelled", entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id, metadata: { returnType: refund.returnType } });
  revalidatePath("/refunds");
  return { ok: true, refundId };
}

/** "Далее": require the full 4-slot set + complete requisites; then advance
 * (Phase 1 has no submit/routing/calculation — the details step is a stub). */
export async function proceedRefundDraft(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { refund } = g;
  if (!refund.returnType) return { ok: false, error: "Выберите тип возврата." };

  const active = await getActiveRefundDocuments(refundId);
  if (!isRefundDocumentSetComplete(refund.returnType, active.map((d) => d.documentType))) {
    return { ok: false, error: "Загрузите все обязательные документы." };
  }
  const req = validateRefundRequisites(refund);
  if (!req.ok) return { ok: false, error: req.error };
  return { ok: true, refundId };
}

// --- Phase 2A: membership refund calculation --------------------------------

/** Save the raw membership inputs (partial allowed) — «Сохранить черновик». */
export async function saveMembershipInputs(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  if (refund.returnType !== "membership") return { ok: false, error: "Неверный тип возврата." };

  const start = parseDateOnly(String(formData.get("serviceStartDate") ?? ""));
  const end = parseDateOnly(String(formData.get("serviceEndDate") ?? ""));
  const application = parseDateOnly(String(formData.get("applicationDate") ?? ""));
  const amountRaw = String(formData.get("contractAmount") ?? "").trim();
  const amount = amountRaw ? parseContractAmountKopeks(amountRaw) : null;
  if (amountRaw && amount === null) return { ok: false, error: "Неверный формат суммы договора." };
  const serviceNotProvided = String(formData.get("serviceNotProvided") ?? "") === "on" || String(formData.get("serviceNotProvided") ?? "") === "true";

  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: { in: ["draft", "needs_correction"] } },
    data: {
      serviceStartDate: start ? toLocalMidnight(start) : null,
      serviceEndDate: end ? toLocalMidnight(end) : null,
      applicationDate: application ? toLocalMidnight(application) : null,
      contractAmountKopeks: amount,
      serviceNotProvided,
    },
  });
  if (res.count === 0) return { ok: false, error: refundDocError("NOT_EDITABLE") };
  await recordAudit({ action: "refund.membership_details_saved", entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id, metadata: { serviceNotProvided } });
  revalidatePath(`/refunds/new/${refundId}/details`);
  return { ok: true, refundId };
}

/**
 * Compute the membership refund server-side (the ONLY source of truth) and store
 * inputs + derived values. Any client-provided derived value is ignored. Requires
 * a complete document set + valid requisites; recalc replaces prior results.
 */
export async function calculateMembershipRefund(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  if (refund.returnType !== "membership") return { ok: false, error: "Неверный тип возврата." };

  // Full document set + valid requisites are prerequisites for the calculation.
  const active = await getActiveRefundDocuments(refundId);
  if (!isRefundDocumentSetComplete("membership", active.map((d) => d.documentType))) return { ok: false, error: "Загрузите все обязательные документы." };
  if (!validateRefundRequisites(refund).ok) return { ok: false, error: "Заполните банковские реквизиты." };

  const start = parseDateOnly(String(formData.get("serviceStartDate") ?? ""));
  if (!start) return { ok: false, error: "Укажите дату начала оказания услуги." };
  const end = parseDateOnly(String(formData.get("serviceEndDate") ?? ""));
  if (!end) return { ok: false, error: "Укажите дату окончания оказания услуги." };
  const application = parseDateOnly(String(formData.get("applicationDate") ?? ""));
  if (!application) return { ok: false, error: "Укажите дату написания заявления." };
  const amount = parseContractAmountKopeks(String(formData.get("contractAmount") ?? ""));
  if (amount === null) return { ok: false, error: "Неверный формат суммы договора." };
  if (amount <= 0) return { ok: false, error: "Сумма договора должна быть больше нуля." };
  const serviceNotProvided = String(formData.get("serviceNotProvided") ?? "") === "on" || String(formData.get("serviceNotProvided") ?? "") === "true";

  const calc = computeMembershipRefund({ start, end, application, contractAmountKopeks: amount, serviceNotProvided });
  if (!calc.ok) return { ok: false, error: calc.error };

  const wasCalculated = refund.calculationVersion != null;
  const expected = String(formData.get("expectedUpdatedAt") ?? "").trim();
  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: { in: ["draft", "needs_correction"] }, ...(expected ? { updatedAt: new Date(expected) } : {}) },
    data: {
      serviceStartDate: toLocalMidnight(start), serviceEndDate: toLocalMidnight(end), applicationDate: toLocalMidnight(application),
      contractAmountKopeks: amount, serviceNotProvided,
      serviceDurationDays: calc.durationDays, refundableDays: calc.refundableDays,
      refundResultAmountKopeks: calc.resultAmountKopeks,
      // v2: the legacy amountKopeks explicitly holds the final refund result.
      amountKopeks: calc.resultAmountKopeks,
      baseRefundDueDate: toLocalMidnight(calc.base), plannedRefundDate: toLocalMidnight(calc.planned),
      dueDateAdjustmentReason: calc.adjustmentReason, calculationVersion: REFUND_CALC_VERSION,
      // Fingerprint of the operands this result was computed from — submit recomputes
      // it and blocks if the operands were edited afterwards (stale result).
      calculationInputHash: refundCalculationFingerprint({
        returnType: "membership",
        serviceStartDate: toLocalMidnight(start), serviceEndDate: toLocalMidnight(end), applicationDate: toLocalMidnight(application),
        contractAmountKopeks: amount, serviceNotProvided,
        ptContractSessionCount: null, ptUsedSessionCount: null, ptTerminationSessionPriceKopeks: null,
        ptCalculationMethod: null, ptAlternativeCalculationReason: null, ptTrainerEmployeeId: null,
      }),
    },
  });
  if (res.count === 0) return { ok: false, error: "Данные изменились в другой вкладке. Обновите страницу." };

  await recordAudit({
    action: wasCalculated ? "refund.membership_recalculated" : "refund.membership_calculated",
    entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id,
    metadata: {
      serviceStartDate: `${start.y}-${String(start.m).padStart(2, "0")}-${String(start.d).padStart(2, "0")}`,
      serviceEndDate: `${end.y}-${String(end.m).padStart(2, "0")}-${String(end.d).padStart(2, "0")}`,
      applicationDate: `${application.y}-${String(application.m).padStart(2, "0")}-${String(application.d).padStart(2, "0")}`,
      contractAmountKopeks: amount, serviceNotProvided, serviceDurationDays: calc.durationDays, refundableDays: calc.refundableDays,
      resultAmountKopeks: calc.resultAmountKopeks,
      plannedRefundDate: `${calc.planned.y}-${String(calc.planned.m).padStart(2, "0")}-${String(calc.planned.d).padStart(2, "0")}`,
      calculationVersion: REFUND_CALC_VERSION,
    },
  });
  revalidatePath(`/refunds/new/${refundId}/details`);
  return { ok: true, refundId };
}

// --- Phase 2B: personal-training refund calculation -------------------------

const parseIntStrict = (v: string): number | null => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : null);
const isoOf = (v: { y: number; m: number; d: number }) => `${v.y}-${String(v.m).padStart(2, "0")}-${String(v.d).padStart(2, "0")}`;

/** Save the raw PT inputs (partial allowed) — «Сохранить черновик». */
export async function savePersonalTrainingInputs(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  if (refund.returnType !== "personal_training") return { ok: false, error: "Неверный тип возврата." };

  const application = parseDateOnly(String(formData.get("applicationDate") ?? ""));
  const amountRaw = String(formData.get("contractAmount") ?? "").trim();
  const X = amountRaw ? parseContractAmountKopeks(amountRaw) : null;
  if (amountRaw && X === null) return { ok: false, error: "Неверный формат суммы договора." };
  const priceRaw = String(formData.get("terminationPrice") ?? "").trim();
  const V = priceRaw ? parseContractAmountKopeks(priceRaw) : null;
  if (priceRaw && V === null) return { ok: false, error: "Неверный формат стоимости услуги." };
  const nRaw = String(formData.get("contractSessions") ?? "").trim();
  const N = nRaw ? parseIntStrict(nRaw) : null;
  if (nRaw && N === null) return { ok: false, error: "Количество единиц услуги должно быть целым числом." };
  const eRaw = String(formData.get("usedSessions") ?? "").trim();
  const E = eRaw ? parseIntStrict(eRaw) : null;
  if (eRaw && E === null) return { ok: false, error: "Количество проведённых единиц услуги должно быть целым числом." };
  const serviceNotProvided = ["on", "true"].includes(String(formData.get("serviceNotProvided") ?? ""));
  const methodRaw = String(formData.get("calculationMethod") ?? "").trim();
  const method = isPtMethod(methodRaw) ? methodRaw : null;
  const reason = String(formData.get("alternativeReason") ?? "").trim().slice(0, 2000) || null;

  // Trainer (validate against the club if provided).
  const trainerId = String(formData.get("trainerEmployeeId") ?? "").trim();
  let ptTrainerEmployeeId: string | null = null, ptTrainerNameSnapshot: string | null = null;
  if (trainerId) {
    const t = await getClubTrainer(refund.clubId, trainerId);
    if (!t) return { ok: false, error: "Выбранный исполнитель недоступен для этого ресторана." };
    ptTrainerEmployeeId = t.id; ptTrainerNameSnapshot = t.fullName;
  }

  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: { in: ["draft", "needs_correction"] } },
    data: {
      applicationDate: application ? toLocalMidnight(application) : null,
      contractAmountKopeks: X, ptTerminationSessionPriceKopeks: V,
      ptContractSessionCount: N, ptUsedSessionCount: serviceNotProvided ? 0 : E,
      serviceNotProvided, ptCalculationMethod: method, ptAlternativeCalculationReason: reason,
      ...(ptTrainerEmployeeId ? { ptTrainerEmployeeId, ptTrainerNameSnapshot } : {}),
    },
  });
  if (res.count === 0) return { ok: false, error: refundDocError("NOT_EDITABLE") };
  await recordAudit({ action: "refund.pt_details_saved", entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id, metadata: { serviceNotProvided, method } });
  revalidatePath(`/refunds/new/${refundId}/details`);
  return { ok: true, refundId };
}

/** Server-authoritative PT refund calculation. Client-supplied derived values
 * (result, avg price, planned date, version, refusal text, snapshot) are ignored. */
export async function calculatePersonalTrainingRefund(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardEditableDraft(refundId);
  if (!g.ok) return { ok: false, error: refundDocError(g.code) };
  const { ctx, refund } = g;
  if (refund.returnType !== "personal_training") return { ok: false, error: "Неверный тип возврата." };

  const active = await getActiveRefundDocuments(refundId);
  if (!isRefundDocumentSetComplete("personal_training", active.map((d) => d.documentType))) return { ok: false, error: "Загрузите все обязательные документы." };
  if (!validateRefundRequisites(refund).ok) return { ok: false, error: "Заполните банковские реквизиты." };

  // Trainer (required in all cases).
  const trainerId = String(formData.get("trainerEmployeeId") ?? "").trim();
  if (!trainerId) return { ok: false, error: "Выберите исполнителя." };
  const trainer = await getClubTrainer(refund.clubId, trainerId);
  if (!trainer) return { ok: false, error: "Выбранный исполнитель недоступен для этого ресторана." };

  const application = parseDateOnly(String(formData.get("applicationDate") ?? ""));
  if (!application) return { ok: false, error: "Укажите дату написания заявления." };
  if (diffDays(application, fromDate(new Date())) > 0) return { ok: false, error: "Дата заявления не может быть в будущем." };
  const X = parseContractAmountKopeks(String(formData.get("contractAmount") ?? ""));
  if (X === null) return { ok: false, error: "Неверный формат суммы договора." };
  const V = parseContractAmountKopeks(String(formData.get("terminationPrice") ?? ""));
  if (V === null) return { ok: false, error: "Неверный формат стоимости единицы услуги." };
  const N = parseIntStrict(String(formData.get("contractSessions") ?? ""));
  if (N === null) return { ok: false, error: "Укажите количество единиц услуги по договору (целое число)." };
  const E = parseIntStrict(String(formData.get("usedSessions") ?? ""));
  if (E === null) return { ok: false, error: "Укажите количество проведённых единиц услуги (целое число)." };
  const serviceNotProvided = ["on", "true"].includes(String(formData.get("serviceNotProvided") ?? ""));
  const methodRaw = String(formData.get("calculationMethod") ?? "").trim();
  const method = (isPtMethod(methodRaw) ? methodRaw : "contract_rate") as PtMethod;
  const reason = String(formData.get("alternativeReason") ?? "").trim();
  if (!serviceNotProvided && method === "average_rate" && reason.length < PT_MIN_REASON_LEN) {
    return { ok: false, error: `Укажите причину выбора способа расчёта (не менее ${PT_MIN_REASON_LEN} символов).` };
  }

  const calc = computePersonalTrainingRefund({ contractAmountKopeks: X, contractSessions: N, usedSessions: E, terminationPriceKopeks: V, method, serviceNotProvided, application });
  if (!calc.ok) return { ok: false, error: calc.error };

  const wasPt = (refund.calculationVersion ?? "").startsWith("pt_");
  const expected = String(formData.get("expectedUpdatedAt") ?? "").trim();
  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: { in: ["draft", "needs_correction"] }, ...(expected ? { updatedAt: new Date(expected) } : {}) },
    data: {
      applicationDate: toLocalMidnight(application), contractAmountKopeks: X, serviceNotProvided,
      ptTrainerEmployeeId: trainer.id, ptTrainerNameSnapshot: trainer.fullName,
      ptContractSessionCount: N, ptUsedSessionCount: serviceNotProvided ? 0 : E, ptTerminationSessionPriceKopeks: V,
      ptCalculationMethod: calc.mode, ptAlternativeCalculationReason: calc.mode === "average_rate" ? reason.slice(0, 2000) : null,
      ptRawResultKopeks: calc.rawResultKopeks, ptRefundUnavailableReason: calc.unavailableReason, ptRefusalDraftText: calc.refusalDraftText,
      refundResultAmountKopeks: calc.resultAmountKopeks,
      // A negative (unavailable) result never becomes a stored negative amount.
      amountKopeks: calc.unavailable ? 0 : (calc.resultAmountKopeks ?? 0),
      baseRefundDueDate: toLocalMidnight(calc.base), plannedRefundDate: toLocalMidnight(calc.planned),
      dueDateAdjustmentReason: calc.adjustmentReason, calculationVersion: calc.calculationVersion,
      // Fingerprint of the operands this result was computed from — submit recomputes
      // it and blocks if the operands were edited afterwards (stale result).
      calculationInputHash: refundCalculationFingerprint({
        returnType: "personal_training",
        serviceStartDate: null, serviceEndDate: null, applicationDate: toLocalMidnight(application),
        contractAmountKopeks: X, serviceNotProvided,
        ptContractSessionCount: N, ptUsedSessionCount: serviceNotProvided ? 0 : E, ptTerminationSessionPriceKopeks: V,
        ptCalculationMethod: calc.mode, ptAlternativeCalculationReason: calc.mode === "average_rate" ? reason.slice(0, 2000) : null,
        ptTrainerEmployeeId: trainer.id,
      }),
    },
  });
  if (res.count === 0) return { ok: false, error: "Данные возврата изменились. Обновите страницу и повторите расчёт." };

  await recordAudit({
    action: calc.unavailable ? "refund.pt_unavailable_calculated" : wasPt ? "refund.pt_recalculated" : "refund.pt_calculated",
    entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id,
    metadata: {
      trainerUserId: trainer.id, trainerNameSnapshot: trainer.fullName, applicationDate: isoOf(application),
      contractAmountKopeks: X, contractSessionCount: N, usedSessionCount: serviceNotProvided ? 0 : E, terminationSessionPriceKopeks: V,
      calculationMethod: calc.mode, resultAmountKopeks: calc.resultAmountKopeks, rawResultKopeks: calc.rawResultKopeks,
      calculationVersion: calc.calculationVersion, plannedRefundDate: isoOf(calc.planned),
    },
  });
  revalidatePath(`/refunds/new/${refundId}/details`);
  return { ok: true, refundId };
}

// --- Phase 3A: manual review workflow (submit → regional → accounting) -------

/** Manager (author) submits a ready v2 refund for regional review. Idempotent +
 * concurrency-safe: a conditional status update means only one transition wins. */
export async function submitRefundToRegional(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const ctx = await getCurrentAccessContext();
  if (!ctx) return { ok: false, error: "Нет доступа." };
  const refund = await getRefundForContext(ctx, refundId); // company + club scope
  if (!refund) return { ok: false, error: "Возврат не найден или нет доступа." };
  if (refund.entryVersion !== 2) return { ok: false, error: "Возврат недоступен для отправки." };
  if (!ctx.effectiveRoles.includes("manager")) return { ok: false, error: "Отправить возврат может только управляющий." };
  if (refund.createdByUserId !== ctx.user.id) return { ok: false, error: "Отправить возврат может только его автор." };
  if (refund.status !== REFUND_V2_STATUS.DRAFT && refund.status !== REFUND_V2_STATUS.NEEDS_CORRECTION) {
    return { ok: false, error: refund.status === REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW ? "Возврат уже отправлен." : "Статус возврата уже изменён. Обновите страницу." };
  }

  const active = await getActiveRefundDocuments(refundId);
  const ready = refundSubmissionReadiness(refund, active.map((d) => d.documentType));
  if (!ready.ok) return { ok: false, error: ready.error };

  // Staleness guard: the stored result must match the CURRENT operands. If the
  // manager edited an operand (e.g. via "Сохранить черновик") after calculating,
  // the fingerprint recomputed from the row no longer matches the one captured at
  // calculation → the result is stale and must be recomputed before submitting.
  // Skipped only for legacy calculations made before this fingerprint existed (null).
  if (refund.calculationInputHash && refund.calculationInputHash !== refundCalculationFingerprint(refund)) {
    return { ok: false, error: "Данные изменились. Выполните расчёт повторно." };
  }

  const wasCorrection = refund.status === REFUND_V2_STATUS.NEEDS_CORRECTION;
  const now = new Date();
  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: { in: [REFUND_V2_STATUS.DRAFT, REFUND_V2_STATUS.NEEDS_CORRECTION] } },
    data: { status: REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW, regionalReviewRequestedAt: now, submittedByManagerId: ctx.user.id },
  });
  if (res.count === 0) return { ok: false, error: "Статус возврата уже изменён. Обновите страницу." };

  await recordAudit({
    action: wasCorrection ? "refund.resubmitted_to_regional" : "refund.submitted_to_regional",
    entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id,
    metadata: { previousStatus: refund.status, newStatus: REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW, amountKopeks: refund.amountKopeks, returnType: refund.returnType, calculationVersion: refund.calculationVersion, regionalReviewRequestedAt: now.toISOString() },
  });
  // Notify the regional director(s) that a refund awaits review (best-effort).
  await notifyRegionalReview({ resourceType: "refund", resourceId: refundId, companyId: refund.companyId, clubId: refund.clubId, amountKopeks: refund.amountKopeks, actorUserId: ctx.user.id, isResubmit: wasCorrection });
  revalidatePath("/refunds");
  revalidatePath(`/refunds/${refundId}`);
  revalidatePath(`/refunds/new/${refundId}/details`);
  return { ok: true, refundId };
}

// Guard for a regional review action: scope + active regional access to the club.
async function guardRegionalReview(refundId: string): Promise<{ ok: true; ctx: Ctx; refund: RefundCtx } | { ok: false; error: string }> {
  const ctx = await getCurrentAccessContext();
  if (!ctx) return { ok: false, error: "Нет доступа." };
  const refund = await getRefundForContext(ctx, refundId);
  if (!refund) return { ok: false, error: "Возврат не найден или нет доступа." };
  if (refund.entryVersion !== 2) return { ok: false, error: "Возврат недоступен." };
  if (!(await userHasClubRole(ctx.user.id, refund.clubId, ["regional_director"]))) {
    return { ok: false, error: "Согласовать возврат может только региональный директор этого ресторана." };
  }
  return { ok: true, ctx, refund };
}

/** Regional director approves → hand to accounting. Conditional (one winner). */
export async function approveRefundByRegional(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardRegionalReview(refundId);
  if (!g.ok) return { ok: false, error: g.error };
  const { ctx, refund } = g;
  if (refund.status === REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS) return { ok: false, error: "Возврат уже согласован и находится в бухгалтерии." };
  if (refund.status !== REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW) return { ok: false, error: "Статус возврата уже изменён. Обновите страницу." };

  const now = new Date();
  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW },
    data: { status: REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS, regionalReviewedAt: now, regionalReviewedByUserId: ctx.user.id, accountingStartedAt: now, refundDate: refund.refundDate ?? now },
  });
  if (res.count === 0) return { ok: false, error: "Статус возврата уже изменён. Обновите страницу." };

  const base = { entityType: "Refund" as const, entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id };
  await recordAudit({ action: "refund.approved_by_regional", ...base, metadata: { previousStatus: REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW, newStatus: REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS, amountKopeks: refund.amountKopeks, returnType: refund.returnType, regionalReviewedAt: now.toISOString() } });
  await recordAudit({ action: "refund.sent_to_accounting", ...base, metadata: { newStatus: REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS, accountingStartedAt: now.toISOString(), calculationVersion: refund.calculationVersion } });
  // Notify the refund author that the regional approved it (best-effort).
  await notifyAuthor({ resourceType: "refund", resourceId: refundId, companyId: refund.companyId, clubId: refund.clubId, amountKopeks: refund.amountKopeks, authorUserId: refund.createdByUserId, actorUserId: ctx.user.id, event: "approved" });
  revalidatePath("/refunds");
  revalidatePath(`/refunds/${refundId}`);
  return { ok: true, refundId };
}

/** Regional director returns for correction (comment required). Conditional. */
export async function returnRefundForCorrection(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const g = await guardRegionalReview(refundId);
  if (!g.ok) return { ok: false, error: g.error };
  const { ctx, refund } = g;
  if (refund.status !== REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW) return { ok: false, error: "Статус возврата уже изменён. Обновите страницу." };
  const comment = validateCorrectionComment(String(formData.get("comment") ?? ""));
  if (!comment.ok) return { ok: false, error: comment.error };

  const now = new Date();
  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW },
    data: { status: REFUND_V2_STATUS.NEEDS_CORRECTION, regionalReviewedAt: now, regionalReviewedByUserId: ctx.user.id, regionalCorrectionComment: comment.value },
  });
  if (res.count === 0) return { ok: false, error: "Статус возврата уже изменён. Обновите страницу." };

  await recordAudit({
    action: "refund.returned_for_correction", entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id,
    metadata: { previousStatus: REFUND_V2_STATUS.PENDING_REGIONAL_REVIEW, newStatus: REFUND_V2_STATUS.NEEDS_CORRECTION, commentLength: comment.value.length, returnType: refund.returnType },
  });
  // Notify the refund author it was returned (best-effort; comment NOT included).
  await notifyAuthor({ resourceType: "refund", resourceId: refundId, companyId: refund.companyId, clubId: refund.clubId, amountKopeks: refund.amountKopeks, authorUserId: refund.createdByUserId, actorUserId: ctx.user.id, event: "returned" });
  revalidatePath("/refunds");
  revalidatePath(`/refunds/${refundId}`);
  revalidatePath(`/refunds/new/${refundId}/details`);
  return { ok: true, refundId };
}

// --- Phase 3B: accountant marks a regional-approved v2 refund PAID ------------

const parsePaidAt = (raw: string): Date => {
  const t = raw.trim();
  if (!t) return new Date();
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? new Date() : d;
};

/**
 * The single financial button for a v2 refund: the accountant (or chief accountant)
 * marks a regional-approved refund PAID, choosing the legal entity that pays it and
 * the payment date. Server-enforced: role (accountant/chief only), scope + object
 * ownership, entryVersion=2, status=accounting_in_progress, a complete document set
 * and a finished positive calculation, a legal entity that is ACTIVE and linked to
 * THIS club, and the closed-month guard. Compare-and-set makes a double click a
 * no-op (0 rows). No Expense row is created — analytics reads paid refunds directly.
 */
export async function payRefundV2(_prev: State | undefined, formData: FormData): Promise<State> {
  const refundId = String(formData.get("refundId") ?? "").trim();
  const ctx = await getCurrentAccessContext();
  if (!ctx) return { ok: false, error: "Нет доступа." };
  // Accounting contour ONLY (accountant + chief, since chief expands to accountant).
  // Owner / GD / regional / manager / marketer can never pay.
  if (!ctx.effectiveRoles.includes("accountant")) {
    return { ok: false, error: "Отметить возврат оплаченным может только бухгалтер." };
  }
  const refund = await getRefundForContext(ctx, refundId); // company + club + manager-own scope
  if (!refund) return { ok: false, error: "Возврат не найден или нет доступа." };
  if (refund.entryVersion !== 2) return { ok: false, error: "Оплата доступна только для нового процесса возврата." };
  if (refund.status !== REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS) {
    return { ok: false, error: refund.status === "paid" ? "Возврат уже оплачен." : "Возврат ещё не согласован для оплаты." };
  }

  // Legal entity: chosen by the accountant, validated to be ACTIVE, of THIS company,
  // and linked to THIS club via an active ClubLegalEntity. No foreign/archived LE.
  const legalEntityId = String(formData.get("legalEntityId") ?? "").trim();
  if (!legalEntityId) return { ok: false, error: "Выберите юридическое лицо для оплаты." };
  const linked = await prisma.clubLegalEntity.findFirst({
    where: { clubId: refund.clubId, legalEntityId, isActive: true, legalEntity: { isActive: true, companyId: refund.companyId } },
    select: { id: true },
  });
  if (!linked) return { ok: false, error: "Выберите активное юрлицо, привязанное к этому ресторану." };

  // Payment date (defaults to today) — same closed-month guard as everywhere else.
  const paidAt = parsePaidAt(String(formData.get("paidAt") ?? ""));
  const closed = await monthClosedError(refund.companyId, refund.clubId, paidAt);
  if (closed) return { ok: false, error: closed };

  // Defence-in-depth: the document set + calculation must still be complete/positive.
  const active = await getActiveRefundDocuments(refundId);
  if (!refund.returnType || !isRefundDocumentSetComplete(refund.returnType, active.map((d) => d.documentType))) {
    return { ok: false, error: "Набор документов неполон — оплата невозможна." };
  }
  if (!refund.calculationVersion || refund.refundResultAmountKopeks == null || refund.refundResultAmountKopeks <= 0 || refund.amountKopeks <= 0) {
    return { ok: false, error: "Расчёт возврата не завершён или равен нулю." };
  }

  const paymentComment = String(formData.get("paymentComment") ?? "").trim().slice(0, 500) || null;

  // Compare-and-set: only a still-accounting_in_progress v2 refund flips to paid; a
  // duplicate/parallel request updates 0 rows → no second payment.
  const res = await prisma.refund.updateMany({
    where: { id: refundId, status: REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS, entryVersion: 2 },
    data: { status: "paid", paidAt, legalEntityId, paidByUserId: ctx.user.id, paymentComment },
  });
  if (res.count === 0) return { ok: false, error: "Возврат уже оплачен или его статус изменился." };

  await recordAudit({
    action: "refund.paid",
    entityType: "Refund", entityId: refundId, companyId: refund.companyId, clubId: refund.clubId, userId: ctx.user.id,
    metadata: {
      previousStatus: REFUND_V2_STATUS.ACCOUNTING_IN_PROGRESS, newStatus: "paid", entryVersion: 2,
      amountKopeks: refund.amountKopeks, legalEntityId, paidAt: paidAt.toISOString(), returnType: refund.returnType,
    },
  });

  // Paid refund now counts as an expense (category "refunds") via the existing
  // status:"paid" analytics/budget filters — refresh those views. No Expense row.
  revalidatePath("/refunds");
  revalidatePath(`/refunds/${refundId}`);
  revalidatePath("/analytics");
  revalidatePath("/dashboard");
  revalidatePath("/budgets");
  return { ok: true, refundId };
}
