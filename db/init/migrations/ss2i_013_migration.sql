-- ss2i : relance sans reponse (docs/plans/archive-apres-envoi.md, partie 9). thread_followups porte la relance
-- en attente d'un fil archive apres un envoi (message declencheur, echeance, etat, motif de cloture) : elle
-- survit au deplacement de la ligne Archive -> Inbox et garde l'historique. Une seule relance `pending` par
-- (identite, fil). Le web lit et modifie (date, annulation) sous RLS, il ne cree ni ne supprime : le worker
-- ecrit hors RLS. mailbox_threads.no_reply_since sert la mention de la ligne de liste ; le trigger l'efface
-- quand message_count augmente (une reponse arrive) ou quand la ligne change de dossier (fil range de nouveau),
-- sur le modele de ss2i_mbth_expiry_guard (ss2i_011). Idempotent.
SET lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS public.thread_followups (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	owner_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
	identity_id uuid NOT NULL REFERENCES public.identities (id) ON DELETE CASCADE,
	thread_id uuid NOT NULL REFERENCES public.threads (id) ON DELETE CASCADE,
	sent_message_id text NOT NULL,
	sent_at timestamptz NOT NULL,
	due_at timestamptz NOT NULL,
	due_source text NOT NULL DEFAULT 'default',
	reason text,
	state text NOT NULL DEFAULT 'pending',
	closed_reason text,
	closed_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT thread_followups_state_check CHECK (state IN ('pending', 'fired', 'cancelled')),
	CONSTRAINT thread_followups_due_source_check CHECK (due_source IN ('default', 'mail', 'user'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_thread_followups_pending ON public.thread_followups (identity_id, thread_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS ix_thread_followups_due ON public.thread_followups (due_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS ix_thread_followups_thread ON public.thread_followups (thread_id);
CREATE INDEX IF NOT EXISTS ix_thread_followups_owner ON public.thread_followups (owner_id, created_at);
GRANT ALL ON public.thread_followups TO kurrier;
ALTER TABLE public.thread_followups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "thread_followups_select_owner" ON public.thread_followups;
CREATE POLICY "thread_followups_select_owner" ON public.thread_followups AS PERMISSIVE FOR SELECT TO "kurrier" USING ("thread_followups"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid);
DROP POLICY IF EXISTS "thread_followups_update_owner" ON public.thread_followups;
CREATE POLICY "thread_followups_update_owner" ON public.thread_followups AS PERMISSIVE FOR UPDATE TO "kurrier" USING ("thread_followups"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid) WITH CHECK ("thread_followups"."owner_id" = nullif(current_setting('request.jwt.claim.sub', true), '')::uuid);
ALTER TABLE public.mailbox_threads ADD COLUMN IF NOT EXISTS no_reply_since timestamptz;
CREATE OR REPLACE FUNCTION public.ss2i_mbth_no_reply_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.no_reply_since := NULL; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS ss2i_mbth_no_reply_guard ON public.mailbox_threads;
CREATE TRIGGER ss2i_mbth_no_reply_guard BEFORE UPDATE ON public.mailbox_threads
FOR EACH ROW WHEN (OLD.no_reply_since IS NOT NULL AND NEW.no_reply_since IS NOT NULL AND (NEW.message_count > OLD.message_count OR NEW.mailbox_id IS DISTINCT FROM OLD.mailbox_id)) EXECUTE FUNCTION public.ss2i_mbth_no_reply_guard();
