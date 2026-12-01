// ss2i : archivage du fil apres l'envoi d'une reponse (partie pure, sans base ni Redis ; cf.
// docs/plans/archive-apres-envoi.md et apps/worker/test/sent-archive-guard.ts). Garde A : le fil ne
// part pas si son placement Inbox contient un message d'un tiers non lu ou plus recent que
// l'acceptation de l'envoi par le SMTP (une reponse ne se cache jamais) ; le message auquel on
// repond, et ce qui le precede, ne compte pas comme non lu.
import { parseAddressField } from "./address-field";

// Cle de workspaces.meta : { [userId]: { [identityId]: boolean } }, lue par archiveOnSendFor.
export const ARCHIVE_ON_SEND_META_KEY = "ss2iArchiveOnSend";

// Reglage de l'utilisateur pour une identite : la valeur enregistree ([userId][identityId]), sinon
// un booleen a plat [userId] (ancien format, valable pour toutes les identites), sinon actif. Samuel
// 30/11 : « un email qu'on vient d'envoyer, par défaut, il est archivé » ; le defaut reserve aux
// comptes Gmail laissait toute boite pro en Inbox (constate le 01/12 : 54 fils, dernier message du
// proprietaire).
export function archiveOnSendFor(meta: unknown, userId: string, identityId: string): boolean {
	const perUser = (meta as Record<string, unknown> | null | undefined)?.[ARCHIVE_ON_SEND_META_KEY];
	const mine = perUser && typeof perUser === "object" ? (perUser as Record<string, unknown>)[userId] : undefined;
	if (typeof mine === "boolean") return mine;
	const v = mine && typeof mine === "object" ? (mine as Record<string, unknown>)[identityId] : undefined;
	return typeof v === "boolean" ? v : true;
}

// Garde B : au-dela, la copie revenue en Inbox n'est plus celle d'un envoi courant (backfill d'historique).
export const SENT_ARCHIVE_COPY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Valeur du champ `sentArchive` du job `mail:move`.
// answeredAt : date du message auquel l'envoi repond (In-Reply-To), absente pour un transfert ou un
// nouveau mail.
export type SentArchiveMark = { acceptedAt: string | null; answeredAt?: string | null };

export type SentArchiveMsg = {
	id: string;
	threadId: string;
	from: unknown;
	seen: boolean | null;
	date: Date | string | null;
	createdAt: Date | string | null;
};

const norm = (a: string) => a.trim().toLowerCase();

const ownSet = (ownAddresses: Iterable<string>): Set<string> => {
	const set = new Set<string>();
	for (const a of ownAddresses) {
		const n = norm(a);
		if (n.includes("@")) set.add(n);
	}
	return set;
};

// Premiere adresse de l'expediteur ; sans adresse lisible, un tiers (dans le doute, le fil reste).
export function isThirdParty(from: unknown, ownAddresses: Iterable<string>): boolean {
	const first = parseAddressField(from)[0];
	if (!first) return true;
	return !ownSet(ownAddresses).has(norm(first.address));
}

const time = (d: Date | string | null): number => (d == null ? NaN : new Date(d).getTime());

// threadId de chaque message tiers non lu, ou date apres acceptedAt (date interne IMAP, sinon createdAt).
// acceptedAt nul : seul le bras « non lu » joue. answeredAt (date du message auquel on repond) : un
// message non lu date jusqu'a lui est traite par la reponse et ne garde pas le fil (Samuel 01/12 : « je
// réponds, on archive direct ») ; un message arrive apres lui garde toujours le fil.
export function sentArchiveBlockedThreads(
	msgs: SentArchiveMsg[],
	ownAddresses: Iterable<string>,
	acceptedAt: Date | null,
	answeredAt: Date | null = null,
): Set<string> {
	const own = ownSet(ownAddresses);
	const limit = acceptedAt ? acceptedAt.getTime() : null;
	const answered = answeredAt && !isNaN(answeredAt.getTime()) ? answeredAt.getTime() : null;
	const blocked = new Set<string>();
	for (const m of msgs) {
		if (!isThirdParty(m.from, own)) continue;
		const t = time(m.date ?? m.createdAt);
		const after = limit !== null && t > limit;
		const handled = answered !== null && t <= answered;
		if ((m.seen !== true && !handled) || after) blocked.add(m.threadId);
	}
	return blocked;
}

// L'adresse figure dans To ou Cc : un envoi a soi-meme reste en Inbox.
export function addressedTo(msg: { to: unknown; cc: unknown }, address: string): boolean {
	const a = norm(address);
	if (!a.includes("@")) return false;
	return [msg.to, msg.cc].some((f) => parseAddressField(f).some((p) => norm(p.address) === a));
}

// Pas de « : » (BullMQ 5 refuse les deux-points dans un id personnalise) ; un id par cause, jamais par fil seul.
export function sentArchiveJobId(o: {
	cause: "send" | "copy";
	ref: string;
	mailboxId: string;
	threadId: string;
}): string {
	return `sent-archive-${o.cause}-${o.ref}-${o.mailboxId}-${o.threadId}`;
}
