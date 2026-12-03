export type Role = 'owner' | 'reviewer';
export type User = { id: number; email: string; name: string; role: Role; disabled_at?: string | null };

export type RunInfo = { kind: string; started_at: string; finished_at: string; to_postgres: number; to_hubspot: number; created: number; conflicts: number; error: string | null };
export type Status = {
  hubspot: 'connected' | 'simulated' | 'not configured';
  database: 'postgres' | 'embedded';
  policy: string;
  propagateDeletes: boolean;
  every: { pushSeconds: number; pollSeconds: number; sweepMinutes: number };
  syncing: boolean;
  holdsLease: boolean;
  lastError: string | null;
  counts: { object: string; total: number; linked: number; archivedInHubspot: number }[];
  pending: number;
  openFailures: number;
  conflictsToReview: number;
  lastRuns: RunInfo[];
  simulated: boolean;
};
export type Conflict = { id: number; object: string; row_id: string; hubspot_id: string | null; field: string; base_value: string | null; postgres_value: string | null; hubspot_value: string | null; winner: 'postgres' | 'hubspot'; policy: string; at: string; reviewed_at: string | null; reviewed_by: string | null; decision: string | null };
export type Failure = { id: number; object: string; row_id: string | null; hubspot_id: string | null; error: string; attempts: number; status: 'retrying' | 'parked' | 'resolved'; next_attempt_at: string | null; first_at: string; last_at: string };
export type Deletion = { id: number; object: string; row_id: string | null; hubspot_id: string | null; side: 'postgres' | 'hubspot'; propagated: boolean; at: string; cleared_at: string | null };
export type Field = { column: string; property: string; type: string };
export type RecordRow = Record<string, string | null | boolean> & { id: string; hubspot_id: string | null; updated_at: string; hubspot_archived_at: string | null; pending: boolean; failure: string | null };
export type HsRecord = { id: string; properties: Record<string, string | null>; updatedAt: string };
