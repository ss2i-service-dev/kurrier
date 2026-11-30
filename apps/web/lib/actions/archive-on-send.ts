"use server";

import { and, eq, sql } from "drizzle-orm";
import { db, workspaceMembers, workspaces } from "@db";
import { getWorkspaceId } from "@/lib/actions/clients";
import { isSignedIn } from "@/lib/actions/auth";

// Archivage apres envoi : le fil quitte l'Inbox une fois la reponse partie (docs/plans/
// archive-apres-envoi.md). Option par utilisateur, active par defaut, rangee dans
// workspaces.meta.ss2iArchiveOnSend[<userId>] (cle ARCHIVE_ON_SEND_META_KEY de @common/sent-archive,
// meme principe que rfc-style.ts). Le worker la lit apres un envoi accepte. Sans contexte ou en
// erreur on rend true : c'est le defaut affiche. Aucun revalidatePath, aucun layout ne lit l'option.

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

export async function archiveOnSendEnabled() {
	try {
		const ctx = await context();
		if (!ctx) return true;
		const [row] = await db
			.select({
				on: sql<boolean>`coalesce((${workspaces.metaData}->'ss2iArchiveOnSend'->>${ctx.userId}::text)::boolean, true)`,
			})
			.from(workspaces)
			.where(eq(workspaces.id, ctx.workspaceId))
			.limit(1);
		return row ? Boolean(row.on) : true;
	} catch {
		return true;
	}
}

export async function setArchiveOnSendEnabled(enabled: boolean) {
	const ctx = await context();
	if (!ctx) return { success: false, error: "Not authenticated" };
	await db.execute(sql`
		update workspaces
		set meta = (case when jsonb_typeof(meta) = 'object' then meta else '{}'::jsonb end) || jsonb_build_object(
			'ss2iArchiveOnSend',
			coalesce(meta->'ss2iArchiveOnSend', '{}'::jsonb)
				|| jsonb_build_object(${ctx.userId}::text, ${Boolean(enabled)}::boolean)
		)
		where id = ${ctx.workspaceId}::uuid
	`);
	return { success: true };
}
