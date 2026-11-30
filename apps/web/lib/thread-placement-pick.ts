// ss2i : fonction pure (testee par test/thread-placement.ts, sans base ni alias).
// Fil ouvert sous un dossier qu'il a quitte (archive apres envoi, plan archive-apres-envoi.md) :
// une URL ne bloque jamais, on montre le fil la ou il est range. Renvoie le placement a viser,
// ou null si le fil est encore dans le dossier de l'URL ou n'a aucun placement presentable.
export type ThreadPlacement = { mailboxId: string; kind: string; slug: string | null; name: string | null };

// Envoyes, Brouillons et Boite d'envoi ne sont jamais un « rangement » du fil.
const ORDER = ["archive", "custom", "inbox", "spam", "trash"];

export function pickMovedPlacement(urlMailboxId: string, placements: ThreadPlacement[]): ThreadPlacement | null {
	if (placements.some((p) => String(p.mailboxId) === String(urlMailboxId))) return null;
	let best: ThreadPlacement | null = null;
	let bestRank = ORDER.length;
	for (const p of placements) {
		const rank = ORDER.indexOf(p.kind);
		if (rank >= 0 && rank < bestRank) {
			best = p;
			bestRank = rank;
		}
	}
	return best;
}
