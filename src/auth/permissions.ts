export type Role = 'owner' | 'admin' | 'accountant';

const ALL: readonly Role[] = ['owner', 'admin', 'accountant'];
const ADMINS: readonly Role[] = ['owner', 'admin'];
const OWNERS: readonly Role[] = ['owner'];

/** Single source of truth for role-based access. Routes reference permissions, never roles directly. */
export const PERMISSIONS = {
  'org:read': ALL,
  'org:update': ADMINS,
  'org:delete': OWNERS,
  'members:read': ALL,
  'members:manage': ADMINS,
  'billing:read': ADMINS,
  'audit:read': ADMINS,
  'clients:read': ALL,
  'clients:write': ALL,
  'clients:delete': ADMINS,
  'files:upload': ALL,
  'files:delete': ADMINS,
  'reconciliation:run': ALL,
  'reconciliation:review': ALL,
  'reconciliation:read': ALL,
  'reconciliation:delete': ADMINS,
  'suppliers:write': ALL,
  'reports:export': ALL,
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
