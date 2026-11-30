// ss2i : archivage du fil apres l'envoi d'une reponse (partie pure, sans base ni Redis ; cf.
// docs/plans/archive-apres-envoi.md et apps/worker/test/sent-archive-guard.ts). Garde A : le fil ne
// part pas si son placement Inbox contient un message d'un tiers non lu ou plus recent que
// l'acceptation de l'envoi par le SMTP (une reponse ne se cache jamais).
import { parseAddressField } from "./address-field";

// Cle de workspaces.meta : { [userId]: { [identityId]: boolean } }, lue par archiveOnSendFor.
export const ARCHIVE_ON_SEND_META_KEY = "ss2iArchiveOnSend";

// Compte Gmail, deduit des boites deja en base (mailboxes.meta, sans appel IMAP) : un chemin sous
// [Gmail] ou le special-use \All, meme critere que isGmailAccountFromBoxes (discover-gmail.ts).
export function isGmailMailboxMetas(metas: Iterable<unknown>): boolean {
	for (const m of metas) {
		const imap = (m as { imap?: { path?: unknown; specialUse?: unknown } } | null)?.imap;
		if (!imap) continue;
		if (typeof imap.path === "string" && /^\[gmail\]/i.test(imap.path)) return true;
		if (typeof imap.specialUse === "string" && imap.specialUse.toLowerCase() === "\\all") return true;
	}
	return false;
}

// Reglage de l'utilisateur pour une identite : la valeur enregistree ([userId][identityId]), sinon
// un booleen a plat [userId] (ancien format, valable pour toutes les identites), sinon le defaut
// de l'identite : actif sur un compte Gmail (c'est le comportement de son interface), inactif ailleurs.
export function archiveOnSendFor(
	meta: unknown,
	userId: string,
	identityId: string,
	isGmail: boolean,
): boolean {
	const perUser = (meta as Record<string, unknown> | null | undefined)?.[ARCHIVE_ON_SEND_META_KEY];
	const mine = perUser && typeof perUser === "object" ? (perUser as Record<string, unknown>)[userId] : undefined;
	if (typeof mine === "boolean") return mine;
	const v = mine && typeof mine === "object" ? (mine as Record<string, unknown>)[identityId] : undefined;
	return typeof v === "boolean" ? v : isGmail;
}

// Garde B : au-dela, la copie revenue en Inbox n'est plus celle d'un envoi courant (backfill d'historique).
export const SENT_ARCHIVE_COPY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Valeur du champ `sentArchive` du job `mail:move`.
export type SentArchiveMark = { acceptedAt: string | null };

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
// acceptedAt nul : seul le bras « non lu » joue.
export function sentArchiveBlockedThreads(
	msgs: SentArchiveMsg[],
	ownAddresses: Iterable<string>,
	acceptedAt: Date | null,
): Set<string> {
	const own = ownSet(ownAddresses);
	const limit = acceptedAt ? acceptedAt.getTime() : null;
	const blocked = new Set<string>();
	for (const m of msgs) {
		if (!isThirdParty(m.from, own)) continue;
		const after = limit !== null && time(m.date ?? m.createdAt) > limit;
		if (m.seen !== true || after) blocked.add(m.threadId);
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
