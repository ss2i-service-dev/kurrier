"use server";
// SS2i : pouls de la boite de reception, interroge toutes les 20 s par le
// navigateur pour reperer un nouveau message (liste actualisee ; en Outlook, son,
// pastille et compteur dans le titre de l'onglet). Sous RLS, deux lectures
// d'index :
//  - latest : date du dernier message recu dans les Inbox (index
//    idx_messages_mailbox_date). Elle n'avance qu'a l'arrivee d'un message :
//    remettre un fil en non lu, desarchiver un vieux message ou repondre ne la
//    change pas (sinon, faux « nouveau message ») ;
//  - unread : nombre de fils non lus de l'Inbox (index ix_mbth_mailbox_unread),
//    comme le compteur de la barre laterale ;
//  - threads : nombre de fils de l'Inbox (index ix_mbth_mailbox_unread, prefixe mailbox_id), pour que la liste suive
//    un fil range hors de l'Inbox par le worker (archivage apres envoi, regle, nettoyage, expiration) sans
//    nouveau message (lib/pulse-refresh.ts) ;
//  - followUp : relance sans reponse posee depuis moins de 2 minutes (thread_followups, index
//    ix_thread_followups_owner), pour le toast « relance posee » : la detection est asynchrone, rien n'est
//    possible a l'envoi (lib/follow-up-toast.ts). Une date choisie par l'utilisateur n'est pas annoncee. Lecture
//    separee : une erreur ici ne coupe pas le reste du pouls.
//  - followUpCaseTodo : un cas « reponse attendue ? » attend son explication (follow_up_cases.llm_state = 'todo', cle
//    ANTHROPIC_API_KEY presente) ; le premier onglet ouvert appelle explainNextFollowUpCase, hors du pouls. Lecture
//    separee : `false` en cas d'erreur.
import { sql } from "drizzle-orm";
import { getServerEnv } from "@schema";
import { rlsClient } from "@/lib/actions/clients";

export async function kInboxPulse(): Promise<{
	unread: number;
	latest: string | null;
	threads: number;
	followUp: { key: string; dueAt: string; subject: string | null } | null;
	followUpCaseTodo: boolean;
} | null> {
	try {
		const rls = await rlsClient();
		const res: any = await rls((tx) =>
			tx.execute(sql`
				with inbox as (select id from mailboxes where slug = 'inbox')
				select
					(select count(*) from mailbox_threads mt
					  where mt.mailbox_id in (select id from inbox)
					    and mt.unread_count > 0
					    and (mt.snoozed_until is null or mt.snoozed_until <= now())) as unread,
					(select count(*) from mailbox_threads mt
					  where mt.mailbox_id in (select id from inbox)) as threads,
					(select max(last_date) from (
						select (select m.date from messages m
						         where m.mailbox_id = i.id and m.date is not null
						         order by m.date desc limit 1) as last_date
						from inbox i
					) d) as latest
			`),
		);
		const row = (res?.rows ?? res ?? [])[0] ?? {};
		const latest = row.latest ? new Date(row.latest).toISOString() : null;
		return {
			unread: Number(row.unread ?? 0),
			latest,
			threads: Number(row.threads ?? 0),
			followUp: await recentFollowUp(rls),
			followUpCaseTodo: await caseTodo(rls),
		};
	} catch {
		return null;
	}
}

// Un cas de l'utilisateur (RLS : owner_id) attend son explication et la cle du service d'analyse existe ; la cle
// absente evite de signaler un cas que rien ne traitera.
async function caseTodo(rls: Awaited<ReturnType<typeof rlsClient>>) {
	try {
		if (!getServerEnv().ANTHROPIC_API_KEY?.trim()) return false;
		const res: any = await rls((tx) =>
			tx.execute(sql`select exists (select 1 from follow_up_cases where llm_state = 'todo') as todo`),
		);
		const r = (res?.rows ?? res ?? [])[0];
		return r?.todo === true || r?.todo === "t";
	} catch {
		return false;
	}
}

// La relance `pending` la plus recente de l'utilisateur (RLS : owner_id), posee depuis moins de 2 minutes
// par la detection ; la cle change a chaque nouvelle relance ou nouvel envoi dans le meme fil.
async function recentFollowUp(rls: Awaited<ReturnType<typeof rlsClient>>) {
	try {
		const res: any = await rls((tx) =>
			tx.execute(sql`
				select f.id, f.sent_at, f.due_at,
					(select mt.subject from mailbox_threads mt
					  where mt.thread_id = f.thread_id and mt.identity_id = f.identity_id
					  limit 1) as subject
				from thread_followups f
				where f.state = 'pending'
				  and f.due_source <> 'user'
				  and f.due_at > now()
				  and f.updated_at > now() - interval '2 minutes'
				order by f.updated_at desc
				limit 1
			`),
		);
		const r = (res?.rows ?? res ?? [])[0];
		if (!r) return null;
		const sentAt = new Date(r.sent_at).toISOString();
		return { key: `${r.id}|${sentAt}`, dueAt: new Date(r.due_at).toISOString(), subject: r.subject ?? null };
	} catch {
		return null;
	}
}
