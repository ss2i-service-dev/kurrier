-- ss2i : bouton « Reponse attendue ? » et regles apprises (docs/plans/archive-apres-envoi.md, partie 18).
-- follow_up_cases porte un cas ou l'utilisateur a corrige la detection de la relance (`missed` : il force
-- « attendue » sans detection ; `false-positive` : il force « rien » alors qu'une regle a touche), l'explication
-- du LLM, le motif propose et son etat. Les regles apprises du workspace sont les lignes `rule_state = 'active'`
-- (motif seul, lu hors RLS apres controle d'appartenance) ; l'extrait du mail n'est lisible que par son auteur
-- (RLS proprietaire). Le worker cree le cas hors RLS (pas de policy INSERT) ; le web lit, modifie et supprime.
-- Idempotent.
SET lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS public.follow_up_cases (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	workspace_id uuid NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
	owner_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
	ledger_id text NOT NULL,
	kind text NOT NULL,
	excerpt text NOT NULL,
	builtin_reason text,
	llm_state text NOT NULL DEFAULT 'none',
	llm_claimed_at timestamptz,
	explanation text,
	rule_pattern text,
	rule_lang text,
	rule_state text NOT NULL DEFAULT 'none',
	rule_note text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT follow_up_cases_kind_check CHECK (kind IN ('missed', 'false-positive')),
	CONSTRAINT follow_up_cases_llm_state_check CHECK (llm_state IN ('none', 'todo', 'running', 'done', 'failed')),
	CONSTRAINT follow_up_cases_rule_state_check CHECK (rule_state IN ('none', 'active', 'review')),
	CONSTRAINT follow_up_cases_rule_check CHECK (rule_state = 'none' OR rule_pattern IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_follow_up_cases_ledger ON public.follow_up_cases (ledger_id);
CREATE INDEX IF NOT EXISTS ix_follow_up_cases_owner ON public.follow_up_cases (owner_id, created_at);
CREATE INDEX IF NOT EXISTS ix_follow_up_cases_rules ON public.follow_up_cases (workspace_id) WHERE rule_state = 'active';
CREATE INDEX IF NOT EXISTS ix_follow_up_cases_todo ON public.follow_up_cases (owner_id) WHERE llm_state = 'todo';
GRANT ALL ON public.follow_up_cases TO kurrier;
ALTER TABLE public.follow_up_cases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "follow_up_cases_select_owner" ON public.follow_up_cases;
CREATE POLICY "follow_up_cases_select_owner" ON public.follow_up_cases AS PERMISSIVE FOR SELECT TO "kurrier" USING ("follow_up_cases"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid);
DROP POLICY IF EXISTS "follow_up_cases_update_owner" ON public.follow_up_cases;
CREATE POLICY "follow_up_cases_update_owner" ON public.follow_up_cases AS PERMISSIVE FOR UPDATE TO "kurrier" USING ("follow_up_cases"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid) WITH CHECK ("follow_up_cases"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid);
DROP POLICY IF EXISTS "follow_up_cases_delete_owner" ON public.follow_up_cases;
CREATE POLICY "follow_up_cases_delete_owner" ON public.follow_up_cases AS PERMISSIVE FOR DELETE TO "kurrier" USING ("follow_up_cases"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid);
