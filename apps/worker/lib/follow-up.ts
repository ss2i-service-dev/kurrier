// Relance sans reponse (docs/plans/archive-apres-envoi.md, section 9) : reglage de l'utilisateur qui
// envoie, adresses propres du proprietaire, pose et cloture d'une relance dans thread_followups
// (migration ss2i_013). Le reglage vit dans le meta du workspace (meme rangement que
// ss2iArchiveOnSend : workspaces.meta.ss2iFollowUpOnSend[<userId>]), actif par defaut ; workspace
// introuvable ou lecture en erreur -> false, on ne pose pas de relance sans certitude. Ce fichier
// n'importe ni message-payload-parser.ts ni imap-move.ts (import circulaire, ils s'en servent).
import { db, workspaces } from "@db";
import { FOLLOW_UP_META_KEY, type FollowUpClosedReason } from "@common";
import { eq, sql } from "drizzle-orm";

type Dbh = { execute: (q: any) => Promise<any> };

const rowsOf = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

export async function followUpEnabled(workspaceId: string, userId: string): Promise<boolean> {
	try {
		const [row] = await db
			.select({
				on: sql<boolean>`coalesce((${workspaces.metaData}->${FOLLOW_UP_META_KEY}::text->>${userId}::text)::boolean, true)`,
			})
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1);
		return row ? Boolean(row.on) : false;
	} catch (err: any) {
		console.error("[follow-up] follow-up-on-send lookup failed:", err?.message ?? err);
		return false;
	}
}

// Adresses du proprietaire (identites de type email) : sert a distinguer ses propres messages de
// ceux d'un tiers (followUpCloseReason).
export async function followUpOwnAddresses(dbh: Dbh, ownerId: string): Promise<string[]> {
	const res = await dbh.execute(sql`select value from identities where owner_id = ${ownerId}::uuid and kind = 'email'`);
	return rowsOf(res).map((r) => String(r.value));
}

export type ArmFollowUp = {
	ownerId: string;
	identityId: string;
	threadId: string;
	sentMessageId: string;
	sentAt: Date;
	dueAt: Date;
	dueSource: "default" | "mail";
	reason: string;
};

// Une seule relance `pending` par identite et fil (index unique partiel) : un nouvel envoi plus
// recent remplace celle en attente, un envoi plus ancien (rejeu tardif) ne touche rien -> null.
export async function armFollowUp(dbh: Dbh, o: ArmFollowUp): Promise<string | null> {
	const res = await dbh.execute(sql`
		insert into thread_followups (owner_id, identity_id, thread_id, sent_message_id, sent_at, due_at, due_source, reason)
		values (${o.ownerId}::uuid, ${o.identityId}::uuid, ${o.threadId}::uuid, ${o.sentMessageId}, ${o.sentAt.toISOString()}::timestamptz,
			${o.dueAt.toISOString()}::timestamptz, ${o.dueSource}, ${o.reason})
		on conflict (identity_id, thread_id) where state = 'pending' do update set
			sent_message_id = excluded.sent_message_id, sent_at = excluded.sent_at, due_at = excluded.due_at,
			due_source = excluded.due_source, reason = excluded.reason, updated_at = now()
		where thread_followups.sent_at <= excluded.sent_at
		returning id
	`);
	const [row] = rowsOf(res);
	return row ? String(row.id) : null;
}

export type CloseFollowUps = {
	reason: FollowUpClosedReason;
	ids?: string[];
	identityId?: string;
	threadIds?: string[];
	exceptSentMessageId?: string;
	ownerId?: string;
};

// Clot les relances `pending` qui repondent a tous les filtres fournis ; sans filtre de selection
// (ids, identityId, threadIds, ownerId), rend 0 : jamais « tout clore » par oubli. Rend le nombre de relances closes.
export async function closeFollowUps(dbh: Dbh, o: CloseFollowUps): Promise<number> {
	return (await closeFollowUpRows(dbh, o)).length;
}

// Meme cloture, rend les relances closes (id, fil) : de quoi les rouvrir si l'operation qui les a closes echoue.
export async function closeFollowUpRows(dbh: Dbh, o: CloseFollowUps): Promise<{ id: string; threadId: string }[]> {
	if (o.ids && !o.ids.length) return [];
	if (o.threadIds && !o.threadIds.length) return [];
	if (!o.ids && !o.identityId && !o.threadIds && !o.ownerId) return [];
	const res = await dbh.execute(sql`
		update thread_followups set state = 'cancelled', closed_reason = ${o.reason}, closed_at = now(), updated_at = now()
		where state = 'pending'
		${o.ids ? sql`and id = any(${`{${o.ids.join(",")}}`}::uuid[])` : sql``}
		${o.identityId ? sql`and identity_id = ${o.identityId}::uuid` : sql``}
		${o.threadIds ? sql`and thread_id = any(${`{${o.threadIds.join(",")}}`}::uuid[])` : sql``}
		${o.exceptSentMessageId ? sql`and sent_message_id <> ${o.exceptSentMessageId}` : sql``}
		${o.ownerId ? sql`and owner_id = ${o.ownerId}::uuid` : sql``}
		returning id, thread_id
	`);
	return rowsOf(res).map((r) => ({ id: String(r.id), threadId: String(r.thread_id) }));
}
