"use server";

import { and, eq, sql } from "drizzle-orm";
import { db, mailboxes, mailboxThreads, threadFollowups, workspaceMembers, workspaces } from "@db";
import { followUpSlot } from "@common/follow-up";
import { getWorkspaceId, rlsClient } from "@/lib/actions/clients";
import { isSignedIn } from "@/lib/actions/auth";

// Relance sans reponse (docs/plans/archive-apres-envoi.md, partie 9) : un message envoye qui attend une
// reponse ramene le fil archive en Inbox, non lu, a l'echeance si personne n'a repondu. Option par
// utilisateur, active par defaut, rangee dans workspaces.meta.ss2iFollowUpOnSend[<userId>] (cle
// FOLLOW_UP_META_KEY de @common/follow-up, meme principe qu'archive-on-send.ts). Le worker pose et
// declenche les relances hors RLS ; le web ne fait que lire, repousser la date et annuler, sous RLS, sur
// une relance encore `pending` de l'utilisateur : ni insert ni delete.

async function context() {
	const user = await isSignedIn();
	if (!user) return null;
	const workspaceId = await getWorkspaceId();
	if (!workspaceId || workspaceId === "undefined") return null;
	const [member] = await db
		.select({ id: workspaceMembers.id })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(workspaceMembers.userId, user.id),
			),
		)
		.limit(1);
	if (!member) return null;
	return { userId: String(user.id), workspaceId };
}

export async function followUpOnSendEnabled() {
	try {
		const ctx = await context();
		if (!ctx) return true;
		const [row] = await db
			.select({
				on: sql<boolean>`coalesce((${workspaces.metaData}->'ss2iFollowUpOnSend'->>${ctx.userId}::text)::boolean, true)`,
			})
			.from(workspaces)
			.where(eq(workspaces.id, ctx.workspaceId))
			.limit(1);
		return row ? Boolean(row.on) : true;
	} catch {
		return true;
	}
}

// Couper le reglage clot les relances en attente de l'utilisateur : rien ne doit revenir apres le choix. Une
// erreur base rend { success: false, error } : l'interrupteur des reglages se remet et un toast le dit.
export async function setFollowUpOnSendEnabled(enabled: boolean) {
	try {
		const ctx = await context();
		if (!ctx) return { success: false, error: "Not authenticated" };
		await db.execute(sql`
			update workspaces
			set meta = (case when jsonb_typeof(meta) = 'object' then meta else '{}'::jsonb end) || jsonb_build_object(
				'ss2iFollowUpOnSend',
				coalesce(meta->'ss2iFollowUpOnSend', '{}'::jsonb)
					|| jsonb_build_object(${ctx.userId}::text, ${Boolean(enabled)}::boolean)
			)
			where id = ${ctx.workspaceId}::uuid
		`);
		if (!enabled) {
			const rls = await rlsClient();
			await rls((tx) =>
				tx.execute(sql`
					update thread_followups
					set state = 'cancelled', closed_reason = 'disabled', closed_at = now(), updated_at = now()
					where owner_id = ${ctx.userId}::uuid and state = 'pending'
				`),
			);
		}
		return { success: true };
	} catch {
		return { success: false, error: "Failed" };
	}
}

// Relance en attente du fil et mention « Pas de reponse depuis » de sa ligne Inbox. La relance n'est rendue
// que si le fil n'est pas deja en Inbox de l'identite (sinon il est revenu ou a recu une reponse). En
// erreur : les deux null, l'URL ne bloque jamais.
export async function fetchThreadFollowUp(
	threadId: string,
	identityId: string,
): Promise<{
	pending: { id: string; dueAt: string; sentAt: string; reason: string | null } | null;
	noReplySince: string | null;
}> {
	try {
		const rls = await rlsClient();
		const [inbox] = await rls((tx) =>
			tx
				.select({ noReplySince: mailboxThreads.noReplySince })
				.from(mailboxThreads)
				.innerJoin(mailboxes, eq(mailboxes.id, mailboxThreads.mailboxId))
				.where(
					and(
						eq(mailboxThreads.threadId, threadId),
						eq(mailboxes.identityId, identityId),
						eq(mailboxes.kind, "inbox"),
					),
				)
				.limit(1),
		);
		const noReplySince = inbox?.noReplySince ? new Date(inbox.noReplySince).toISOString() : null;
		if (inbox) return { pending: null, noReplySince };
		const [row] = await rls((tx) =>
			tx
				.select({
					id: threadFollowups.id,
					dueAt: threadFollowups.dueAt,
					sentAt: threadFollowups.sentAt,
					reason: threadFollowups.reason,
				})
				.from(threadFollowups)
				.where(
					and(
						eq(threadFollowups.threadId, threadId),
						eq(threadFollowups.identityId, identityId),
						eq(threadFollowups.state, "pending"),
					),
				)
				.limit(1),
		);
		return {
			pending: row
				? {
						id: String(row.id),
						dueAt: new Date(row.dueAt).toISOString(),
						sentAt: new Date(row.sentAt).toISOString(),
						reason: row.reason ?? null,
					}
				: null,
			noReplySince,
		};
	} catch {
		return { pending: null, noReplySince: null };
	}
}

// Nouvelle date de retour (07:00 Paris du jour choisi, lundi a vendredi, a venir, un an au plus). Les erreurs
// sont des codes (weekday, range, auth, gone, failed) que le bandeau traduit par k(en, fr).
export async function rescheduleFollowUp(
	id: string,
	day: string,
): Promise<{ ok: true; dueAt: string } | { ok: false; error: string }> {
	const slot = followUpSlot(day);
	if (!slot) return { ok: false, error: "weekday" };
	const now = Date.now();
	if (slot.getTime() <= now || slot.getTime() > now + 365 * 24 * 3600 * 1000) {
		return { ok: false, error: "range" };
	}
	try {
		const ctx = await context();
		if (!ctx) return { ok: false, error: "auth" };
		const rls = await rlsClient();
		const res: any = await rls((tx) =>
			tx.execute(sql`
				update thread_followups
				set due_at = ${slot.toISOString()}::timestamptz, due_source = 'user', updated_at = now()
				where id = ${String(id)}::uuid and owner_id = ${ctx.userId}::uuid and state = 'pending'
				returning id
			`),
		);
		if (!(res?.rows ?? res ?? []).length) return { ok: false, error: "gone" };
		return { ok: true, dueAt: slot.toISOString() };
	} catch {
		return { ok: false, error: "failed" };
	}
}

// Meme codes que rescheduleFollowUp : auth, gone (plus en attente), failed (erreur base).
export async function cancelFollowUp(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const ctx = await context();
		if (!ctx) return { ok: false, error: "auth" };
		const rls = await rlsClient();
		const res: any = await rls((tx) =>
			tx.execute(sql`
				update thread_followups
				set state = 'cancelled', closed_reason = 'user', closed_at = now(), updated_at = now()
				where id = ${String(id)}::uuid and owner_id = ${ctx.userId}::uuid and state = 'pending'
				returning id
			`),
		);
		if (!(res?.rows ?? res ?? []).length) return { ok: false, error: "gone" };
		return { ok: true };
	} catch {
		return { ok: false, error: "failed" };
	}
}
