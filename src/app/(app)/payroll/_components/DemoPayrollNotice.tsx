import { isDemo } from "@/lib/demo/config";

export function DemoPayrollNotice() {
  if (!isDemo()) return null;
  return (
    <div className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
      <b>Черновые расчёты.</b> Зарплата за 1–8 декабря 2026 (отработано 4 из 15 смен) рассчитана предварительно и не входит в признанные расходы и использование бюджета.
    </div>
  );
}
