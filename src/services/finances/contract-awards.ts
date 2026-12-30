/**
 * @fileoverview Contract awards from the Investment Project Financing ledger.
 * @module services/finances/contract-awards
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { financeDate, financePage, quoted } from './finances-one.js';

const label = z
  .string()
  .nullish()
  .transform((v) => v?.trim() || null);

const award = z
  .object({
    wb_contract_number: z.string().min(1),
    contract_description: label,
    contract_signing_date: financeDate,
    fiscal_year: z.number().int().nullish(),
    procurement_category: label,
    procurement_method: label,
    review_type: label,
    supplier: label,
    supplier_country: label,
    supplier_contract_amount_usd: z.number().nullish(),
    project_id: label,
    project_name: label,
    as_of_date: financeDate,
  })
  .transform((row) => ({
    contractNumber: row.wb_contract_number,
    description: row.contract_description,
    signingDate: row.contract_signing_date,
    fiscalYear: row.fiscal_year ?? null,
    category: row.procurement_category,
    method: row.procurement_method,
    reviewType: row.review_type,
    supplier: row.supplier,
    supplierCountry: row.supplier_country,
    amountUsd: row.supplier_contract_amount_usd ?? null,
    projectId: row.project_id,
    projectName: row.project_name,
    asOf: row.as_of_date,
  }));

/** Only normalized filter values enter the expression. The column names and operators are fixed. */
export function contractAwards(
  filters: {
    projectIds: string[];
    countries: string[];
    supplierCountries: string[];
    supplier: string | undefined;
    fiscalYears: number[];
    minAmount: number | undefined;
  },
  top: number,
  skip: number,
  ctx: Context,
) {
  const clauses: string[] = [];
  if (filters.projectIds.length)
    clauses.push(`project_id in (${filters.projectIds.map(quoted).join(',')})`);
  if (filters.countries.length)
    clauses.push(`borrower_country_code in (${filters.countries.map(quoted).join(',')})`);
  if (filters.supplierCountries.length)
    clauses.push(`supplier_country_code in (${filters.supplierCountries.map(quoted).join(',')})`);
  if (filters.supplier) clauses.push(`supplier like ${quoted(`%${filters.supplier}%`)}`);
  if (filters.fiscalYears.length) clauses.push(`fiscal_year in (${filters.fiscalYears.join(',')})`);
  if (filters.minAmount !== undefined)
    clauses.push(`supplier_contract_amount_usd >= ${filters.minAmount}`);
  return financePage('awards', award, clauses.join(' and '), top, skip, ctx);
}
