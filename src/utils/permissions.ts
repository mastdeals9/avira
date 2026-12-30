import type { UserRole } from '../lib/supabase';
import {
  GRANULAR_PERMISSION_DEFS,
  FINANCE_TAB_PERMISSION_DEFS,
  ROLE_DEFAULT_GRANULAR_PERMISSIONS,
  type PermissionDefinition,
} from './permissionCatalog';

export {
  GRANULAR_PERMISSION_DEFS,
  FINANCE_TAB_PERMISSION_DEFS,
  ACTION_PERMISSION_DEFS,
  SENSITIVE_PERMISSION_DEFS,
  ROLE_DEFAULT_GRANULAR_PERMISSIONS,
  type PermissionDefinition,
} from './permissionCatalog';

export interface PermissionOverrideRow {
  permission_key: string;
  effect: 'allow' | 'deny';
}

export type PermissionSource = 'admin' | 'custom_allow' | 'custom_deny' | 'inherited' | 'not_granted';

export interface ResolvedPermissionEntry {
  key: string;
  allowed: boolean;
  source: PermissionSource;
}

export interface ModulePermission {
  module: string;
  label: string;
  can_access: boolean;
}

/**
 * Module catalogue with the clean Pricing labels matching the sidebar:
 *   Pricing Overview · Sourcing Outbox · Pricing Worksheet · Price History
 *
 * The older internal IDs (price-requests, pricing-desk, pricing-parser-review)
 * are kept as routes for admin/debug but marked `advanced: true` so the
 * permission UI can hide them from normal day-to-day permission editing.
 */
export const ALL_MODULES = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'products', label: 'Products' },
  { id: 'batches', label: 'Batches' },
  { id: 'stock', label: 'Stock' },
  { id: 'customers', label: 'Customers' },
  { id: 'sales-orders', label: 'Sales Orders' },
  { id: 'delivery-challan', label: 'Delivery Challan' },
  { id: 'sales', label: 'Sales Invoices' },
  { id: 'purchase-orders', label: 'Purchase Orders' },
  { id: 'import-requirements', label: 'Import Requirements' },
  { id: 'import-containers', label: 'Import Containers' },
  { id: 'import-control-tower', label: 'Import Container Tracker' },
  { id: 'finance', label: 'Finance' },
  { id: 'purchase-invoices', label: 'Purchase Invoices' },
  { id: 'tax-compliance', label: 'Tax Compliance' },
  { id: 'price-calculator', label: 'Price Calculator' },
  { id: 'crm', label: 'CRM' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'inventory', label: 'Inventory Adjustments' },
  { id: 'document-bank', label: 'Document Bank' },
  { id: 'reports', label: 'Reports' },

  // Pricing — clean labels surfaced in sidebar + permission UI
  { id: 'pricing-dashboard',     label: 'Pricing Overview' },
  { id: 'sourcing-outbox',       label: 'Sourcing Outbox' },
  { id: 'pricing-worksheet',     label: 'Pricing Worksheet' },
  { id: 'pricing-ledger',        label: 'Price History' },

  // Pricing — advanced / debug (hidden from normal permission grid)
  { id: 'price-requests',        label: 'Advanced: Price Requests',  advanced: true },
  { id: 'pricing-desk',          label: 'Advanced: Pricing Desk',    advanced: true },
  { id: 'pricing-parser-review', label: 'Advanced: Parser Review',   advanced: true },

  // Additional application pages
  { id: 'credit-notes',          label: 'Credit Notes' },
  { id: 'material-returns',      label: 'Material Returns' },
  { id: 'sales-team',            label: 'Sales Team' },

  { id: 'settings', label: 'Settings' },
] as const;

export type ModuleId = typeof ALL_MODULES[number]['id'];

/**
 * Default per-role module access. These should match the live business rules:
 *   admin   — everything
 *   manager — full Pricing group (incl. advanced) for oversight
 *   sales   — CRM + Pricing Overview only (no Sourcing Outbox, no Pricing Worksheet,
 *             no Price History, no advanced pricing)
 *   warehouse / accounts / auditor_ca — no pricing modules at all
 */
