// Relance sans reponse (docs/plans/archive-apres-envoi.md, sections 11, 17 et 20, MT18) : armement apres un
// envoi accepte. Appelee par le step « follow-up » d'envoi (send-mail.ts) avec le resultat de archiveAfterSend
// (`archived` : le fil a quitte l'Inbox). La detection est pure et synchrone (detectFollowUp, aucun job, aucun
// LLM, aucune cle) : tout se joue dans l'appel. Chaque envoi clot d'abord la relance precedente du fil
// (« resent »), puis le texte redige est juge ; le bouton « Reponse attendue ? » fige son etat dans
// rendered.followUpForce (on : arme meme sans demande detectee, off : n'arme jamais) et des regles apprises du
// workspace ; un etat force qui contredit l'heuristique s'enregistre comme cas (MT35). Ce fichier n'importe ni
// message-payload-parser.ts ni imap-move.ts (import circulaire, ils s'en servent).
import { db, mailboxes, mailboxThreads, messages } from "@db";
import {
	detectFollowUp,
	followUpCitedDueDate,
	followUpCloseReason,
	followUpDueAt,
	FOLLOW_UP_FORCED_REASON,
	FOLLOW_UP_LEARNED_PREFIX,
	learnedFollowUpMatch,
	parseFollowUpForce,
} from "@common";
import { htmlToText } from "@common/html-text";
import { and, eq, inArray } from "drizzle-orm";
import { armFollowUp, closeFollowUps, followUpEnabled, followUpOwnAddresses } from "./follow-up";
import { activeLearnedRules, deactivateLearnedRule, recordFollowUpCase } from "./follow-up-cases";
import { archiveOnSendEnabled } from "./sent-archive";

// Un nouvel envoi dans un fil deja range : archiveAfterSend rend "skipped" (plus de ligne Inbox a archiver),
// mais le fil est bien en Archive. Vrai quand le fil a une ligne Archive de l'identite et aucune ligne Inbox.
async function alreadyInArchive(identityId: string, threadId: string): Promise<boolean> {
	const placed = await db
		.select({ kind: mailboxes.kind })
		.from(mailboxThreads)
		.innerJoin(mailboxes, eq(mailboxes.id, mailboxThreads.mailboxId))
		.where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxes.identityId, identityId), inArray(mailboxes.kind, ["inbox", "archive"])));
	return placed.some((p) => p.kind === "archive") && !placed.some((p) => p.kind === "inbox");
}

// "armed" : relance posee ; "superseded" : une relance plus recente existe deja ; "no-reply-expected" : rien
// d'attendu (detection negative ou etat force off) ; "replied" / "resent" : la reponse d'un tiers ou un autre
// envoi de moi est deja dans le fil ; "skipped" : pas de relance pour cet envoi (fil non archive, mail
// automatique, reglage de relance ou d'archivage apres envoi coupe, pas d'identite ni de message). Idempotent : le rejeu d'un envoi ne cree rien de plus.
export async function followUpAfterSend(
	f: {
		row: { id: string; acceptedAt: Date | null; rendered: Record<string, any> | null };
		messageRowId: string;
		archived: boolean;
	},
	deps: {
		enabled?: typeof followUpEnabled;
		archiveEnabled?: typeof archiveOnSendEnabled;
		now?: Date;
		recordCase?: typeof recordFollowUpCase;
	} = {},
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
	const userId = String(r.senderUserId ?? r.ownerId);
	const force = parseFollowUpForce(r.followUpForce);
	const learned = await activeLearnedRules(db, String(r.workspaceId));
	const verdict = detectFollowUp(text, sentAt, { learned });

	// Un cas manque (vert force, heuristique non) ou un faux positif (rouge force, heuristique oui) s'enregistre
	// pour l'apprentissage, avant le controle du fil : il s'apprend meme quand l'envoi n'arme rien. Une panne
	// ici est journalisee et n'arrete jamais l'armement.
	if ((force === "on" && !verdict.expectsReply) || (force === "off" && verdict.expectsReply)) {
		const missed = force === "on";
		try {
			await (deps.recordCase ?? recordFollowUpCase)(db, {
				workspaceId: String(r.workspaceId),
				ownerId: userId,
				ledgerId: row.id,
				kind: missed ? "missed" : "false-positive",
				text,
				builtinReason: missed ? null : verdict.reason,
			});
		} catch (err: any) {
			console.error("[follow-up] case record failed:", err?.message ?? err);
		}
		// Une regle apprise qui vient de se tromper repasse en revue (jamais si une regle integree a parle).
		if (!missed && verdict.reason.startsWith(FOLLOW_UP_LEARNED_PREFIX)) {
			try {
				const rule = learnedFollowUpMatch(text, learned);
				if (rule) await deactivateLearnedRule(db, rule.id, "false-positive");
			} catch (err: any) {
				console.error("[follow-up] learned rule deactivation failed:", err?.message ?? err);
			}
		}
	}
	const expects = force === "on" ? true : force === "off" ? false : verdict.expectsReply;
	if (!expects) return "no-reply-expected";

	const [inbox] = await db
		.select({ ownerId: mailboxes.ownerId })
		.from(mailboxes)
		.where(and(eq(mailboxes.identityId, identityId), eq(mailboxes.kind, "inbox")))
		.limit(1);
	if (!inbox) return "skipped";
	if (!archived && !(await alreadyInArchive(identityId, sent.threadId))) return "skipped";
	const enabled = deps.enabled ?? followUpEnabled;
	if (!(await enabled(String(r.workspaceId), userId))) return "skipped";
	// Archivage apres envoi coupe pour l'identite : un fil en Archive l'a ete a la main, la relance n'est pas la
	// sienne (le bouton « Reponse attendue ? » applique la meme condition, followUpComposeConfig cote web).
	const archiveEnabled = deps.archiveEnabled ?? archiveOnSendEnabled;
	if (!(await archiveEnabled(String(r.workspaceId), userId, identityId))) return "skipped";

	// Une reponse deja arrivee (envoi lent, retry) rend la relance sans objet.
	const thread = await db
		.select({ messageId: messages.messageId, from: messages.from, date: messages.date, createdAt: messages.createdAt })
		.from(messages)
		.where(and(eq(messages.threadId, sent.threadId), eq(messages.ownerId, inbox.ownerId)));
	const closed = followUpCloseReason(thread, await followUpOwnAddresses(db, inbox.ownerId), { sentMessageId: sent.messageId, sentAt });
	if (closed) return closed;

	// Etat force sans demande detectee : pas de motif de la detection, l'echeance citee dans le texte s'il y en a une.
	const dueDate = verdict.expectsReply ? verdict.dueDate : followUpCitedDueDate(text, sentAt);
	const { dueAt, source } = followUpDueAt(sentAt, dueDate, now);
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
