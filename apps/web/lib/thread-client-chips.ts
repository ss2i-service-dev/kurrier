// ss2i : puce « client » de la ligne d'un fil (liste classique). Pures : fetchClientsForThreads rend
// une ligne par (fil, client), la ligne d'un fil affiche le premier client et « +N » pour les autres.
// Test apps/web/test/thread-client-chips.ts.

export type ThreadClientChip = { companyId: number; name: string };
export type ThreadClientRow = ThreadClientChip & { threadId: string };

/** Lignes (fil, client) -> clients par fil, tries par nom puis id (ordre stable), sans doublon. */
export function groupClientsByThread(rows: ThreadClientRow[]): Record<string, ThreadClientChip[]> {
	const out: Record<string, ThreadClientChip[]> = {};
	for (const r of rows) {
		const name = String(r.name ?? "").trim();
		if (!name) continue;
		const list = (out[r.threadId] ??= []);
		if (!list.some((c) => c.companyId === r.companyId)) list.push({ companyId: r.companyId, name });
	}
	for (const list of Object.values(out)) {
		list.sort((a, b) => a.name.localeCompare(b.name) || a.companyId - b.companyId);
	}
	return out;
}

/** Puce a afficher pour un fil : le premier client, le nombre des autres, le titre (tous les noms). */
export function chipsForThread(
	clients: ThreadClientChip[] | undefined,
	excludeCompanyId?: number,
): { first: ThreadClientChip; more: number; title: string } | null {
	const list = (clients ?? []).filter((c) => c.companyId !== excludeCompanyId);
	if (!list.length) return null;
	return { first: list[0], more: list.length - 1, title: list.map((c) => c.name).join(", ") };
}