const ROLE_DEFAULT_MODULES: Record<UserRole, ModuleId[]> = {
  admin: ALL_MODULES.map(m => m.id) as ModuleId[],

  manager: [
    'dashboard', 'products', 'batches', 'stock', 'customers',
    'sales-orders', 'delivery-challan', 'sales', 'purchase-orders',
    'import-requirements', 'import-containers', 'import-control-tower', 'finance', 'price-calculator',
    'crm', 'tasks', 'inventory', 'document-bank', 'reports',
    'pricing-dashboard',
    // Internal pricing (Sourcing Outbox, Pricing Worksheet, Price History) is
    // strictly restricted to Owner & Admin.
  ],

  accounts: [
    'dashboard', 'batches', 'stock', 'customers', 'sales-orders',
    'delivery-challan', 'sales', 'purchase-orders', 'import-containers', 'import-control-tower',
    'finance', 'crm', 'tasks', 'document-bank', 'settings',
  ],

  sales: [
    'dashboard', 'products', 'stock', 'customers', 'sales-orders',
    'delivery-challan', 'sales', 'purchase-orders', 'import-requirements',
    'price-calculator', 'crm', 'tasks', 'document-bank', 'settings',
    // Pricing for sales = Pricing Overview only.
    // No Sourcing Outbox. No Pricing Worksheet. No Price History.
    'pricing-dashboard',
  ],

  warehouse: [
    'dashboard', 'products', 'batches', 'stock', 'customers', 'sales-orders',
    'delivery-challan', 'sales', 'purchase-orders', 'purchase-invoices',
    'import-requirements', 'import-containers', 'import-control-tower', 'tasks', 'inventory',
    'document-bank', 'settings',
  ],

  auditor_ca: ['dashboard', 'sales', 'purchase-orders', 'sales-orders', 'delivery-challan', 'finance'],
};

export function getDefaultModulesForRole(role: UserRole): ModuleId[] {
  return ROLE_DEFAULT_MODULES[role] ?? [];
}

export function buildPermissionsFromRole(role: UserRole): Record<ModuleId, boolean> {
  const defaults = getDefaultModulesForRole(role);
  const result = {} as Record<ModuleId, boolean>;
  for (const mod of ALL_MODULES) {
    result[mod.id] = defaults.includes(mod.id);
  }
  return result;
}

export function resolveAccessibleModules(
  role: UserRole,
  dbPermissions: { module: string; can_access: boolean }[] | null
): Set<string> {
  if (role === 'admin') {
    return new Set(ALL_MODULES.map(m => m.id));
  }

  if (!dbPermissions || dbPermissions.length === 0) {
    return new Set(getDefaultModulesForRole(role));
  }

  const accessible = new Set<string>();
  for (const p of dbPermissions) {
    if (p.can_access) {
      accessible.add(p.module);
    }
  }
  return accessible;
}

/**
 * Pricing role helpers — used by the UI to decide what sensitive pricing
 * fields (P.Price, source price, USD landed cost) to render.
 */
export const OWNER_USER_ID = '1075a773-bb55-4296-bc71-af2eab9a0780';
export const KUNAL_EMAIL = 'kunal@avira.co.id';

export function isKunalIdentity(
  userId?: string | null,
  email?: string | null
): boolean {
  if (userId === OWNER_USER_ID) return true;
  const normalizedEmail = String(email ?? '').trim().toLowerCase();
  return normalizedEmail === KUNAL_EMAIL;
}

export function canSeeInternalPricing(
  role: UserRole | string | null | undefined,
  userId?: string | null,
  email?: string | null
): boolean {
  void role;
  return isKunalIdentity(userId, email);
}

export function canSeeInventoryCosting(role: UserRole | string | null | undefined): boolean {
  return role === 'admin' || role === 'accounts' || role === 'manager';
}

export function canSeeFinalQuote(
  role: UserRole | string | null | undefined,
  priceReady: boolean | null | undefined,
  userId?: string | null
): boolean {
  if (canSeeInternalPricing(role, userId)) return true;
  if (role === 'sales') return !!priceReady;
  return false;
}

/**
 * Alternative manufacturer / supplier names visibility:
 *  - Owner / admin, sales, and manager can inspect offered manufacturer names
 *    (Sales/Manager receive a names-only, read-only view with zero pricing).
 */
export function canViewAlternativeSources(
  role: UserRole | string | null | undefined,
  userId?: string | null
): boolean {
  return (
    canSeeInternalPricing(role, userId) ||
    role === 'sales' ||
    role === 'manager'
  );
}

/**
 * Resolves the complete effective permission map (modules + granular Finance tabs +
 * actions + sensitive fields) for a user, applying:
 *   1. Inactive user -> all false
 *   2. Admin -> all true
 *   3. Explicit per-user overrides ('deny' overrides everything; 'allow' grants)
 *   4. Legacy `user_permissions` module rows (if present for `module.*`)
 *   5. Role template defaults
 */
