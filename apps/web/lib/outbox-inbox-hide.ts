import { sql, type SQL } from "drizzle-orm";

// ss2i : un fil dont la reponse (ou le transfert) est en Boite d'envoi quitte l'Inbox tout de suite,
// sans attendre la fin du delai d'annulation (Samuel le 01/12/2026). L'archivage apres envoi
// (docs/plans/archive-apres-envoi.md) ne deplace le fil qu'une fois l'envoi accepte ; d'ici la, la
// liste de l'Inbox le masque. Annuler l'envoi le fait revenir : la ligne ledger n'est plus en attente.
// Un envoi accepte reste masquant pendant PENDING_SEND_GRACE_SECONDS, le temps du move ; si la garde
// de l'archivage le retient en Inbox, il y reapparait apres ce delai. Un message arrive dans le fil
// apres le clic sur Envoyer le garde visible, sauf la copie du message envoye (meme Message-ID) ;
// pas last_activity_at, que cette copie remonte dans l'Inbox (packages/common/src/mail.ts).

export const PENDING_SEND_GRACE_SECONDS = 120;

// Inbox seulement, et seulement quand l'archivage apres envoi est actif pour l'identite : sinon le
// fil resterait en Inbox apres l'envoi, il ne doit pas disparaitre pendant.
export function hidesPendingSends(mailboxSlug: string, archiveOnSend: boolean): boolean {
	return mailboxSlug === "inbox" && archiveOnSend;
}

// Condition a ajouter au WHERE d'une requete sur mailbox_threads. Jointure sur l'uuid (cle primaire de
// messages), pas sur id::text qui parcourait toute la table ; une valeur qui n'est pas un uuid ne joint rien.
export function hiddenByPendingSend(): SQL {
	return sql`not exists (
		select 1 from "draft_messages" "dm"
		join "messages" "om" on "om"."id" = case
			when "dm"."payload" ->> 'originalMessageId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
			then ("dm"."payload" ->> 'originalMessageId')::uuid
		end
		where "om"."thread_id" = "mailbox_threads"."thread_id"
			and "dm"."identity_id" = "mailbox_threads"."identity_id"
			and ("dm"."status" in ('scheduled', 'sending')
				or ("dm"."status" = 'sent' and "dm"."accepted_at" > now() - interval '${sql.raw(String(PENDING_SEND_GRACE_SECONDS))} seconds'))
			and not exists (
				select 1 from "messages" "nm"
				where "nm"."thread_id" = "om"."thread_id"
					and "nm"."draft" = false
					and "nm"."created_at" > "dm"."created_at"
					and "nm"."message_id" is distinct from "dm"."message_id"
			)
	)`;
}
