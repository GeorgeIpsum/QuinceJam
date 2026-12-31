import {
  account,
  invitation,
  member,
  passkey,
  session,
  user,
  verification,
  workspace,
} from "./schema";

export { type RecordAuditInput, recordAudit } from "./audit";
export * from "./client";
export { seedPlans } from "./plans";
export { type RlsContext, withWorkspace } from "./rls";
export * from "./schema";
export * as schema from "./schema";
export { type RecordUsageInput, recordUsage } from "./usage";

/** The tables the Better Auth Drizzle adapter works on. */
export const authSchema = {
  user,
  session,
  account,
  verification,
  passkey,
  workspace,
  member,
  invitation,
};
