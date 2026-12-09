import type { Prisma } from "@prisma/client";
import { randomUUID, createHash } from "node:crypto";
import { demoConfig, DEMO_ROLES, type DemoRole } from "./config";
import { derivedInvoiceStatus } from "@/lib/invoice-payments";
import { calcSalaryByShifts, aggregateCalculation } from "@/lib/payroll/calc";
import { demoReceiptPdf } from "./document";
import { EXP } from "@/lib/expense-simplified";
import { invoiceFinancialFingerprint, invoiceFinancialSnapshot } from "@/lib/invoices";
import { EXPENSE_CATEGORY_OPTIONS } from "@/lib/expenses";

export const DEMO_DAYS = 8; // 1–8 декабря 2026
export const DEMO_MONTH_DAYS = 31;
// Монетарные значения — в копейках. Синтетический набор «Сфера»: рестораны, выручка кухни/бара/доставки,
// план месяца, фискальные возвраты, остаток наличных и бюджеты. Всё согласовано проверкой demo-fixtures-math.
export const DEMO_BRANCHES = [
  { name: "Центральный", net: 235_000_000, plan: 840_000_000, returns: 1_500_000, cashShare: 0.16, mix: [52, 33], cash: 30_000_000, employees: 20,
    staff: { manager: 1, administrator: 2, night_manager: 1, waiter: 7, bartender: 3, cook: 4, kitchen_staff: 2 },
    budgets: { consumables: 290_000_000, rent: 130_000_000, household: 16_000_000, utilities: 26_000_000, salary: 230_000_000, advertising: 8_000_000, maintenance: 12_000_000 },
    cashExpenses: [["consumables", 1_800_000], ["household", 600_000], ["consumables", 1_200_000], ["household", 400_000], ["consumables", 900_000]],
    invoices: [
      { title: "Мясо и рыба", category: "consumables", amount: 42_000_000, paid: 42_000_000, due: 5 },
      { title: "Овощи, зелень, молочная продукция", category: "consumables", amount: 21_000_000, paid: 0, due: 12 },
      { title: "Напитки и бар", category: "consumables", amount: 19_000_000, paid: 0, due: 14 },
    ], rentPlan: 130_000_000, utilitiesPlan: 26_000_000 },
  { name: "Северный", net: 150_000_000, plan: 570_000_000, returns: 1_000_000, cashShare: 0.2, mix: [58, 27], cash: 22_000_000, employees: 16,
    staff: { manager: 1, administrator: 1, night_manager: 1, waiter: 5, bartender: 2, cook: 4, kitchen_staff: 2 },
    budgets: { consumables: 175_000_000, rent: 90_000_000, household: 11_000_000, utilities: 18_000_000, salary: 160_000_000, advertising: 5_000_000, maintenance: 8_000_000 },
    cashExpenses: [["consumables", 1_300_000], ["household", 400_000], ["consumables", 900_000], ["household", 300_000], ["consumables", 600_000]],
    invoices: [
      { title: "Мясо и рыба", category: "consumables", amount: 28_500_000, paid: 28_500_000, due: 5 },
      { title: "Овощи, зелень, молочная продукция", category: "consumables", amount: 14_000_000, paid: 0, due: 11 },
      { title: "Напитки и бар", category: "consumables", amount: 12_000_000, paid: 0, due: 15 },
    ], rentPlan: 90_000_000, utilitiesPlan: 18_000_000 },
  { name: "Южный", net: 92_000_000, plan: 450_000_000, returns: 800_000, cashShare: 0.24, mix: [60, 22], cash: 20_000_000, employees: 12,
    staff: { manager: 1, administrator: 1, night_manager: 0, waiter: 4, bartender: 2, cook: 3, kitchen_staff: 1 },
    budgets: { consumables: 135_000_000, rent: 78_000_000, household: 9_000_000, utilities: 14_000_000, salary: 120_000_000, advertising: 4_000_000, maintenance: 6_000_000 },
    cashExpenses: [["consumables", 1_400_000], ["household", 400_000], ["consumables", 900_000], ["household", 300_000], ["consumables", 600_000]],
    invoices: [
      { title: "Мясо и рыба", category: "consumables", amount: 20_500_000, paid: 20_500_000, due: 5 },
      { title: "Овощи, зелень, молочная продукция", category: "consumables", amount: 11_000_000, paid: 0, due: 13 },
      { title: "Закупка алкоголя к новогоднему сезону", category: "consumables", amount: 52_000_000, paid: 0, due: 13 },
    ], rentPlan: 78_000_000, utilitiesPlan: 14_000_000 },
] as const;
export type DemoStaffPosition = "manager" | "administrator" | "night_manager" | "waiter" | "bartender" | "cook" | "kitchen_staff";
// Месячный оклад (копейки) и норма смен.
export const DEMO_POSITION_BASE: Record<DemoStaffPosition, number> = {
  manager: 12_000_000, administrator: 7_000_000, night_manager: 6_000_000, waiter: 4_500_000, bartender: 5_500_000, cook: 6_500_000, kitchen_staff: 4_000_000,
};
export const DEMO_SHIFTS_DONE = 4;
export const DEMO_SHIFT_NORM = 15;
// Доли выручки: кухня / бар / доставка (проценты); остаток — доставка.
const at = (day: number) => new Date(`2026-12-${String(day).padStart(2, "0")}T12:00:00Z`);
const part = (total: number, index: number, count: number) => Math.floor(total / count) + (index < total % count ? 1 : 0);

