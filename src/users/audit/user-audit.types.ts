export interface UserAuditChange {
  field: string;
  old_value: string | number | boolean | null;
  new_value: string | number | boolean | null;
}

export interface LogUserAuditParams {
  userId: number;
  action: string;
  source?: string;
  changes: UserAuditChange[];
  performedByUserId?: number | null;
  metadata?: Record<string, unknown> | null;
}
