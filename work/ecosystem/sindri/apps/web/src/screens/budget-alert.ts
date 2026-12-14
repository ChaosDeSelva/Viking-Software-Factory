/** The numbers Sindri recorded for a budget block; anything missing or odd is left out. */
export function budgetNumbers(detail: unknown): {
  reason: string;
  unit?: string;
  used?: number;
  limit?: number;
  budgetId?: string;
  crewId?: string;
} {
  const d = (typeof detail === "object" && detail !== null ? detail : {}) as Record<
    string,
    unknown
  >;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const out: ReturnType<typeof budgetNumbers> = { reason: str(d["reason"]) ?? "budget_exceeded" };
  const unit = str(d["unit"]);
  const used = num(d["used"]);
  const limit = num(d["limit"]);
  const budgetId = str(d["budgetId"]);
  const crewId = str(d["crewId"]);
  if (unit) out.unit = unit;
  if (used !== undefined) out.used = used;
  if (limit !== undefined) out.limit = limit;
  if (budgetId) out.budgetId = budgetId;
  if (crewId) out.crewId = crewId;
  return out;
}

export const isBudgetUncertain = (detail: unknown): boolean =>
  budgetNumbers(detail).reason === "budget_uncertain";
