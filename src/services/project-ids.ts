/**
 * @fileoverview Shared project identifier validation and normalization.
 * @module services/project-ids
 */
import { validationError } from '@cyanheads/mcp-ts-core/errors';

/** Largest number of project IDs one `proid` query accepts. */
export const MAX_PROJECT_IDS = 100;

/** A single World Bank project ID (`P` + 6 digits), case-insensitive without `/i`. */
const PROJECT_ID_PATTERN = /^[Pp][0-9]{6}$/;

/**
 * Trim, uppercase, validate (`P` + 6 digits), and deduplicate project IDs in
 * first-seen order. Rejects empty, >100, or malformed inputs before any request.
 */
export function normalizeProjectIds(projectIds: readonly string[]): string[] {
  if (projectIds.length === 0 || projectIds.length > MAX_PROJECT_IDS) {
    throw validationError(
      `project_ids must contain between 1 and ${MAX_PROJECT_IDS} project IDs (received ${projectIds.length}).`,
      { reason: 'invalid_project_id', retryable: false },
    );
  }
  const normalized = new Set<string>();
  for (const raw of projectIds) {
    const trimmed = raw.trim();
    if (!PROJECT_ID_PATTERN.test(trimmed)) {
      throw validationError(
        `Project ID "${raw}" must be P followed by 6 digits, such as P146330.`,
        { reason: 'invalid_project_id', retryable: false },
      );
    }
    normalized.add(trimmed.toUpperCase());
  }
  return [...normalized];
}
