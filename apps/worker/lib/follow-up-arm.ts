// Relance sans reponse (docs/plans/archive-apres-envoi.md, sections 11, 17 et 20, MT18) : armement apres un
// envoi accepte. Appelee par le step « follow-up » d'envoi (send-mail.ts) avec le resultat de archiveAfterSend
// (`archived` : le fil a quitte l'Inbox). La detection est pure et synchrone (detectFollowUp, aucun job, aucun
// LLM, aucune cle) : tout se joue dans l'appel. Chaque envoi clot d'abord la relance precedente du fil
// (« resent »), puis le texte redige est juge ; le bouton « Reponse attendue ? » fige son etat dans
// rendered.followUpForce (on : arme meme sans demande detectee, off : n'arme jamais). Ce fichier n'importe ni
// message-payload-parser.ts ni imap-move.ts (import circulaire, ils s'en servent).
import { db, mailboxes, messages } from "@db";
import {
	detectFollowUp,
	followUpCloseReason,
	followUpDueAt,
	FOLLOW_UP_FORCED_REASON,
	parseFollowUpForce,
} from "@common";
import { htmlToText } from "@common/html-text";
import { and, eq } from "drizzle-orm";
import { armFollowUp, closeFollowUps, followUpEnabled, followUpOwnAddresses } from "./follow-up";

// "armed" : relance posee ; "superseded" : une relance plus recente existe deja ; "no-reply-expected" : rien
// d'attendu (detection negative ou etat force off) ; "replied" / "resent" : la reponse d'un tiers ou un autre
// envoi de moi est deja dans le fil ; "skipped" : pas de relance pour cet envoi (fil non archive, mail
// automatique, reglage coupe, pas d'identite ni de message). Idempotent : le rejeu d'un envoi ne cree rien de plus.
export async function followUpAfterSend(
	f: {
		row: { id: string; acceptedAt: Date | null; rendered: Record<string, any> | null };
		messageRowId: string;
		archived: boolean;
	},
	deps: { enabled?: typeof followUpEnabled; now?: Date } = {},
): Promise<"armed" | "superseded" | "no-reply-expected" | "replied" | "resent" | "skipped"> {
	const { row, messageRowId, archived } = f;
	const r = row.rendered;
	if (!r?.identityId) return "skipped";
	const identityId = String(r.identityId);
	const [sent] = await db
		.select({ threadId: messages.threadId, messageId: messages.messageId })
		.from(messages)
		.where(eq(messages.id, messageRowId))
		.limit(1);
	if (!sent?.threadId) return "skipped";

	// Un nouvel envoi remplace la relance precedente du fil ; le rejeu du meme envoi ne clot rien.
	await closeFollowUps(db, { reason: "resent", identityId, threadIds: [sent.threadId], exceptSentMessageId: sent.messageId });
	if (r.autoMail) return "skipped";

	// Le texte juge est celui que le bouton a montre (texte redige seul, fige a l'acceptation) ; sur une ligne
	// figee avant ce champ, le texte assemble, ou le html passe par htmlToText.
	const text =
		typeof r.followUpText === "string" ? r.followUpText : String(r.text || (r.html ? htmlToText(String(r.html)) : ""));
	const now = deps.now ?? new Date();
	const sentAt = row.acceptedAt ?? now;
	const force = parseFollowUpForce(r.followUpForce);
	const verdict = detectFollowUp(text, sentAt);
	const expects = force === "on" ? true : force === "off" ? false : verdict.expectsReply;
	if (!expects) return "no-reply-expected";

	if (!archived) return "skipped";
	const [inbox] = await db
		.select({ ownerId: mailboxes.ownerId })
		.from(mailboxes)
		.where(and(eq(mailboxes.identityId, identityId), eq(mailboxes.kind, "inbox")))
		.limit(1);
	if (!inbox) return "skipped";
	const enabled = deps.enabled ?? followUpEnabled;
	if (!(await enabled(String(r.workspaceId), String(r.senderUserId ?? r.ownerId)))) return "skipped";

	// Une reponse deja arrivee (envoi lent, retry) rend la relance sans objet.
	const thread = await db
		.select({ messageId: messages.messageId, from: messages.from, date: messages.date, createdAt: messages.createdAt })
		.from(messages)
		.where(and(eq(messages.threadId, sent.threadId), eq(messages.ownerId, inbox.ownerId)));
	const closed = followUpCloseReason(thread, await followUpOwnAddresses(db, inbox.ownerId), { sentMessageId: sent.messageId, sentAt });
	if (closed) return closed;

	// Etat force sans demande detectee : pas de motif de la detection, ni d'echeance citee.
	const { dueAt, source } = followUpDueAt(sentAt, verdict.expectsReply ? verdict.dueDate : null, now);
	const id = await armFollowUp(db, {
		ownerId: inbox.ownerId,
		identityId,
		threadId: sent.threadId,
		sentMessageId: sent.messageId,
		sentAt,
		dueAt,
		dueSource: source,
		reason: verdict.expectsReply ? verdict.reason : FOLLOW_UP_FORCED_REASON,
	});
	return id ? "armed" : "superseded";
}