/** Only called inside the admission transaction, on the guarded demo database.
 * No seed.ts bootstrap, common password, production data or external calls.
 */
export async function seedDemoTenant(tx: Prisma.TransactionClient) {
  demoConfig();
  for (const category of EXPENSE_CATEGORY_OPTIONS) await tx.expenseCategory.upsert({ where: { key: category.key }, update: {}, create: { key: category.key, name: category.label, isSystem: true } });
  const company = await tx.company.create({ data: { name: "Сфера (демо)", cashCanonicalCutoverAt: at(1), payrollAdvanceDay: 15, payrollFinalDay: 25, payrollWeekendRule: "shift_earlier", payrollTimezone: "Europe/Moscow" } });
  const companyId = company.id;
  const users = {} as Record<DemoRole, string>;
  for (const role of DEMO_ROLES) {
    const user = await tx.user.create({ data: {
      email: `${randomUUID()}@visitor.invalid`, name: `Демо · ${role}`, role,
      passwordHash: null, emailVerifiedAt: new Date(),
    } });
    users[role] = user.id;
    if (role !== "manager") await tx.companyUserAccess.create({ data: { companyId, userId: user.id, role } });
  }
  const creator = users.manager;
  const clubs: string[] = [];
  for (const [index, branch] of DEMO_BRANCHES.entries()) {
    const club = await tx.club.create({ data: { companyId, name: branch.name, city: "Демоград" } });
    clubs.push(club.id);
    const clubId = club.id;
    const legal = await tx.legalEntity.create({ data: { companyId, type: "ooo", name: `ООО «Сфера ${index + 1}» (вымышленное)`, comment: "Синтетическое юрлицо; банковские реквизиты отсутствуют" } });
    const legalEntityId = legal.id;
    const common = { companyId, clubId, legalEntityId };
    await tx.clubLegalEntity.create({ data: { clubId, legalEntityId } });
    const ip = await tx.legalEntity.create({ data: { companyId, type: "ip", name: `ИП «Сфера ${index + 1}» (вымышленное)`, comment: "Только синтетическая касса; настоящих реквизитов нет" } });
    await tx.clubLegalEntity.create({ data: { clubId, legalEntityId: ip.id } });
    // Manager can switch only between branches of this visitor's tenant.
    if (index === 0) await tx.clubUserAccess.create({ data: { clubId, userId: creator, role: "manager" } });
    await tx.clubUserAccess.create({ data: { clubId, userId: users.regional_director, role: "regional_director" } });
    await tx.salesPlan.create({ data: { companyId, clubId, month: "2026-12", planType: "total", targetAmountKopeks: branch.plan, createdByUserId: users.general_director } });
    for (const [planType, targetAmountKopeks] of [["subscriptions", Math.round(branch.plan * .6)], ["personal_training", Math.round(branch.plan * .25)]] as const) {
      await tx.salesPlan.create({ data: { companyId, clubId, month: "2026-12", planType, targetAmountKopeks, createdByUserId: users.general_director } });
    }
    await tx.balanceSnapshot.create({ data: { ...common, snapshotDate: at(1), actualBalanceKopeks: branch.cash, createdById: users.accountant, comment: "Синтетический входящий остаток" } });
    const connection = await tx.ofdConnection.create({ data: { companyId, legalEntityId, provider: "taxcom", displayName: `${branch.name} · синтетические чеки (без интеграции)`, serverBaseUrl: "https://ofd.invalid", authType: "demo", isActive: false, createdByUserId: users.owner } });
    // 45 receipts and 45 fiscal returns. Aggregates are derived from those rows.
    // Internal refund applications below are separate entities, never deducted here.
    for (let d = 0; d < DEMO_DAYS; d++) {
      const date = `2026-12-${String(d + 1).padStart(2, "0")}`;
      const returned = part(branch.returns, d, DEMO_DAYS);
      const net = part(branch.net, d, DEMO_DAYS);
      for (const [operationType, total] of [["income", net + returned], ["income_return", returned]] as const) {
        const cash = Math.floor(total * branch.cashShare);
        const receipt = await tx.ofdReceiptImport.create({ data: {
          ...common, connectionId: connection.id, provider: "taxcom", fnNumber: `DEMO-${index + 1}`,
          fiscalDocumentNumber: (d + 1) * 2 + (operationType === "income" ? 0 : 1), operationType,
          receiptDate: at(d + 1), totalKopeks: total, cashKopeks: cash, electronicKopeks: total - cash,
          dedupeKey: `${companyId}:${clubId}:${date}:${operationType}`, source: "synthetic-demo",
        } });
        for (const [category, weight] of [["membership", branch.mix[0]], ["personal_training", branch.mix[1]], ["group_training", 100 - branch.mix[0] - branch.mix[1]]] as const) {
          const kitchen = Math.floor(total * branch.mix[0] / 100), bar = Math.floor(total * branch.mix[1] / 100);
          const amount = category === "group_training" ? total - kitchen - bar : category === "membership" ? kitchen : bar;
          const label = { membership: "Кухня", personal_training: "Бар", group_training: "Доставка" }[category];
          await tx.ofdReceiptItem.create({ data: { ...common, receiptImportId: receipt.id, provider: "taxcom", date, fnNumber: `DEMO-${index + 1}`, fdNumber: receipt.fiscalDocumentNumber, lineIndex: weight,
            itemName: `${label} (демо)`, normalizedItemName: `${label} (демо)`.toLowerCase(), totalKopeks: amount, priceKopeks: amount,
            operationType, revenueCategoryCode: category, revenueCategoryName: label, itemKey: `${receipt.id}:${category}` } });
        }
      }
      const receipts = await tx.ofdReceiptImport.findMany({ where: { companyId, clubId, receiptDate: at(d + 1) } });
      const income = receipts.find((r) => r.operationType === "income")!;
      const ret = receipts.find((r) => r.operationType === "income_return")!;
      await tx.ofdDailySalesSummary.create({ data: { ...common, provider: "taxcom", date, summaryKey: `${companyId}:${clubId}:${date}`,
        incomeTotalKopeks: income.totalKopeks, incomeCashKopeks: income.cashKopeks, incomeElectronicKopeks: income.electronicKopeks,
        returnTotalKopeks: ret.totalKopeks, returnCashKopeks: ret.cashKopeks, returnElectronicKopeks: ret.electronicKopeks,
        netTotalKopeks: income.totalKopeks - ret.totalKopeks, receiptCount: 1, returnReceiptCount: 1 } });
      for (const category of ["membership", "personal_training", "group_training"]) {
        const items = await tx.ofdReceiptItem.findMany({ where: { companyId, clubId, date, revenueCategoryCode: category } });
        const i = items.find((r) => r.operationType === "income")!;
        const r = items.find((r) => r.operationType === "income_return")!;
        await tx.ofdRevenueCategoryDailySummary.create({ data: { ...common, provider: "taxcom", date, categoryCode: category, categoryName: i.revenueCategoryName,
          incomeTotalKopeks: i.totalKopeks, returnTotalKopeks: r.totalKopeks, netTotalKopeks: i.totalKopeks - r.totalKopeks,
          itemCount: 2, receiptCount: 2, summaryKey: `${companyId}:${clubId}:${date}:${category}` } });
      }
    }
    // Признаваемые расходы ресторана = счета поставщиков (в полном объёме, когда согласованы) + проверенные расходы из кассы.
    // Черновик зарплаты и ожидающие согласования операции не учитываются повторно.
    const pdf = demoReceiptPdf();
    const attach = async (expenseId: string, uploader: string, day: number) => tx.expenseDocument.create({ data: { companyId, clubId, expenseId, storageKey: `expense-docs/dede${createHash("sha256").update(expenseId).digest("hex").slice(4)}.pdf`, originalFilename: "synthetic-demo.pdf", safeFilename: "synthetic-demo.pdf", mimeType: "application/pdf", sizeBytes: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex"), uploadedByUserId: uploader, storageProvider: "local", verificationStatus: "verified", verifiedAt: at(day) } });
    for (const [d, [category, amountKopeks]] of branch.cashExpenses.entries()) await tx.expense.create({ data: { ...common, createdByUserId: creator, paidByUserId: creator,
      amountKopeks, category, expenseDate: at(2 + d), status: "verified", entryVersion: 2,
      paymentMethod: d % 2 ? "cash" : "bank", vendorName: category === "consumables" ? `Рынок и мелкие поставщики ${d + 1} (вымышленные)` : `Хоз. магазин ${d + 1} (вымышленный)`,
      generatedTitle: category === "consumables" ? "Срочная закупка продуктов (демо)" : "Хозяйственные нужды зала и кухни (демо)",
      submittedAt: at(2 + d), verifiedAt: at(2 + d), verifiedByUserId: users.accountant, comment: "Вымышленная операция" } });
    const pendingExpense = await tx.expense.create({ data: { ...common, createdByUserId: creator, amountKopeks: 1_250_000, category: "household", expenseDate: at(8), status: EXP.PENDING_ACCOUNTANT, entryVersion: 2, generatedTitle: "Моющие средства и расходники для зала (демо)", paymentMethod: "cash", submittedAt: at(8) } });
    await attach(pendingExpense.id, creator, 8);
    if (index === 2) {
      // Сверх бюджета «Ремонт и обслуживание»: решение принимает собственник.
      const ownerExpense = await tx.expense.create({ data: { ...common, createdByUserId: creator, amountKopeks: 18_500_000, category: "maintenance", expenseDate: at(7), status: EXP.PENDING_OWNER, entryVersion: 2, generatedTitle: "Ремонт холодильной камеры на кухне (демо)", vendorName: "Сервис «Холод-Мастер» (вымышленный)", paymentMethod: "bank", submittedAt: at(7), comment: "Камера вышла из строя, без ремонта не работает заготовка. Лимит месяца 60 000 ₽ превышен." } });
      await attach(ownerExpense.id, creator, 7);
    }
    if (index === 1) {
      const regionalExpense = await tx.expense.create({ data: { ...common, createdByUserId: creator, amountKopeks: 1_400_000, category: "household", expenseDate: at(8), status: EXP.PENDING_REGIONAL, entryVersion: 2, generatedTitle: "Замена посуды и столовых приборов (демо)", vendorName: "Хоз. магазин (вымышленный)", paymentMethod: "cash", submittedAt: at(8) } });
      await attach(regionalExpense.id, creator, 8);
    }
    const budgetRows = [] as { id: string; category: string; amount: number }[];
    for (const [category, amount] of Object.entries(branch.budgets)) {
      const b = await tx.budget.create({ data: { companyId, clubId, category, month: "2026-12", limitAmountKopeks: amount, createdByUserId: users.owner } });
      budgetRows.push({ id: b.id, category, amount });
    }
    if (index === 0) {
      const adv = budgetRows.find((b) => b.category === "advertising")!;
      await tx.budgetApprovalRequest.create({ data: { companyId, clubId, category: "advertising", month: "2026-12", requestedAmountKopeks: 12_000_000, currentLimitAmountKopeks: adv.amount, overByAmountKopeks: 4_000_000, overByPercent: 50,
        sourceType: "manual", requestedByUserId: creator, status: "pending", budgetId: adv.id, budgetAmountKopeks: adv.amount, currentSpentKopeks: 0, projectedSpentKopeks: 12_000_000, overrunKopeks: 4_000_000,
        reason: "Новогодний банкетный сезон: рассылка и таргетированная реклама. Запрошено 120 000 ₽ при лимите 80 000 ₽." } });
    }
    if (index === 1) {
      const mnt = budgetRows.find((b) => b.category === "maintenance")!;
      await tx.budgetApprovalRequest.create({ data: { companyId, clubId, category: "maintenance", month: "2026-12", requestedAmountKopeks: 15_000_000, currentLimitAmountKopeks: mnt.amount, overByAmountKopeks: 7_000_000, overByPercent: 87.5,
        sourceType: "manual", requestedByUserId: creator, status: "pending", budgetId: mnt.id, budgetAmountKopeks: mnt.amount, currentSpentKopeks: 0, projectedSpentKopeks: 15_000_000, overrunKopeks: 7_000_000,
        reason: "Замена вытяжки над кухонной линией. Запрошено 150 000 ₽ при лимите 80 000 ₽." } });
    }
    for (const [n, fixture] of branch.invoices.entries()) {
      const status = derivedInvoiceStatus(fixture.paid, fixture.amount, "approved_by_regional", "approved_by_regional");
      const invoice = await tx.invoice.create({ data: { ...common, createdByUserId: creator, counterpartyName: `Поставщик ${n + 1} (вымышленный)`,
        amountKopeks: fixture.amount, expenseCategory: fixture.category, expensePeriod: "2026-12", subject: `${fixture.title} (демо)`, invoiceNumber: `DEMO-${index + 1}-${n + 1}`,
        invoiceDate: at(1), dueDate: at(fixture.due), paidAt: status === "paid" ? at(fixture.due) : null, status, prePaymentStatus: "approved_by_regional", confidence: "high", aiDataReviewedAt: at(1), aiDataReviewedById: users.regional_director } });
      await tx.invoice.update({ where: { id: invoice.id }, data: { approvedDataFingerprint: invoiceFinancialFingerprint(invoiceFinancialSnapshot(invoice)) } });
      if (fixture.paid) await tx.invoicePayment.create({ data: { companyId, invoiceId: invoice.id, amountKopeks: fixture.paid, paymentDate: at(fixture.due), source: "bank", method: "bank", createdById: users.accountant, comment: "Демо: учёт платежа без отправки денег" } });
    }
    if (index === 0) {
      // Счёт на согласовании у регионального директора: в признанные расходы пока не входит.
      await tx.invoice.create({ data: { ...common, createdByUserId: creator, counterpartyName: "Посуда и инвентарь (вымышленный поставщик)", amountKopeks: 19_000_000, expenseCategory: "household", expensePeriod: "2026-12", subject: "Посуда и инвентарь для банкетного зала (демо)", invoiceNumber: "DEMO-1-5", invoiceDate: at(8), dueDate: at(16), status: "needs_review", confidence: "high", aiDataReviewedAt: at(8), aiDataReviewedById: users.regional_director } });
    }
    const period = await tx.payrollPeriod.create({ data: { companyId, clubId, year: 2026, month: 12, status: "draft", createdByUserId: creator } });
    const roster = (Object.entries(branch.staff) as [DemoStaffPosition, number][]).flatMap(([position, count]) => Array.from({ length: count }, () => position));
    for (const [n, position] of roster.entries()) {
      const employee = await tx.clubEmployee.create({ data: { companyId, clubId, fullName: `Демо Сотрудник ${index + 1}-${String(n + 1).padStart(2, "0")}`, position, status: "active", hireDate: at(1), defaultLegalEntityId: legalEntityId, comment: "Вымышленный сотрудник" } });
      await tx.employeeClubAssignment.create({ data: { companyId, clubId, employeeId: employee.id, position, startDate: at(1) } });
      const params = { baseKopeks: DEMO_POSITION_BASE[position], shiftNorm: DEMO_SHIFT_NORM };
      const calc = calcSalaryByShifts(params, { actualShifts: DEMO_SHIFTS_DONE });
      const totals = aggregateCalculation({ automaticKopeks: calc.amountKopeks, adjustments: [], advanceKopeks: 0, otherPaymentsKopeks: 0 });
      await tx.employeePayScheme.create({ data: { companyId, clubId, employeeId: employee.id, schemeType: "salary_by_shifts", paramsJson: JSON.stringify(params), effectiveFrom: at(1), createdByUserId: creator } });
      await tx.payrollCalculation.create({ data: { ...common, payrollPeriodId: period.id, employeeId: employee.id, roleSnapshot: position, schemeSnapshotJson: JSON.stringify({ schemeType: "salary_by_shifts", params }),
        baseSalaryKopeks: params.baseKopeks, shifts: DEMO_SHIFTS_DONE, automaticAmountKopeks: calc.amountKopeks, ...totals, status: "draft", detailsJson: JSON.stringify({ breakdown: calc.breakdown, flags: calc.flags, warnings: calc.warnings, inputJson: JSON.stringify({ actualShifts: DEMO_SHIFTS_DONE }) }), calculatedAt: at(8) } });
    }
    // Возвраты (заявления по абонементам) в ресторанном демо скрыты и не заполняются.
    await tx.mandatoryPaymentPlan.create({ data: { ...common, category: "rent", title: "Аренда помещения, декабрь (демо)", amountKopeks: branch.rentPlan, dueDate: at(25), recurrence: "once", createdByUserId: users.owner } });
    await tx.mandatoryPaymentPlan.create({ data: { ...common, category: "utilities", title: "Коммунальные услуги (демо)", amountKopeks: branch.utilitiesPlan, dueDate: at(27), recurrence: "once", createdByUserId: users.owner } });
  }
  return { companyId, users, clubs };
}
