// ss2i : relance sans reponse apres un envoi archive (partie pure, sans base ni Redis ; cf.
// docs/plans/archive-apres-envoi.md section 10 et apps/worker/test/follow-up-contract.ts). Echeance a 07:00
// Paris, verdict du LLM, cloture evaluee sur l'etat du fil, jobId. Jours feries ignores (aucune table dans le depot).
import { isThirdParty } from "./sent-archive";

// Cle de workspaces.meta : { [userId]: boolean }, lue par coalesce(..., true).
export const FOLLOW_UP_META_KEY = "ss2iFollowUpOnSend";

export const FOLLOW_UP_TZ = "Europe/Paris";
export const FOLLOW_UP_HOUR = 7;
export const FOLLOW_UP_WORKING_DAYS = 3;
export const FOLLOW_UP_MAX_DAYS = 90;
export const FOLLOW_UP_LLM_TIMEOUT_MS = 20_000;

export type FollowUpVerdict = { expectsReply: boolean; dueDate: string | null; reason: string };

export type FollowUpState = "pending" | "fired" | "cancelled";
export type FollowUpClosedReason = "replied" | "resent" | "moved" | "left-archive" | "inbox" | "user" | "disabled";

export type FollowUpMsg = {
	messageId: string | null;
	from: unknown;
	date: Date | string | null;
	createdAt: Date | string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Jour civil a Paris, YYYY-MM-DD.
export function parisDay(d: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: FOLLOW_UP_TZ,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(d);
}

// Date murale YYYY-MM-DD -> instant UTC de minuit ; null si le texte n'est pas une date reelle.
const wallDay = (day: string): number | null => {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!m) return null;
	const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	return new Date(t).toISOString().slice(0, 10) === day ? t : null;
};

// Avance jour par jour sur la date murale, ne compte que lundi a vendredi, s'arrete au n-ieme compte.
export function addWorkingDays(day: string, n: number): string {
	let t = wallDay(day);
	if (t === null) throw new RangeError(`date invalide : ${day}`);
	let counted = 0;
	while (counted < n) {
		t += DAY_MS;
		const wd = new Date(t).getUTCDay();
		if (wd !== 0 && wd !== 6) counted++;
	}
	return new Date(t).toISOString().slice(0, 10);
}

const parisHour = (d: Date): number =>
	Number(
		new Intl.DateTimeFormat("en-GB", { timeZone: FOLLOW_UP_TZ, hour: "2-digit", hourCycle: "h23" }).format(d),
	);

// Instant de 07:00 a Paris ce jour-la (decalage d'ete 2 puis d'hiver 1 teste, celui qui retombe sur 7 h est garde) ;
// null si la date est invalide ou tombe un samedi ou un dimanche.
export function followUpSlot(day: string): Date | null {
	const t = wallDay(day);
	if (t === null) return null;
	const wd = new Date(t).getUTCDay();
	if (wd === 0 || wd === 6) return null;
	const [y, m, d] = day.split("-").map(Number);
	for (const off of [1, 2]) {
		const slot = new Date(Date.UTC(y, m - 1, d, FOLLOW_UP_HOUR - off));
		if (parisHour(slot) === FOLLOW_UP_HOUR && parisDay(slot) === day) return slot;
	}
	return null;
}

// Echeance de la relance : jour ouvre qui suit la date limite du mail (si plausible), sinon 3e jour ouvre apres
// l'envoi ; jamais dans le passe (sinon 07:00 du jour ouvre suivant `now`).
export function followUpDueAt(
	sentAt: Date,
	dueDate: string | null,
	now: Date = new Date(),
): { dueAt: Date; source: "default" | "mail" } {
	const sentDay = parisDay(sentAt);
	const limit = dueDate === null ? null : wallDay(dueDate);
	const from = wallDay(sentDay) as number;
	const useMail = limit !== null && limit >= from && limit - from <= FOLLOW_UP_MAX_DAYS * DAY_MS;
	const source = useMail ? "mail" : "default";
	let day = useMail ? addWorkingDays(dueDate as string, 1) : addWorkingDays(sentDay, FOLLOW_UP_WORKING_DAYS);
	let dueAt = followUpSlot(day) as Date;
	if (dueAt.getTime() <= now.getTime()) {
		day = addWorkingDays(parisDay(now), 1);
		dueAt = followUpSlot(day) as Date;
	}
	return { dueAt, source };
}

// Sortie du LLM : objet avec `expectsReply` booleen ; dueDate gardee si date reelle, reason coupee a 200 caracteres.
export function parseFollowUpVerdict(raw: unknown): FollowUpVerdict | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const o = raw as Record<string, unknown>;
	if (typeof o.expectsReply !== "boolean") return null;
	const dueDate = typeof o.dueDate === "string" && wallDay(o.dueDate) !== null ? o.dueDate : null;
	const reason = typeof o.reason === "string" ? o.reason.trim().slice(0, 200) : "";
	return { expectsReply: o.expectsReply, dueDate, reason };
}

const time = (d: Date | string | null): number => (d == null ? NaN : new Date(d).getTime());

// Cloture evaluee sur l'etat : parmi les messages autres que le declencheur et dates apres l'envoi, un tiers ->
// `replied`, sinon un message de moi -> `resent`. Date interne IMAP, sinon createdAt (convention de la garde A).
export function followUpCloseReason(
	msgs: FollowUpMsg[],
	ownAddresses: Iterable<string>,
	o: { sentMessageId: string; sentAt: Date },
): "replied" | "resent" | null {
	const own = [...ownAddresses];
	const after = msgs.filter((m) => m.messageId !== o.sentMessageId && time(m.date ?? m.createdAt) > o.sentAt.getTime());
	if (after.some((m) => isThirdParty(m.from, own))) return "replied";
	return after.length ? "resent" : null;
}

// JJ/MM a Paris.
export function followUpDayLabel(d: Date | string): string {
	const [, m, day] = parisDay(new Date(d)).split("-");
	return `${day}/${m}`;
}

// Pas de « : » (BullMQ 5 refuse les deux-points dans un id personnalise).
export function followUpDetectJobId(ledgerId: string): string {
	return `follow-up-detect-${ledgerId}`;
}

export function followUpMoveJobId(o: { mailboxId: string; bucket: string }): string {
	return `follow-up-${o.mailboxId}-${o.bucket}`;
}
