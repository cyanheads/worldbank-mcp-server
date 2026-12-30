/**
 * @fileoverview Complete project-level loan reads across the IDA and IBRD ledgers.
 * @module services/finances/project-loans
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { MAX_PROJECT_IDS } from '@/services/project-ids.js';
import type { ProjectSummary } from '@/services/projects/types.js';
import { financeDate, financePage, quoted } from './finances-one.js';

const common = z
  .object({
    project_id: z.string(),
    currency_of_commitment: z.string().nullish(),
    closed_date_most_recent: financeDate,
    last_disbursement_date: financeDate,
    end_of_period: financeDate,
  })
  .transform((row) => ({
    projectId: row.project_id,
    commitmentCurrency: row.currency_of_commitment?.trim() || null,
    closingDate: row.closed_date_most_recent,
    lastDisbursementDate: row.last_disbursement_date,
    asOf: row.end_of_period,
  }));

const amount = z
  .number()
  .nullish()
  .transform((v) => v ?? null);
const ida = z
  .object({
    credit_number: z.string().min(1),
    credit_status: z.string().nullish(),
    original_principal_amount_us_: amount,
    disbursed_amount_us_: amount,
    undisbursed_amount_us_: amount,
    cancelled_amount_us_: amount,
  })
  .transform((row) => ({
    lender: 'IDA' as const,
    loanNumber: row.credit_number,
    status: row.credit_status?.trim() || null,
    principal: row.original_principal_amount_us_,
    disbursed: row.disbursed_amount_us_,
    undisbursed: row.undisbursed_amount_us_,
    cancelled: row.cancelled_amount_us_,
  }));

const ibrd = z
  .object({
    loan_number: z.string().min(1),
    loan_status: z.string().nullish(),
    original_principal_amount: amount,
    disbursed_amount: amount,
    undisbursed_amount: amount,
    cancelled_amount: amount,
  })
  .transform((row) => ({
    lender: 'IBRD' as const,
    loanNumber: row.loan_number,
    status: row.loan_status?.trim() || null,
    principal: row.original_principal_amount,
    disbursed: row.disbursed_amount,
    undisbursed: row.undisbursed_amount,
    cancelled: row.cancelled_amount,
  }));

const schemas = { IDA: z.intersection(common, ida), IBRD: z.intersection(common, ibrd) };

/** USD at the ledger's period end. Principal reflects the original exchange rate. */
export type ProjectLoan = Omit<z.output<(typeof schemas)[keyof typeof schemas]>, 'projectId'>;

async function lenderRows(lender: keyof typeof schemas, filter: string, ctx: Context) {
  const rows: z.output<(typeof schemas)[keyof typeof schemas]>[] = [];
  let count: number | undefined;
  do {
    const page = await financePage(lender, schemas[lender], filter, 1000, rows.length, ctx);
    if (count !== undefined && count !== page.count)
      throw serviceUnavailable('The loan ledger changed during paging.', {
        reason: 'upstream_unavailable',
      });
    count = page.count;
    rows.push(...page.data);
  } while (rows.length < count);
  return rows;
}

/**
 * Fill loans only after both lenders finish. Up to two batches at a time, each
 * with a request per lender. Return IDs without a complete ledger for the notice.
 */
export async function enrichProjectLoans(
  projects: ProjectSummary[],
  ctx: Context,
): Promise<string[]> {
  const batches: ProjectSummary[][] = [];
  for (let i = 0; i < projects.length; i += MAX_PROJECT_IDS)
    batches.push(projects.slice(i, i + MAX_PROJECT_IDS));
  async function worker() {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      ctx.signal.throwIfAborted();
      const byId = new Map<string, ProjectLoan[]>();
      for (const project of batch) if (/^P[0-9]{6}$/.test(project.id)) byId.set(project.id, []);
      if (!byId.size) continue;
      const filter = `project_id in (${[...byId.keys()].map(quoted).join(',')})`;
      const pages = await Promise.allSettled([
        lenderRows('IDA', filter, ctx),
        lenderRows('IBRD', filter, ctx),
      ]);
      ctx.signal.throwIfAborted();
      let complete = true;
      for (const page of pages) {
        if (page.status === 'rejected') {
          const error: unknown = page.reason;
          if (
            !(
              error instanceof McpError &&
              ['upstream_unavailable', 'upstream_timeout'].includes(String(error.data?.reason))
            )
          )
            throw error;
          complete = false;
          continue;
        }
        for (const { projectId, ...loan } of page.value) {
          const entries = byId.get(projectId);
          if (entries) entries.push(loan);
          else complete = false;
        }
      }
      if (complete) for (const project of batch) project.loans = byId.get(project.id) ?? null;
    }
  }
  await Promise.all([worker(), worker()]);
  return projects.filter((project) => project.loans === null).map((project) => project.id);
}
