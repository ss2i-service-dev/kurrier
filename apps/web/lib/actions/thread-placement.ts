"use server";

import { and, eq } from "drizzle-orm";
import { mailboxes, mailboxThreads } from "@db";
import { rlsClient } from "@/lib/actions/clients";
import type { ThreadPlacement } from "@/lib/thread-placement-pick";

// ss2i : dossiers de l'identite ou le fil est range (pickMovedPlacement). Meme client RLS que
// fetchThreadExpiry ; en erreur : liste vide, l'URL ne bloque jamais.
export const fetchThreadPlacements = async (threadId: string, identityId: string): Promise<ThreadPlacement[]> => {
	try {
		const rls = await rlsClient();
		const rows = await rls((tx) =>
			tx
				.select({ mailboxId: mailboxes.id, kind: mailboxes.kind, slug: mailboxes.slug, name: mailboxes.name })
				.from(mailboxThreads)
				.innerJoin(mailboxes, eq(mailboxes.id, mailboxThreads.mailboxId))
				.where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxes.identityId, identityId))),
		);
		return rows.map((r) => ({ mailboxId: String(r.mailboxId), kind: String(r.kind), slug: r.slug ?? null, name: r.name ?? null }));
	} catch {
		return [];
	}
};
