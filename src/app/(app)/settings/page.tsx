import { isDemo } from "@/lib/demo/config";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { prisma } from "@/lib/prisma";
import { requirePageAccess, getAccessibleClubsDetailed, type AccessibleClubRow } from "@/lib/access";
import { ROLE_LABELS } from "@/lib/navigation";
import {
  getCompanyLegalEntitiesWithClubs,
  getLegalEntitiesForCompany,
  getActiveClubLegalEntities,
  normalizeEntityType,
} from "@/lib/legal-entities";
import { CompanyEditor } from "./_components/SettingsClient";
import { LegalEntities } from "./_components/LegalEntities";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const user = await requirePageAccess("settings");
  const demo = isDemo();

  // Companies where the user is an owner (no cross-company leakage).
  const [access, accessibleClubs, leAccess] = await Promise.all([
    prisma.companyUserAccess.findMany({
      where: { userId: user.id, role: "owner" },
      include: { company: { include: { clubs: { orderBy: { name: "asc" } } } } },
      orderBy: { company: { name: "asc" } },
    }),
    getAccessibleClubsDetailed(user),
    // Legal entities are managed by owner OR general director.
    prisma.companyUserAccess.findMany({
      where: { userId: user.id, role: { in: ["owner", "general_director"] } },
      include: { company: { include: { clubs: { where: { isActive: true }, orderBy: { name: "asc" } } } } },
      orderBy: { company: { name: "asc" } },
    }),
  ]);
  const companies = [...new Map(access.map((a) => [a.companyId, a.company])).values()];
  // Companies where this user is the owner — drives owner-only assignment controls.
  const ownerCompanyIds = new Set(companies.map((c) => c.id));

  // Owner Club-administration views: active ООО/ИП options per Company plus each
  // club's current active ООО/ИП (for creation selectors + reassignment).
  const ownerCompanyViews = await Promise.all(
    companies.map(async (company) => {
      const entities = await getLegalEntitiesForCompany(company.id); // active only
      const oooOptions = entities.filter((e) => normalizeEntityType(e.type) === "ooo").map((e) => ({ id: e.id, name: e.name }));
      const ipOptions = entities.filter((e) => normalizeEntityType(e.type) === "ip").map((e) => ({ id: e.id, name: e.name }));
      const clubs = await Promise.all(
        company.clubs.map(async (c) => {
          const { ooo, ip } = await getActiveClubLegalEntities(c.id);
          return {
            id: c.id,
            name: c.name,
            city: c.city,
            isActive: c.isActive,
            oooId: ooo?.id ?? "",
            oooName: ooo?.name ?? "",
            ipId: ip?.id ?? "",
            ipName: ip?.name ?? "",
          };
        }),
      );
      return { id: company.id, name: company.name, oooOptions, ipOptions, clubs };
    }),
  );

  const leCompanies = [...new Map(leAccess.map((a) => [a.companyId, a.company])).values()];
  const legalEntitySections = await Promise.all(
    leCompanies.map(async (company) => ({
      company,
      entities: await getCompanyLegalEntitiesWithClubs(company.id),
    })),
  );

  return (
    <fieldset disabled={demo} className="min-w-0">
      {demo && <p className="mb-4 rounded-lg bg-amber-50 p-3 text-sm">Демо: настройки доступны для просмотра. Почта, ОФД, Telegram, ИИ и управление учётными данными отключены.</p>}
      <PageHeader title="Настройки" description="Организации и рестораны" />

      {leAccess.length > 0 && !demo ? (
        <div className="mb-8">
          <h2 className="mb-3 text-sm font-semibold text-slate-700">Интеграции</h2>
          <Link href="/settings/ofd" className="inline-flex flex-col rounded-lg border border-slate-200 bg-white px-4 py-3 shadow-sm hover:bg-slate-50">
            <span className="text-sm font-medium text-slate-700">Подключение ОФД →</span>
            <span className="mt-0.5 text-xs text-slate-500">Подключение касс и фискальных данных через операторов ОФД</span>
          </Link>
        </div>
      ) : null}

      <div className="mb-8">
        <AvailableClubsSection clubs={accessibleClubs} />
      </div>

      {legalEntitySections.length > 0 ? (
        <div className="mb-8 space-y-4">
          {legalEntitySections.map(({ company, entities }) => (
            <div key={company.id}>
              {legalEntitySections.length > 1 ? (
                <div className="mb-2 text-sm font-semibold text-slate-700">{company.name}</div>
              ) : null}
              <LegalEntities
                companyId={company.id}
                canManage
                canAssign={ownerCompanyIds.has(company.id)}
                clubs={company.clubs.map((c) => ({ id: c.id, name: c.name }))}
                entities={entities.map((e) => ({
                  id: e.id,
                  name: e.name,
                  type: e.type,
                  fullName: e.fullName,
                  shortName: e.shortName,
                  inn: e.inn,
                  kpp: e.kpp,
                  ogrn: e.ogrn,
                  legalAddress: e.legalAddress,
                  phone: e.phone,
                  email: e.email,
                  bankName: e.bankName,
                  bankBik: e.bankBik,
                  accountNumber: e.accountNumber,
                  corrAccount: e.corrAccount,
                  directorName: e.directorName,
                  comment: e.comment,
                  isActive: e.isActive,
                  clubs: e.clubs.map((c) => ({ clubId: c.clubId, clubName: c.clubName })),
                }))}
              />
            </div>
          ))}
        </div>
      ) : null}

      {/* Creating a new organization is a system-admin-only operation and is not
          exposed to tenant users here; the createCompany server action enforces it. */}

      <div className="mb-3 text-sm font-semibold text-slate-700">Компании</div>
      {companies.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white p-6 text-center text-sm text-slate-500 shadow-sm">
          У вас пока нет организаций, где вы являетесь владельцем.
        </div>
      ) : (
        <div className="space-y-4">
          {ownerCompanyViews.map((company) => (
            <CompanyEditor key={company.id} company={company} />
          ))}
        </div>
      )}
    </fieldset>
  );
}

function AvailableClubsSection({ clubs }: { clubs: AccessibleClubRow[] }) {
  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-700">
        Доступные рестораны
      </div>
      {clubs.length === 0 ? (
        <div className="px-4 py-8 text-center text-sm text-slate-500">
          У вас пока нет доступных ресторанов.
        </div>
      ) : (
        <table className="min-w-full divide-y divide-slate-200">
          <thead>
            <tr>
              <Th>Компания</Th>
              <Th>Ресторан</Th>
              <Th>Город</Th>
              <Th>Роль</Th>
              <Th>Статус</Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {clubs.map((c) => (
              <tr key={c.clubId} className="hover:bg-slate-50">
                <Td className="font-medium text-slate-900">{c.companyName}</Td>
                <Td>{c.clubName}</Td>
                <Td>{c.city}</Td>
                <Td>{c.role ? ROLE_LABELS[c.role] ?? c.role : "—"}</Td>
                <Td>
                  {c.isActive ? (
                    <span className="inline-flex rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">
                      Активен
                    </span>
                  ) : (
                    <span className="inline-flex rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600 ring-1 ring-inset ring-slate-200">
                      В архиве
                    </span>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return (
    <th
      scope="col"
      className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-500"
    >
      {children}
    </th>
  );
}

function Td({ children, className }: { children: React.ReactNode; className?: string }) {
  return <td className={`px-4 py-3 text-sm text-slate-700 ${className ?? ""}`}>{children}</td>;
}