export function resolveEffectivePermissions(params: {
  role: UserRole | string | null | undefined;
  userId?: string | null;
  email?: string | null;
  isActive?: boolean | null;
  legacyModules?: { module: string; can_access: boolean }[] | null;
  overrides?: PermissionOverrideRow[] | null;
}): Map<string, ResolvedPermissionEntry> {
  const result = new Map<string, ResolvedPermissionEntry>();
  const role = (params.role || 'sales') as UserRole;
  const active = params.isActive !== false;
  const isKunal = isKunalIdentity(params.userId, params.email);
  const kunalOnlyKeys = new Set<string>([
    'module.pricing-desk',
    'module.pricing-worksheet',
    'module.sourcing-outbox',
    'module.pricing-ledger',
    'module.price-requests',
    'module.pricing-parser-review',
  ]);
  const kunalDefaultOverrideableKeys = new Set<string>([
    'sensitive.crm.internal_pricing',
  ]);

  const allKeys = new Set<string>([
    ...ALL_MODULES.map(m => `module.${m.id}`),
    ...GRANULAR_PERMISSION_DEFS.map(d => d.key),
  ]);

  if (!active) {
    for (const key of allKeys) {
      result.set(key, { key, allowed: false, source: 'not_granted' });
    }
    return result;
  }

  const overrideMap = new Map<string, 'allow' | 'deny'>();
  for (const ov of params.overrides || []) {
    overrideMap.set(ov.permission_key, ov.effect);
  }

  if (role === 'admin') {
    for (const key of allKeys) {
      if (kunalOnlyKeys.has(key) && !isKunal) {
        result.set(key, { key, allowed: false, source: 'not_granted' });
      } else if (kunalDefaultOverrideableKeys.has(key) && !isKunal) {
        const ov = overrideMap.get(key);
        result.set(key, {
          key,
          allowed: ov === 'allow',
          source: ov === 'allow' ? 'custom_allow' : ov === 'deny' ? 'custom_deny' : 'not_granted',
        });
      } else {
        result.set(key, { key, allowed: true, source: 'admin' });
      }
    }
    return result;
  }

  const legacyModuleMap = new Map<string, boolean>();
  for (const row of params.legacyModules || []) {
    legacyModuleMap.set(row.module, Boolean(row.can_access));
  }

  const roleModuleDefaults = new Set<string>(getDefaultModulesForRole(role));
  const roleGranularDefaults = new Set<string>(ROLE_DEFAULT_GRANULAR_PERMISSIONS[role] ?? []);

  // Preserve backward compatibility for users with legacy `finance` module access
  // who do not yet have individual `finance.*` overrides.
  // Warehouse never inherits Tax Compliance from legacy `tax-compliance` rows;
  // it requires an explicit `user_permission_overrides` allow.
  const hasLegacyFullFinance = legacyModuleMap.get('finance') === true && role !== 'warehouse';
  const hasLegacyPurchaseInvoices = legacyModuleMap.get('purchase-invoices') === true;
  const hasLegacyTax = legacyModuleMap.get('tax-compliance') === true && role !== 'warehouse';

  for (const key of allKeys) {
    if (kunalOnlyKeys.has(key)) {
      result.set(key, {
        key,
        allowed: isKunal,
        source: isKunal ? 'custom_allow' : 'not_granted',
      });
      continue;
    }

    if (kunalDefaultOverrideableKeys.has(key)) {
      const ov = overrideMap.get(key);
      if (ov === 'deny') {
        result.set(key, { key, allowed: false, source: 'custom_deny' });
      } else if (ov === 'allow' || isKunal) {
        result.set(key, { key, allowed: true, source: 'custom_allow' });
      } else {
        result.set(key, { key, allowed: false, source: 'not_granted' });
      }
      continue;
    }

    const ov = overrideMap.get(key);
    if (ov === 'deny') {
      result.set(key, { key, allowed: false, source: 'custom_deny' });
      continue;
    }
    if (ov === 'allow') {
      result.set(key, { key, allowed: true, source: 'custom_allow' });
      continue;
    }

    if (key.startsWith('module.')) {
      const modId = key.slice('module.'.length);
      if (modId === 'tax-compliance' && role === 'warehouse') {
        result.set(key, { key, allowed: false, source: 'not_granted' });
        continue;
      }
      // Every active user can view Purchase Orders, Sales Orders, and Delivery Challans
      // unless explicitly denied by an individual override.
      if (modId === 'purchase-orders' || modId === 'sales-orders' || modId === 'delivery-challan') {
        result.set(key, { key, allowed: true, source: 'inherited' });
        continue;
      }
      if (legacyModuleMap.size > 0) {
        const allowed = legacyModuleMap.get(modId) === true;
        result.set(key, {
          key,
          allowed,
          source: allowed
            ? roleModuleDefaults.has(modId) ? 'inherited' : 'custom_allow'
            : roleModuleDefaults.has(modId) ? 'custom_deny' : 'not_granted',
        });
        continue;
      }
      const allowed = roleModuleDefaults.has(modId);
      result.set(key, { key, allowed, source: allowed ? 'inherited' : 'not_granted' });
      continue;
    }

    if (key.startsWith('finance.') && hasLegacyFullFinance) {
      result.set(key, { key, allowed: true, source: 'inherited' });
      continue;
    }
    if (key === 'finance.purchase' && hasLegacyPurchaseInvoices) {
      result.set(key, { key, allowed: true, source: 'inherited' });
      continue;
    }
    if (key === 'finance.tax' && hasLegacyTax) {
      result.set(key, { key, allowed: true, source: 'inherited' });
      continue;
    }

    const allowed = roleGranularDefaults.has(key);
    result.set(key, { key, allowed, source: allowed ? 'inherited' : 'not_granted' });
  }

  return result;
}

