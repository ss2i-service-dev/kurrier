// Relance sans reponse, etat force, regles apprises et cas enregistres a l'envoi (lib/follow-up-arm.ts, MT35 de
// docs/plans/archive-apres-envoi.md sections 18 a 20 et 28) : followUpAfterSend lit rendered.followUpForce
// (on : arme meme sans demande detectee, off : n'arme jamais), juge le texte avec les regles apprises du
// workspace, et enregistre un cas quand l'etat force contredit l'heuristique (missed : vert force sans demande
// detectee ; false-positive : rouge force avec demande detectee, la regle apprise en cause passe a `review`).
// L'enregistrement d'un cas n'arrete jamais l'armement. Un fil deja en Archive (sans ligne Inbox) compte comme
// archive. Base de test : voir mcp-test-env.ts pour le lancement.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, mailboxes, messages, threads, workspaces } from "@db";
import { detectFollowUp, followUpCitedDueDate, followUpDueAt, FOLLOW_UP_FORCED_REASON, FOLLOW_UP_LEARNED_PREFIX, upsertMailboxThreadItem } from "@common";
import { eq, sql } from "drizzle-orm";
import { followUpAfterSend } from "../lib/follow-up-arm";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;
type Sent = Awaited<ReturnType<typeof sendIn>>;

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));
const addr = (a: string) => ({ value: [{ address: a, name: "" }], html: "", text: "" });

const NOW = new Date("2026-12-07T12:00:00Z");
const SENT = new Date("2026-12-07T10:00:00Z");
const TIERS = "tiers@client.invalid";
const ASK = "Peux-tu me confirmer le rendez-vous ?";
const NO_ASK = "Voici le devis.";
const LEARNED_TEXT = "Tu me dis ca demain.";
const LEARNED_PATTERN = "tu me dis * demain";
// ledger_id est unique sur toute la table et la base persiste : un suffixe par passage.
const RUN = Math.random().toString(36).slice(2, 8);

let seq = 0;

async function msgIn(f: Fixture, mailboxId: string, o: { threadId: string; from: string; messageId: string; date: Date; upsert?: boolean }) {
	const [m] = await db
		.insert(messages)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			mailboxId,
			threadId: o.threadId,
			messageId: o.messageId,
			subject: "fil",
			text: "corps",
			from: addr(o.from) as any,
			date: o.date,
			seen: true,
			metaData: {},
		} as any)
		.returning();
	if (o.upsert) await upsertMailboxThreadItem(m.id);
	return m;
}

// Un envoi accepte : mon message dans Envoyes (fil `threadId` ou fil neuf) et la ligne du ledger factice.
async function sendIn(f: Fixture, rendered: Record<string, any>, o: { threadId?: string } = {}) {
	const threadId =
		o.threadId ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning())[0].id;
	const messageId = `<force-${RUN}-${++seq}@x>`;
	const m = await msgIn(f, f.sent.id, { threadId, from: f.email, messageId, date: SENT });
	const ledgerId = `ledger-force-${RUN}-${seq}`;
	const row = {
		id: ledgerId,
		acceptedAt: SENT,
		rendered: {
			identityId: f.identity.id,
			workspaceId: f.workspace.id,
			ownerId: f.user.id,
			senderUserId: f.user.id,
			threadId,
			text: "",
			...rendered,
		},
	};
	return { row, messageRowId: m.id, threadId, messageId, ledgerId };
}

const run = (s: Sent, archived = true, deps: Parameters<typeof followUpAfterSend>[1] = {}) =>
	followUpAfterSend({ row: s.row, messageRowId: s.messageRowId, archived }, { now: NOW, archiveEnabled: async () => true, ...deps });

const linesOf = async (threadId: string) =>
	rows(await db.execute(sql`select state, closed_reason, due_at, due_source, reason from thread_followups where thread_id = ${threadId}::uuid order by created_at`));

const casesOf = async (ledgerId: string) => rows(await db.execute(sql`select * from follow_up_cases where ledger_id = ${ledgerId}`));

