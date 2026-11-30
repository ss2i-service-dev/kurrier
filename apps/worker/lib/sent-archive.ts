// Archivage apres envoi : lecture du reglage de l'utilisateur qui envoie, lu dans le meta du
// workspace (meme rangement que ss2iRfcStyle : workspaces.meta.ss2iArchiveOnSend[<userId>]).
// Actif par defaut ; workspace introuvable ou lecture en erreur -> false, on ne range pas
// sans certitude. Ce fichier n'importe jamais message-payload-parser.ts (import circulaire,
// il sert aussi a la garde B de l'ingestion).
import { db, workspaces } from "@db";
import { ARCHIVE_ON_SEND_META_KEY } from "@common";
import { eq, sql } from "drizzle-orm";

export async function archiveOnSendEnabled(workspaceId: string, userId: string): Promise<boolean> {
	try {
		const [row] = await db
			.select({
				on: sql<boolean>`coalesce((${workspaces.metaData}->${ARCHIVE_ON_SEND_META_KEY}::text->>${userId}::text)::boolean, true)`,
			})
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1);
		return row ? Boolean(row.on) : false;
	} catch (err: any) {
		console.error("[sent-archive] archive-on-send lookup failed:", err?.message ?? err);
		return false;
	}
}