export function hasEffectivePermission(
  effective: ReadonlyMap<string, ResolvedPermissionEntry> | null | undefined,
  permissionKey: string,
  fallback = false
): boolean {
  if (!effective || effective.size === 0) return fallback;
  const entry = effective.get(permissionKey);
  return entry ? entry.allowed : fallback;
}

/**
 * Explicit permission denials ALWAYS take precedence over inherited access.
 * Only inherit `finance.cash_flow` from `finance.balance_sheet` when no explicit
 * `finance.cash_flow` entry exists in the user's effective permission map.
 */
export function canInheritCashFlowFromBalanceSheet(
  effective: ReadonlyMap<string, ResolvedPermissionEntry> | null | undefined,
  hasBalanceSheetAccess: boolean
): boolean {
  if (!hasBalanceSheetAccess) return false;
  const explicitEntry = effective?.get('finance.cash_flow');
  if (explicitEntry) return explicitEntry.allowed;
  return true;
}

/**
 * Explicit permission denials ALWAYS take precedence over inherited access for Planning & Close.
 */
export function canInheritPlanningFromBalanceSheet(
  effective: ReadonlyMap<string, ResolvedPermissionEntry> | null | undefined,
  hasBalanceSheetAccess: boolean
): boolean {
  if (!hasBalanceSheetAccess) return false;
  const explicitEntry = effective?.get('finance.planning');
  if (explicitEntry) return explicitEntry.allowed;
  return true;
}

export const INTERNAL_PRICING_PAGES = new Set([
  'pricing-desk',
  'pricing-worksheet',
  'sourcing-outbox',
  'pricing-ledger',
  'price-requests',
  'pricing-parser-review',
]);

/**
 * Single reusable page-access guard used consistently by Sidebar, Direct URL routing,
 * and page rendering across the entire application.
 */
export function canAccessAppPage(
  effective: ReadonlyMap<string, ResolvedPermissionEntry> | null | undefined,
  isActive: boolean,
  pageId: string
): boolean {
  if (!isActive || !effective || effective.size === 0) return false;
  if (pageId === 'dashboard') return true;
  if (pageId === 'finance') {
    return (
      hasEffectivePermission(effective, 'module.finance') ||
      hasEffectivePermission(effective, 'module.purchase-invoices') ||
      hasEffectivePermission(effective, 'module.tax-compliance') ||
      FINANCE_TAB_PERMISSION_DEFS.some((d) => hasEffectivePermission(effective, d.key))
    );
  }
  if (INTERNAL_PRICING_PAGES.has(pageId)) {
    return (
      hasEffectivePermission(effective, `module.${pageId}`) &&
      hasEffectivePermission(effective, 'sensitive.crm.internal_pricing')
    );
  }
  if (pageId === 'import-control-tower') {
    return (
      hasEffectivePermission(effective, 'module.import-control-tower') ||
      hasEffectivePermission(effective, 'import_control.view')
    );
  }
  return hasEffectivePermission(effective, `module.${pageId}`);
}

