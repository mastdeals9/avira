-- =============================================================================
-- Phase 1 Corrections — Granular Regulatory Permissions, Versioning,
-- Immutability, Audit History & Statutory Waiver Safeguards
-- Branch: feat/import-regulatory-phase1 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
-- =============================================================================

-- 1. Extend import_regulatory_rules with full applicability, versioning & waiver columns
ALTER TABLE public.import_regulatory_rules
  ADD COLUMN IF NOT EXISTS pharmaceutical_grade text,
  ADD COLUMN IF NOT EXISTS manufacturing_site text,
  ADD COLUMN IF NOT EXISTS dispatch_country text,
  ADD COLUMN IF NOT EXISTS intended_use text,
  ADD COLUMN IF NOT EXISTS waiver_authority text,
  ADD COLUMN IF NOT EXISTS waiver_evidence text,
  ADD COLUMN IF NOT EXISTS waiver_approved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS waiver_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS version_number integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS supersedes_rule_id uuid REFERENCES public.import_regulatory_rules(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS retired_at timestamptz,
  ADD COLUMN IF NOT EXISTS retired_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS retirement_reason text,
  ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

-- Statutory override waiver guard:
-- An approved shipment_override that waives a requirement ('optional' or 'not_applicable')
-- must carry explicit authority, evidence, and approver identity.
ALTER TABLE public.import_regulatory_rules
  DROP CONSTRAINT IF EXISTS chk_statutory_waiver_authority;

ALTER TABLE public.import_regulatory_rules
  ADD CONSTRAINT chk_statutory_waiver_authority CHECK (
    verification_status <> 'approved'
    OR inheritance_layer <> 'shipment_override'
    OR requirement_status NOT IN ('optional', 'not_applicable')
    OR (
      coalesce(btrim(waiver_authority), '') <> ''
      AND coalesce(btrim(waiver_evidence), '') <> ''
      AND waiver_approved_by IS NOT NULL
    )
  );

-- 2. Immutable Regulatory Rule Audit History
CREATE TABLE IF NOT EXISTS public.import_regulatory_rule_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id uuid NOT NULL,
  action text NOT NULL CHECK (
    action IN ('created', 'updated', 'submitted', 'approved', 'superseded', 'retired', 'waiver_recorded')
  ),
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  old_values jsonb,
  new_values jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_irra_rule_id
  ON public.import_regulatory_rule_audit (rule_id, created_at DESC);

ALTER TABLE public.import_regulatory_rule_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.import_regulatory_rule_audit FROM PUBLIC, anon;
GRANT SELECT ON public.import_regulatory_rule_audit TO authenticated;
-- No direct INSERT/UPDATE/DELETE granted to authenticated; written exclusively by trigger.

DROP POLICY IF EXISTS "Authorized users can view rule audit history" ON public.import_regulatory_rule_audit;
CREATE POLICY "Authorized users can view rule audit history"
  ON public.import_regulatory_rule_audit FOR SELECT TO authenticated
  USING (
    public.user_has_permission('import_control.view')
    OR public.user_has_permission('import_control.prepare_rules')
    OR public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('module.import-control-tower')
  );

-- 3. Immutability & Audit Trigger for Approved Regulatory Rules
CREATE OR REPLACE FUNCTION public.enforce_regulatory_rule_immutability_and_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_action text;
  v_actor uuid := auth.uid();
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.verification_status IN ('approved', 'retired') THEN
      RAISE EXCEPTION 'Approved or retired regulatory rules cannot be deleted. Retire or supersede the rule instead.'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.verification_status = 'approved' THEN
      IF NOT public.user_has_permission('import_control.approve_rules') THEN
        RAISE EXCEPTION 'Permission import_control.approve_rules is required to approve a regulatory rule.'
          USING ERRCODE = '42501';
      END IF;
      NEW.approved_by := COALESCE(NEW.approved_by, v_actor);
      NEW.approved_at := COALESCE(NEW.approved_at, now());
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.verification_status = 'retired' THEN
    RAISE EXCEPTION 'Retired regulatory rules are immutable. Create a new rule version instead.'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.verification_status = 'approved' THEN
    -- Allow ONLY retiring an approved rule with explicit reason & approver permission.
    IF NEW.verification_status = 'retired'
       AND NEW.document_type = OLD.document_type
       AND NEW.inheritance_layer = OLD.inheritance_layer
       AND NEW.requirement_status = OLD.requirement_status
       AND NEW.requirement_source = OLD.requirement_source
       AND NEW.document_scope = OLD.document_scope
       AND COALESCE(NEW.source_reference, '') = COALESCE(OLD.source_reference, '')
       AND NEW.effective_from = OLD.effective_from
       AND COALESCE(NEW.effective_to, '9999-12-31'::date) = COALESCE(OLD.effective_to, '9999-12-31'::date)
       AND COALESCE(NEW.profile_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(OLD.profile_id, '00000000-0000-0000-0000-000000000000'::uuid)
       AND COALESCE(NEW.product_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(OLD.product_id, '00000000-0000-0000-0000-000000000000'::uuid)
       AND COALESCE(NEW.product_source_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(OLD.product_source_id, '00000000-0000-0000-0000-000000000000'::uuid)
    THEN
      IF NOT public.user_has_permission('import_control.approve_rules') THEN
        RAISE EXCEPTION 'Permission import_control.approve_rules is required to retire an approved regulatory rule.'
          USING ERRCODE = '42501';
      END IF;
      IF coalesce(btrim(NEW.retirement_reason), '') = '' THEN
        RAISE EXCEPTION 'A retirement_reason is required when retiring an approved regulatory rule.'
          USING ERRCODE = '23514';
      END IF;
      NEW.retired_by := COALESCE(NEW.retired_by, v_actor);
      NEW.retired_at := COALESCE(NEW.retired_at, now());
      NEW.is_active := false;
    ELSE
      RAISE EXCEPTION 'Approved regulatory rules cannot be silently overwritten. Create a new version referencing supersedes_rule_id or retire this rule.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.verification_status = 'approved' AND OLD.verification_status <> 'approved' THEN
    IF NOT public.user_has_permission('import_control.approve_rules') THEN
      RAISE EXCEPTION 'Permission import_control.approve_rules is required to approve a regulatory rule.'
        USING ERRCODE = '42501';
    END IF;
    NEW.approved_by := COALESCE(NEW.approved_by, v_actor);
    NEW.approved_at := COALESCE(NEW.approved_at, now());
  END IF;

  NEW.updated_at := now();
  NEW.updated_by := v_actor;

  v_action := CASE
    WHEN NEW.verification_status = 'retired' AND OLD.verification_status = 'approved' THEN 'retired'
    WHEN NEW.verification_status = 'approved' AND OLD.verification_status <> 'approved' THEN 'approved'
    WHEN NEW.verification_status = 'under_review' AND OLD.verification_status <> 'under_review' THEN 'submitted'
    ELSE 'updated'
  END;

  INSERT INTO public.import_regulatory_rule_audit (rule_id, action, actor_id, old_values, new_values, reason)
  VALUES (NEW.id, v_action, v_actor, to_jsonb(OLD), to_jsonb(NEW), NEW.retirement_reason);

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.log_regulatory_rule_created()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.import_regulatory_rule_audit (rule_id, action, actor_id, old_values, new_values, reason)
  VALUES (
    NEW.id,
    CASE WHEN NEW.supersedes_rule_id IS NOT NULL THEN 'superseded' ELSE 'created' END,
    auth.uid(),
    NULL,
    to_jsonb(NEW),
    NEW.notes
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_irr_protect_approved ON public.import_regulatory_rules;
CREATE TRIGGER trg_irr_protect_approved
  BEFORE INSERT OR UPDATE OR DELETE ON public.import_regulatory_rules
  FOR EACH ROW EXECUTE FUNCTION public.enforce_regulatory_rule_immutability_and_audit();

DROP TRIGGER IF EXISTS trg_irr_audit_insert ON public.import_regulatory_rules;
CREATE TRIGGER trg_irr_audit_insert
  AFTER INSERT ON public.import_regulatory_rules
  FOR EACH ROW EXECUTE FUNCTION public.log_regulatory_rule_created();

-- 4. Replace admin/manager-only RLS with granular user_has_permission() policies
--    (Zero hardcoded employee names or emails; works with existing Permission Toolbox overrides!)

-- Profiles
DROP POLICY IF EXISTS "Active internal users can view regulatory profiles" ON public.import_regulatory_profiles;
DROP POLICY IF EXISTS "Admin or manager can manage regulatory profiles" ON public.import_regulatory_profiles;

CREATE POLICY "Authorized users can view regulatory profiles"
  ON public.import_regulatory_profiles FOR SELECT TO authenticated
  USING (
    public.user_has_permission('import_control.view')
    OR public.user_has_permission('import_control.manage_regulatory_profiles')
    OR public.user_has_permission('module.import-control-tower')
  );

CREATE POLICY "Authorized users can manage regulatory profiles"
  ON public.import_regulatory_profiles FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_regulatory_profiles'))
  WITH CHECK (public.user_has_permission('import_control.manage_regulatory_profiles'));

-- Rules (split prepare vs approve!)
DROP POLICY IF EXISTS "Active internal users can view regulatory rules" ON public.import_regulatory_rules;
DROP POLICY IF EXISTS "Admin or manager can manage regulatory rules" ON public.import_regulatory_rules;

CREATE POLICY "Authorized users can view regulatory rules"
  ON public.import_regulatory_rules FOR SELECT TO authenticated
  USING (
    public.user_has_permission('import_control.view')
    OR public.user_has_permission('import_control.prepare_rules')
    OR public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('module.import-control-tower')
  );

CREATE POLICY "Authorized preparers can insert draft regulatory rules"
  ON public.import_regulatory_rules FOR INSERT TO authenticated
  WITH CHECK (
    (public.user_has_permission('import_control.prepare_rules') AND verification_status IN ('draft', 'ai_suggested', 'under_review'))
    OR public.user_has_permission('import_control.approve_rules')
  );

CREATE POLICY "Authorized users can update regulatory rules"
  ON public.import_regulatory_rules FOR UPDATE TO authenticated
  USING (
    (public.user_has_permission('import_control.prepare_rules') AND verification_status IN ('draft', 'ai_suggested', 'under_review'))
    OR public.user_has_permission('import_control.approve_rules')
  )
  WITH CHECK (
    (public.user_has_permission('import_control.prepare_rules') AND verification_status IN ('draft', 'ai_suggested', 'under_review'))
    OR public.user_has_permission('import_control.approve_rules')
  );

CREATE POLICY "Authorized approvers can delete unapproved rules"
  ON public.import_regulatory_rules FOR DELETE TO authenticated
  USING (
    public.user_has_permission('import_control.approve_rules')
    AND verification_status IN ('draft', 'ai_suggested', 'under_review')
  );

-- Knowledge Bank
DROP POLICY IF EXISTS "Active internal users can view regulatory knowledge" ON public.import_regulatory_knowledge;
DROP POLICY IF EXISTS "Admin or manager can manage regulatory knowledge" ON public.import_regulatory_knowledge;

CREATE POLICY "Authorized users can view regulatory knowledge"
  ON public.import_regulatory_knowledge FOR SELECT TO authenticated
  USING (
    public.user_has_permission('import_control.view')
    OR public.user_has_permission('import_control.prepare_rules')
    OR public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('module.import-control-tower')
  );

CREATE POLICY "Authorized users can insert regulatory knowledge"
  ON public.import_regulatory_knowledge FOR INSERT TO authenticated
  WITH CHECK (
    public.user_has_permission('import_control.prepare_rules')
    OR public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('import_control.manage_regulatory_profiles')
  );

CREATE POLICY "Authorized approvers can review regulatory knowledge"
  ON public.import_regulatory_knowledge FOR UPDATE TO authenticated
  USING (
    public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('import_control.manage_regulatory_profiles')
  )
  WITH CHECK (
    public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('import_control.manage_regulatory_profiles')
  );
