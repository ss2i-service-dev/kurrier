// SS2i : quand rafraichir la liste d'apres le pouls de l'Inbox (kInboxPulse), sans dependance serveur pour
// rester testable.
//  - « new » : un message plus recent est arrive (le notifier joue le son) ;
//  - « moved » : meme dernier message mais le nombre de fils de l'Inbox a change (le worker a range un fil
//    envoye, une regle, le nettoyage ou l'expiration l'ont sorti, un desarchivage l'a remis) : on rafraichit
//    sans son ;
//  - null : rien a faire (premier pouls compris : il n'y a rien a comparer).
export type PulseSnapshot = { latest: string | null; threads: number };

export function pulseRefreshReason(prev: PulseSnapshot | undefined, next: PulseSnapshot): "new" | "moved" | null {
	if (!prev) return null;
	if (next.latest && (!prev.latest || next.latest > prev.latest)) return "new";
	if (next.threads !== prev.threads) return "moved";
	return null;
}