export function computeEffectiveAccessSummary(
  effective: ReadonlyMap<string, ResolvedPermissionEntry>
): Array<{ group: string; summary: string; tone: 'full' | 'partial' | 'readonly' | 'restricted' | 'none' }> {
  const has = (k: string) => effective.get(k)?.allowed === true;

  const summary: Array<{ group: string; summary: string; tone: 'full' | 'partial' | 'readonly' | 'restricted' | 'none' }> = [];

  // Batches
  if (has('module.batches')) {
    const ops = [
      has('action.batches.view') && 'View',
      has('action.batches.create') && 'Create',
      has('action.batches.edit') && 'Edit',
      has('action.batches.delete') && 'Delete',
    ].filter(Boolean);
    summary.push({
      group: 'Batches',
      summary: ops.length ? ops.join(', ') : 'View Only',
      tone: ops.length >= 3 ? 'full' : ops.length === 1 && ops[0] === 'View' ? 'readonly' : 'partial',
    });
  } else {
    summary.push({ group: 'Batches', summary: 'No Access', tone: 'none' });
  }

  summary.push({
    group: 'BM / Duty & NDPBM',
    summary:
      has('sensitive.batches.edit_bm_duty') || has('sensitive.batches.edit_ndpbm')
        ? [has('sensitive.batches.edit_bm_duty') && 'BM Duty', has('sensitive.batches.edit_ndpbm') && 'NDPBM']
            .filter(Boolean)
            .join(' + ')
        : 'Restricted',
    tone: has('sensitive.batches.edit_bm_duty') || has('sensitive.batches.edit_ndpbm') ? 'partial' : 'restricted',
  });

  summary.push({
    group: 'Batch Purchase Price / Landed Cost',
    summary:
      has('sensitive.batches.purchase_price') || has('sensitive.batches.landed_cost')
        ? [
            has('sensitive.batches.purchase_price') && 'Purchase Price',
            has('sensitive.batches.landed_cost') && 'Landed Cost',
          ]
            .filter(Boolean)
            .join(', ')
        : 'Restricted',
    tone: has('sensitive.batches.purchase_price') || has('sensitive.batches.landed_cost') ? 'full' : 'restricted',
  });

  // CRM
  if (has('module.crm')) {
    summary.push({
      group: 'CRM',
      summary: has('action.crm.send_quotation') ? 'Full operational access' : 'View / Limited',
      tone: has('action.crm.send_quotation') ? 'full' : 'partial',
    });
  } else {
    summary.push({ group: 'CRM', summary: 'No Access', tone: 'none' });
  }

  summary.push({
    group: 'CRM Internal Pricing',
    summary: has('sensitive.crm.internal_pricing') ? 'Full Access' : 'Restricted',
    tone: has('sensitive.crm.internal_pricing') ? 'full' : 'restricted',
  });

  // Finance
  const financeTabs = [
    ['finance.purchase', 'Purchase Invoices'],
    ['finance.expenses', 'Expenses'],
    ['finance.payment', 'Payments'],
    ['finance.receipt', 'Receipts'],
    ['finance.journal', 'Journals'],
    ['finance.bank_recon', 'Bank Recon'],
    ['finance.tax', 'Tax'],
  ].filter(([k]) => has(k)).map(([, label]) => label);

  if (financeTabs.length === 0 && !has('module.finance')) {
    summary.push({ group: 'Finance', summary: 'No Access', tone: 'none' });
  } else {
    summary.push({
      group: 'Finance',
      summary: financeTabs.length > 0 ? financeTabs.join(', ') : 'Limited Access',
      tone: financeTabs.length >= 6 ? 'full' : 'partial',
    });
  }

  return summary;
}

export function previewTemplateDiff(
  current: ReadonlyMap<string, ResolvedPermissionEntry>,
  templateRole: UserRole
): Array<{ key: string; from: boolean; to: boolean }> {
  const target = resolveEffectivePermissions({
    role: templateRole,
    isActive: true,
    legacyModules: null,
    overrides: null,
  });
  const diffs: Array<{ key: string; from: boolean; to: boolean }> = [];
  for (const [key, nextEntry] of target.entries()) {
    const prevAllowed = current.get(key)?.allowed ?? false;
    if (prevAllowed !== nextEntry.allowed) {
      diffs.push({ key, from: prevAllowed, to: nextEntry.allowed });
    }
  }
  return diffs;
}
