// Relance sans reponse (docs/plans/archive-apres-envoi.md, MT19) : le tick mail:followup-tick
// (lib/mail-follow-up.ts) clot les relances caduques (reponse d'un tiers, nouvel envoi de moi, ligne
// Inbox, fil sorti de l'Archive) et poste un job mail:move `followUp: true` par dossier Archive qui a
// des fils dus, avec un jobId stable dans l'heure. Il n'ecrit jamais `fired` : c'est le move qui le fait.
// Base de test : voir mcp-test-env.ts pour le lancement.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, identities, mailboxes, mailboxSync, messages, threads } from "@db";
import { expiryBucket, followUpMoveJobId, upsertMailboxThreadItem } from "@common";
import { sql } from "drizzle-orm";
import { armFollowUp } from "../lib/follow-up";
import { dueFollowUps, runFollowUpTick } from "../lib/mail-follow-up";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));
const addr = (a: string) => ({ value: [{ address: a, name: "" }], html: "", text: "" });

async function folderOf(f: Fixture, kind: "archive" | "custom", name: string, identityId = f.identity.id) {
	const [row] = await db
		.insert(mailboxes)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			identityId,
			kind,
			name,
			slug: kind === "custom" ? name.toLowerCase() : kind,
			isDefault: false,
			metaData: { imap: { path: name } },
		})
		.returning();
	return row;
}

// Un message de plus dans le fil `existing` (ou dans un fil neuf) du dossier `mailboxId`.
async function msgIn(f: Fixture, mailboxId: string, o: { threadId?: string; from: string; messageId?: string; date: Date }): Promise<{ threadId: string; messageId: string }> {
	const threadId =
		o.threadId ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: o.date }).returning())[0].id;
	const messageId = o.messageId ?? `<fut-${Math.random().toString(36).slice(2)}@x>`;
	const [m] = await db
		.insert(messages)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			mailboxId,
			threadId,
			messageId,
			subject: "fil",
			text: "corps",
			from: addr(o.from) as any,
			date: o.date,
			seen: true,
			metaData: {},
		} as any)
		.returning();
	await upsertMailboxThreadItem(m.id);
	return { threadId, messageId };
}

const NOW = new Date("2026-12-10T08:00:00Z");
const SENT = new Date("2026-12-04T10:00:00Z");
const PAST = new Date("2026-12-09T06:00:00Z");
const FUTURE = new Date("2026-12-20T06:00:00Z");
const TIERS = "tiers@client.invalid";

// Un fil range dans l'Archive de la fixture (mon envoi dedans) et sa relance pending.
async function armed(f: Fixture, archiveId: string, dueAt: Date, identityId = f.identity.id) {
	const sent = await msgIn(f, archiveId, { from: f.email, date: SENT });
	const id = await armFollowUp(db, {
		ownerId: f.user.id,
		identityId,
		threadId: sent.threadId,
		sentMessageId: sent.messageId,
		sentAt: SENT,
		dueAt,
		dueSource: "default",
		reason: "reponse attendue",
	});
	assert(!!id, "relance posee");
	return { ...sent, id: id! };
}

const stateOf = async (id: string) => rows(await db.execute(sql`select state, closed_reason from thread_followups where id = ${id}`))[0];

type Call = { name: string; data: any; opts: any };

async function tick(now: Date) {
	const calls: Call[] = [];
	const res = await runFollowUpTick({ now, enqueue: async (name, data, opts) => void calls.push({ name, data, opts }) });
	return { calls, res };
}

