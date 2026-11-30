// Archivage apres envoi : lecture du reglage de l'utilisateur qui envoie pour l'identite d'envoi,
// lu dans le meta du workspace (workspaces.meta.ss2iArchiveOnSend[<userId>][<identityId>], meme
// rangement par utilisateur que ss2iRfcStyle). Valeur absente -> actif sur un compte Gmail (deduit
// des boites de l'identite deja en base, sans appel IMAP), inactif ailleurs (archiveOnSendFor de
// @common). Workspace introuvable ou lecture en erreur -> false, on ne range pas sans certitude.
// Ce fichier n'importe jamais message-payload-parser.ts (import circulaire, il sert aussi a la
// garde B de l'ingestion).
import { db, mailboxes, workspaces } from "@db";
import { archiveOnSendFor, isGmailMailboxMetas } from "@common";
import { eq } from "drizzle-orm";

export async function archiveOnSendEnabled(
	workspaceId: string,
	userId: string,
	identityId: string,
): Promise<boolean> {
	try {
		const [ws] = await db
			.select({ meta: workspaces.metaData })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1);
		if (!ws) return false;
		const boxes = await db
			.select({ meta: mailboxes.metaData })
			.from(mailboxes)
			.where(eq(mailboxes.identityId, identityId));
		return archiveOnSendFor(ws.meta, userId, identityId, isGmailMailboxMetas(boxes.map((b) => b.meta)));
	} catch (err: any) {
		console.error("[sent-archive] archive-on-send lookup failed:", err?.message ?? err);
		return false;
	}
}
