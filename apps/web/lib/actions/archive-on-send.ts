"use server";

import { and, eq, sql } from "drizzle-orm";
import { db, identities, mailboxes, workspaceMembers, workspaces } from "@db";
import { archiveOnSendFor, isGmailMailboxMetas } from "@common/sent-archive";
import { getWorkspaceId } from "@/lib/actions/clients";
import { isSignedIn } from "@/lib/actions/auth";

// Archivage apres envoi : le fil quitte l'Inbox une fois la reponse partie (docs/plans/
// archive-apres-envoi.md). Option par utilisateur ET par identite, rangee dans
// workspaces.meta.ss2iArchiveOnSend[<userId>][<identityId>] (cle ARCHIVE_ON_SEND_META_KEY de
// @common/sent-archive, meme principe que rfc-style.ts). Valeur absente : actif sur un compte Gmail
// (deduit des boites de l'identite, comme le worker via archiveOnSendFor), inactif ailleurs. Le worker
// la lit apres un envoi accepte. Sans contexte ou en erreur on rend false, comme le worker. Aucun
// revalidatePath, aucun layout ne lit l'option.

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

export async function archiveOnSendEnabled(identityId: string) {
	try {
		const ctx = await context();
		if (!ctx) return false;
		const [ws] = await db
			.select({ meta: workspaces.metaData })
			.from(workspaces)
			.where(eq(workspaces.id, ctx.workspaceId))
			.limit(1);
		if (!ws) return false;
		const boxes = await db
			.select({ meta: mailboxes.metaData })
			.from(mailboxes)
			.where(and(eq(mailboxes.identityId, identityId), eq(mailboxes.workspaceId, ctx.workspaceId)));
		return archiveOnSendFor(ws.meta, ctx.userId, identityId, isGmailMailboxMetas(boxes.map((b) => b.meta)));
	} catch {
		return false;
	}
}

export async function setArchiveOnSendEnabled(identityId: string, enabled: boolean) {
	// Une erreur base rend { success: false, error } : l'interrupteur des reglages se remet et un toast le dit.
	try {
		const ctx = await context();
		if (!ctx) return { success: false, error: "Not authenticated" };
		// L'identite doit appartenir au workspace de l'utilisateur : on n'ecrit jamais une cle libre.
		const [identity] = await db
			.select({ id: identities.id })
			.from(identities)
			.where(and(eq(identities.id, identityId), eq(identities.workspaceId, ctx.workspaceId)))
			.limit(1);
		if (!identity) return { success: false, error: "Identity not found" };
		// Un booleen a plat [userId] (ancien format) est remplace par l'objet par identite.
		await db.execute(sql`
			update workspaces
			set meta = (case when jsonb_typeof(meta) = 'object' then meta else '{}'::jsonb end) || jsonb_build_object(
				'ss2iArchiveOnSend',
				(case when jsonb_typeof(meta->'ss2iArchiveOnSend') = 'object' then meta->'ss2iArchiveOnSend' else '{}'::jsonb end)
					|| jsonb_build_object(
						${ctx.userId}::text,
						(case when jsonb_typeof(meta->'ss2iArchiveOnSend'->${ctx.userId}::text) = 'object' then meta->'ss2iArchiveOnSend'->${ctx.userId}::text else '{}'::jsonb end)
							|| jsonb_build_object(${identityId}::text, ${Boolean(enabled)}::boolean)
					)
			)
			where id = ${ctx.workspaceId}::uuid
		`);
		return { success: true };
	} catch {
		return { success: false, error: "Failed" };
	}
}