async function main() {
	const f = await createUserFixture("fu-force");

	console.log("# vert force sans demande detectee : relance et cas missed");
	assert(!detectFollowUp(NO_ASK, SENT).expectsReply, "depart : le texte n'a pas de demande detectee");
	const a1 = await sendIn(f, { followUpText: NO_ASK, followUpForce: "on" });
	assert((await run(a1)) === "armed", "force on sans demande -> armed");
	const [l1] = await linesOf(a1.threadId);
	assert(l1.state === "pending" && l1.reason === FOLLOW_UP_FORCED_REASON, `relance pending, reason de l'etat force (${l1.reason})`);
	assert(new Date(l1.due_at).getTime() === followUpDueAt(SENT, null, NOW).dueAt.getTime() && l1.due_source === "default", "echeance par defaut");
	const [c1, ...rest1] = await casesOf(a1.ledgerId);
	assert(rest1.length === 0 && c1.kind === "missed" && c1.llm_state === "todo" && c1.excerpt === NO_ASK, `un cas missed en todo (${c1?.kind}, ${c1?.llm_state})`);
	assert(c1.workspace_id === f.workspace.id && c1.owner_id === f.user.id, "cas au workspace et au proprietaire de l'envoi");

	const dated = "Voici le devis, a valider d'ici vendredi.";
	assert(!detectFollowUp(dated, SENT).expectsReply && followUpCitedDueDate(dated, SENT) === "2026-12-11", "depart : echeance citee sans demande detectee");
	const a2 = await sendIn(f, { followUpText: dated, followUpForce: "on" });
	assert((await run(a2)) === "armed", "force on avec echeance citee -> armed");
	const [l2] = await linesOf(a2.threadId);
	assert(
		l2.due_source === "mail" && new Date(l2.due_at).getTime() === followUpDueAt(SENT, "2026-12-11", NOW).dueAt.getTime() && l2.reason === FOLLOW_UP_FORCED_REASON,
		`echeance citee -> due_source mail (${l2.due_source})`,
	);

	console.log("# rouge force avec demande detectee : cas false-positive");
	const verdict = detectFollowUp(ASK, SENT);
	assert(verdict.expectsReply, "depart : le texte a une demande detectee");
	const b1 = await sendIn(f, { followUpText: ASK, followUpForce: "off" });
	assert((await run(b1)) === "no-reply-expected", "force off avec demande -> no-reply-expected");
	assert((await linesOf(b1.threadId)).length === 0, "force off : aucune relance");
	const [c2, ...rest2] = await casesOf(b1.ledgerId);
	assert(rest2.length === 0 && c2.kind === "false-positive" && c2.llm_state === "none" && c2.builtin_reason === verdict.reason, `cas false-positive avec builtin_reason (${c2?.builtin_reason})`);

	console.log("# etat qui confirme l'heuristique ou absent : aucun cas");
	const n1 = await sendIn(f, { followUpText: ASK, followUpForce: "on" });
	assert((await run(n1)) === "armed" && (await linesOf(n1.threadId))[0].reason === verdict.reason, "on avec demande detectee : armed, reason de la detection");
	const n2 = await sendIn(f, { followUpText: NO_ASK, followUpForce: "off" });
	assert((await run(n2)) === "no-reply-expected", "off sans demande : no-reply-expected");
	const n3 = await sendIn(f, { followUpText: ASK });
	assert((await run(n3)) === "armed", "champ absent avec demande : armed (comportement de MT18)");
	const n4 = await sendIn(f, { followUpText: NO_ASK });
	assert((await run(n4)) === "no-reply-expected", "champ absent sans demande : no-reply-expected");
	for (const s of [n1, n2, n3, n4]) assert((await casesOf(s.ledgerId)).length === 0, `aucun cas (${s.ledgerId})`);

	console.log("# regle apprise active");
	const g = await createUserFixture("fu-force-rule");
	await db.execute(sql`delete from follow_up_cases where workspace_id = ${g.workspace.id}::uuid`);
	assert(!detectFollowUp(LEARNED_TEXT, SENT).expectsReply, "depart : aucune regle integree ne touche");
	const [{ id: ruleId }] = rows(
		await db.execute(sql`
			insert into follow_up_cases (workspace_id, owner_id, ledger_id, kind, excerpt, rule_pattern, rule_lang, rule_state)
			values (${g.workspace.id}::uuid, ${g.user.id}::uuid, ${`rule-force-${RUN}`}, 'missed', 'x', ${LEARNED_PATTERN}, 'fr', 'active')
			returning id`),
	);
	const r1 = await sendIn(g, { followUpText: LEARNED_TEXT });
	assert((await run(r1)) === "armed", "regle apprise qui touche, champ absent -> armed");
	const [rl1] = await linesOf(r1.threadId);
	assert(rl1.reason === FOLLOW_UP_LEARNED_PREFIX + LEARNED_PATTERN, `reason prefixee (${rl1.reason})`);
	assert((await casesOf(r1.ledgerId)).length === 0, "aucun cas");

	const r2 = await sendIn(g, { followUpText: LEARNED_TEXT, followUpForce: "off" });
	assert((await run(r2)) === "no-reply-expected", "meme regle et off -> no-reply-expected");
	assert((await linesOf(r2.threadId)).length === 0, "aucune relance");
	const [rc2] = await casesOf(r2.ledgerId);
	assert(rc2?.kind === "false-positive" && rc2.builtin_reason === FOLLOW_UP_LEARNED_PREFIX + LEARNED_PATTERN, `cas false-positive (${rc2?.builtin_reason})`);
	const [rule] = rows(await db.execute(sql`select rule_state, rule_note from follow_up_cases where id = ${ruleId}::uuid`));
	assert(rule.rule_state === "review" && rule.rule_note === "false-positive", `regle passee a review (${rule.rule_state}, ${rule.rule_note})`);
	const r3 = await sendIn(g, { followUpText: LEARNED_TEXT });
	assert((await run(r3)) === "no-reply-expected", "regle desactivee : plus de detection");

	console.log("# fil non archive, mail automatique, rejeu, panne de l'enregistrement");
	const k1 = await sendIn(f, { followUpText: NO_ASK, followUpForce: "on" });
	assert((await run(k1, false)) === "skipped", "on sans demande et fil non archive -> skipped");
	assert((await linesOf(k1.threadId)).length === 0, "aucune relance");
	assert((await casesOf(k1.ledgerId)).length === 1, "mais un cas missed");

	const k2 = await sendIn(f, { followUpText: NO_ASK, followUpForce: "on", autoMail: "unsubscribe" });
	assert((await run(k2)) === "skipped", "autoMail -> skipped");
	assert((await linesOf(k2.threadId)).length === 0 && (await casesOf(k2.ledgerId)).length === 0, "autoMail : ni relance ni cas");

	await run(a1);
	await run(b1);
	assert((await casesOf(a1.ledgerId)).length === 1 && (await casesOf(b1.ledgerId)).length === 1, "rejeu du meme envoi : toujours un seul cas");

	const boom = await sendIn(f, { followUpText: NO_ASK, followUpForce: "on" });
	const failing = async () => {
		throw new Error("panne d'enregistrement");
	};
	assert((await run(boom, true, { recordCase: failing as any })) === "armed", "recordFollowUpCase qui leve : la relance est armee quand meme");
	assert((await linesOf(boom.threadId)).length === 1 && (await casesOf(boom.ledgerId)).length === 0, "relance posee, cas non enregistre");

	console.log("# texte juge");
	const t1 = await sendIn(f, { followUpText: undefined, text: ASK });
	assert((await run(t1)) === "armed", "sans followUpText, rendered.text est juge");

	console.log("# fil deja en Archive (section 28)");
	const archive = (
		await db
			.insert(mailboxes)
			.values({
				ownerId: f.user.id,
				workspaceId: f.workspace.id,
				identityId: f.identity.id,
				kind: "archive",
				name: "Archive",
				slug: "archive",
				isDefault: true,
				metaData: { imap: { path: "Archive" } },
			})
			.returning()
	)[0];
	const archivedThread = async (inInbox: boolean) => {
		const threadId = (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning())[0].id;
		await msgIn(f, archive.id, { threadId, from: TIERS, messageId: `<force-tiers-a-${RUN}-${++seq}@x>`, date: new Date("2026-12-06T10:00:00Z"), upsert: true });
		if (inInbox) await msgIn(f, f.inbox.id, { threadId, from: TIERS, messageId: `<force-tiers-i-${RUN}-${++seq}@x>`, date: new Date("2026-12-06T11:00:00Z"), upsert: true });
		return threadId;
	};
	const w1 = await sendIn(f, { followUpText: ASK }, { threadId: await archivedThread(false) });
	assert((await run(w1, false)) === "armed", "fil en Archive sans ligne Inbox, archived false -> armed");
	assert((await linesOf(w1.threadId))[0]?.state === "pending", "relance pending");
	const w2 = await sendIn(f, { followUpText: ASK }, { threadId: await archivedThread(true) });
	assert((await run(w2, false)) === "skipped", "fil en Archive avec une ligne Inbox, archived false -> skipped");
	assert((await linesOf(w2.threadId)).length === 0, "aucune relance");
	const w3 = await sendIn(f, { followUpText: NO_ASK, followUpForce: "on" }, { threadId: await archivedThread(false) });
	assert((await run(w3, false)) === "armed", "force on dans un fil en Archive -> armed");

	console.log("# archivage apres envoi coupe pour l'identite (C1 defaut 1) : fil range a la main, aucune relance");
	{
		const h = await createUserFixture("fu-force-off");
		const hArchive = (
			await db
				.insert(mailboxes)
				.values({
					ownerId: h.user.id,
					workspaceId: h.workspace.id,
					identityId: h.identity.id,
					kind: "archive",
					name: "Archive",
					slug: "archive",
					isDefault: true,
					metaData: { imap: { path: "Archive" } },
				})
				.returning()
		)[0];
		const setMeta = (meta: Record<string, unknown>) => db.update(workspaces).set({ metaData: meta }).where(eq(workspaces.id, h.workspace.id));
		const inArchive = async () => {
			const threadId = (await db.insert(threads).values({ ownerId: h.user.id, workspaceId: h.workspace.id, lastMessageDate: SENT }).returning())[0].id;
			await msgIn(h, hArchive.id, { threadId, from: TIERS, messageId: `<force-tiers-o-${RUN}-${++seq}@x>`, date: new Date("2026-12-06T10:00:00Z"), upsert: true });
			return threadId;
		};
		// Sans `archiveEnabled` injecte : le reglage reel (workspaces.meta.ss2iArchiveOnSend) est lu.
		const real = (s: Sent) => followUpAfterSend({ row: s.row, messageRowId: s.messageRowId, archived: false }, { now: NOW });
		await setMeta({ ss2iArchiveOnSend: { [h.user.id]: { [h.identity.id]: false } } });
		const o1 = await sendIn(h, { followUpText: ASK }, { threadId: await inArchive() });
		assert((await real(o1)) === "skipped", "archivage coupe, fil deja en Archive, texte avec demande -> skipped");
		assert((await linesOf(o1.threadId)).length === 0, "aucune relance");
		const o2 = await sendIn(h, { followUpText: NO_ASK, followUpForce: "on" }, { threadId: await inArchive() });
		assert((await real(o2)) === "skipped" && (await linesOf(o2.threadId)).length === 0, "force on, archivage coupe -> skipped, aucune relance");
		assert((await casesOf(o2.ledgerId)).length === 1, "le cas missed s'enregistre avant le controle (comportement voulu)");
		await setMeta({ ss2iArchiveOnSend: { [h.user.id]: { [h.identity.id]: true } } });
		const o3 = await sendIn(h, { followUpText: ASK }, { threadId: await inArchive() });
		assert((await real(o3)) === "armed", "archivage actif pour l'identite -> armed");
	}

	if (process.exitCode) process.exit(process.exitCode);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((err) => {
	console.error(err);
	process.exit(1);
});