async function main() {
	const f = await createUserFixture("fu-tick");
	const archive = await folderOf(f, "archive", "Archive");
	const custom = await folderOf(f, "custom", "Projets");
	const mine = (calls: Call[]) => calls.filter((c) => [archive.id, custom.id, f.inbox.id].includes(c.data?.mailboxId));

	const due = await armed(f, archive.id, PAST);
	const notDue = await armed(f, archive.id, FUTURE);

	const replied = await armed(f, archive.id, PAST);
	await msgIn(f, archive.id, { threadId: replied.threadId, from: TIERS, date: new Date("2026-12-05T09:00:00Z") });
	const repliedNotDue = await armed(f, archive.id, FUTURE);
	await msgIn(f, archive.id, { threadId: repliedNotDue.threadId, from: TIERS, date: new Date("2026-12-05T09:00:00Z") });
	const resent = await armed(f, archive.id, FUTURE);
	await msgIn(f, archive.id, { threadId: resent.threadId, from: f.email, date: new Date("2026-12-05T09:00:00Z") });
	// Ma copie au meme message_id dans un autre dossier (Envoyes, resync) : rien ne change.
	const copy = await armed(f, archive.id, FUTURE);
	await msgIn(f, f.sent.id, { threadId: copy.threadId, from: f.email, messageId: copy.messageId, date: new Date("2026-12-06T09:00:00Z") });
	// Un message d'un tiers date AVANT l'envoi : rien ne change.
	const before = await armed(f, archive.id, FUTURE);
	await msgIn(f, archive.id, { threadId: before.threadId, from: TIERS, date: new Date("2026-12-01T09:00:00Z") });

	const inInbox = await armed(f, archive.id, PAST);
	await msgIn(f, f.inbox.id, { threadId: inInbox.threadId, from: f.email, messageId: "<autre-dossier@x>", date: SENT });
	const left = await armed(f, custom.id, PAST);

	const { calls, res } = await tick(NOW);
	const jobs = mine(calls);
	assert(jobs.length === 1, `un seul job pour l'Archive de la fixture (${jobs.length})`);
	const [job] = jobs;
	assert(
		job.name === "mail:move" && job.data.op === "move" && job.data.followUp === true && job.data.mailboxId === archive.id && job.data.toMailboxId === f.inbox.id,
		`job mail:move, op move, followUp, Archive -> Inbox (${JSON.stringify(job.data)})`,
	);
	assert(JSON.stringify(job.data.threadIds) === JSON.stringify([due.threadId]) && job.data.threadId === due.threadId, "seul le fil du part (non du, repondu, ligne Inbox, hors Archive : non)");
	assert(job.data.moveImap === false, "Archive sans mailbox_sync : moveImap false");
	assert(job.opts.jobId === followUpMoveJobId({ mailboxId: archive.id, bucket: expiryBucket(NOW) }), `jobId follow-up-<dossier>-<heure UTC> (${job.opts.jobId})`);
	assert(job.opts.attempts === 8 && job.opts.backoff?.type === "exponential" && job.opts.removeOnComplete === true, "job rejoue en cas d'echec (8 essais, backoff exponentiel)");
	assert(res.jobs >= 1 && res.closed >= 5, `retour du tick (${JSON.stringify(res)})`);

	assert((await stateOf(due.id)).state === "pending", "relance du : toujours pending (le move la passe fired)");
	assert((await stateOf(notDue.id)).state === "pending", "non due : pending, aucun job");
	let s = await stateOf(replied.id);
	assert(s.state === "cancelled" && s.closed_reason === "replied", "reponse d'un tiers apres l'envoi, due : replied");
	s = await stateOf(repliedNotDue.id);
	assert(s.state === "cancelled" && s.closed_reason === "replied", "reponse d'un tiers apres l'envoi, non due : replied");
	s = await stateOf(resent.id);
	assert(s.state === "cancelled" && s.closed_reason === "resent", "message de moi d'un autre message_id apres l'envoi : resent");
	assert((await stateOf(copy.id)).state === "pending", "ma copie au meme message_id dans un autre dossier : rien ne change");
	assert((await stateOf(before.id)).state === "pending", "message d'un tiers date avant l'envoi : rien ne change");
	s = await stateOf(inInbox.id);
	assert(s.state === "cancelled" && s.closed_reason === "inbox", "due avec ligne Inbox : inbox");
	s = await stateOf(left.id);
	assert(s.state === "cancelled" && s.closed_reason === "left-archive", "due sans ligne Archive : left-archive");

	const again = mine((await tick(NOW)).calls);
	assert(again.length === 1 && again[0].opts.jobId === job.opts.jobId, "deux ticks dans la meme heure : meme jobId");

	// dueFollowUps : filtres et verrou.
	const listed = await dueFollowUps(db, { now: NOW, mailboxId: archive.id });
	assert(listed.length === 1 && listed[0].id === due.id && listed[0].threadId === due.threadId && listed[0].mailboxId === archive.id, "dueFollowUps : la relance due du dossier");
	assert(listed[0].identityId === f.identity.id && listed[0].ownerId === f.user.id && listed[0].sentMessageId === due.messageId && listed[0].sentAt.getTime() === SENT.getTime(), "dueFollowUps : champs rendus");
	assert((await dueFollowUps(db, { now: NOW, mailboxId: archive.id, threadIds: [] })).length === 0, "dueFollowUps : threadIds vide -> rien");
	assert((await dueFollowUps(db, { now: NOW, mailboxId: archive.id, threadIds: [notDue.threadId] })).length === 0, "dueFollowUps : filtre sur threadIds");
	assert((await dueFollowUps(db, { now: new Date("2026-12-01T00:00:00Z"), mailboxId: archive.id })).length === 0, "dueFollowUps : rien avant l'echeance");
	await db.transaction(async (tx) => {
		const locked = await dueFollowUps(tx, { now: NOW, mailboxId: archive.id, forUpdate: true });
		assert(locked.length === 1, "dueFollowUps forUpdate : meme resultat");
	});

	// Deux fils dus dans le meme dossier : un seul job, deux threadIds (dans l'ordre d'echeance).
	const g = await createUserFixture("fu-tick-two");
	const archiveG = await folderOf(g, "archive", "Archive");
	await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: archiveG.id, uidValidity: BigInt(1), lastSeenUid: 1 });
	const t1 = await armed(g, archiveG.id, new Date("2026-12-08T06:00:00Z"));
	const t2 = await armed(g, archiveG.id, new Date("2026-12-09T06:00:00Z"));
	const two = (await tick(NOW)).calls.filter((c) => c.data?.mailboxId === archiveG.id);
	assert(two.length === 1 && JSON.stringify(two[0].data.threadIds) === JSON.stringify([t1.threadId, t2.threadId]), "deux fils dus : un job, deux threadIds");
	assert(two[0].data.moveImap === true, "Archive synchronisee : moveImap true");

	// 60 fils dus : 50 dans le job.
	const h = await createUserFixture("fu-tick-many");
	const archiveH = await folderOf(h, "archive", "Archive");
	for (let i = 0; i < 60; i++) await armed(h, archiveH.id, new Date(PAST.getTime() + i * 1000));
	const many = (await tick(NOW)).calls.filter((c) => c.data?.mailboxId === archiveH.id);
	assert(many.length === 1 && many[0].data.threadIds.length === 50, `60 fils dus : 50 dans le job (${many[0]?.data.threadIds.length})`);

	// Autre identite du meme proprietaire : sa ligne Inbox ne bloque pas la relance de la premiere, et sa
	// propre relance n'est pas touchee.
	const [id2] = await db
		.insert(identities)
		.values({ ownerId: g.user.id, workspaceId: g.workspace.id, kind: "email", value: `autre-${Date.now()}@test.invalid`, status: "verified" })
		.returning();
	const inbox2 = await folderOf(g, "custom", "Boite2", id2.id);
	await db.update(mailboxes).set({ kind: "inbox", slug: "inbox" }).where(sql`id = ${inbox2.id}`);
	const archive2 = await folderOf(g, "archive", "Archive2", id2.id);
	const x = await armed(g, archiveG.id, PAST);
	await msgIn(g, inbox2.id, { threadId: x.threadId, from: TIERS, date: new Date("2026-12-02T09:00:00Z") });
	const y = await armed(g, archive2.id, FUTURE, id2.id);
	const other = (await tick(NOW)).calls.filter((c) => c.data?.mailboxId === archiveG.id);
	assert(other.length === 1 && other[0].data.threadIds.includes(x.threadId), "une ligne Inbox d'une autre identite ne bloque pas la relance");
	assert((await stateOf(x.id)).state === "pending", "relance de la premiere identite : pending");
	assert((await stateOf(y.id)).state === "pending", "relance de l'autre identite non due : intacte");
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());
