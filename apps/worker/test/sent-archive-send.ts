// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT4) : archiveAfterSend (lib/sent-archive.ts),
// step « archive » de l'afterCommit de send-mail.ts. Un reply ou un forward accepte met en file
// l'archivage du placement Inbox du fil (job mail:move op archive marque sentArchive, jobId sans
// « : », attempts >= 3 car moveMail ne rejoue pas lui-meme une collision) ; le refresh-thread est celui du worker smtp.
// Rend queued / skipped / kept (garde A) / no-archive. File factice ; moveMail reel pour le rejeu.
// Base de test : voir mcp-test-env.ts, ou dans le service node de compose.tools.yml :
//   scripts/test.sh worker apps/worker/test/sent-archive-send.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, mailboxes, mailboxSync, mailboxThreads, messages, threads, workspaces } from "@db";
import { ARCHIVE_ON_SEND_META_KEY, sentArchiveJobId, upsertMailboxThreadItem } from "@common";
import { and, eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { moveMail } from "../lib/imap/imap-move";
import { archiveAfterSend, archiveOnSendEnabled } from "../lib/sent-archive";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const ACCEPTED = new Date(Date.now() - 60_000);
const BEFORE = new Date(ACCEPTED.getTime() - 3_600_000);
const CLIENT = "client@example.org";

const addr = (address: string) => ({ value: [{ address, name: "" }], html: "", text: "" });

// Un message dans `mailboxId` (nouveau fil, ou fil `thread`), expediteur, lu et date explicites ;
// ligne de fil du dossier recalculee.
async function msgIn(
	f: Fixture,
	mailboxId: string,
	o: { from: string; seen: boolean; date: Date; thread?: string },
): Promise<{ threadId: string; id: string }> {
	const threadId =
		o.thread ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: o.date }).returning())[0].id;
	const [m] = await db
		.insert(messages)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			mailboxId,
			threadId,
			messageId: `<sent-archive-send-${Math.random().toString(36).slice(2)}@x>`,
			subject: "fil",
			text: "corps",
			from: addr(o.from),
			to: addr(o.from === CLIENT ? f.email : CLIENT),
			date: o.date,
			createdAt: o.date,
			seen: o.seen,
			metaData: {},
		} as any)
		.returning();
	await upsertMailboxThreadItem(m.id);
	return { threadId, id: m.id };
}

const hasRow = async (threadId: string, mailboxId: string) =>
	Boolean((await db.select().from(mailboxThreads).where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxThreads.mailboxId, mailboxId))))[0]);

type Call = { name: string; data: any; opts: any };

// File factice : enregistre chaque add ; smtpQueue rend un job dont waitUntilFinished est un no-op.
function fakeQueues() {
	const smtp: Call[] = [];
	const search: Call[] = [];
	return {
		smtp,
		search,
		queues: {
			smtpQueue: {
				add: async (name: string, data: any, opts?: any) => {
					smtp.push({ name, data, opts });
					return { waitUntilFinished: async () => undefined };
				},
			},
			smtpEvents: {},
			searchIngestQueue: {
				add: async (name: string, data: any, opts?: any) => {
					search.push({ name, data, opts });
				},
			},
		},
	};
}

async function main() {
	const f = await createUserFixture("sent-archive-send");
	const [archive] = await db
		.insert(mailboxes)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			identityId: f.identity.id,
			kind: "archive",
			name: "Archive",
			slug: "archive",
			isDefault: true,
			metaData: {},
		})
		.returning();
	const own = async () => [f.email];
	const on = async () => true;

	// Fil de reponse : un message lu du client en Inbox, la reponse envoyee dans Envoyes (messageRowId).
	const reply = async (inboxMsg: { from: string; seen: boolean; date: Date }) => {
		const t = await msgIn(f, f.inbox.id, inboxMsg);
		const sent = await msgIn(f, f.sent.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		return { threadId: t.threadId, messageRowId: sent.id };
	};
	const row = (id: string, rendered: Record<string, any> | null) => ({ id, acceptedAt: ACCEPTED, rendered });
	const rendered = (threadId: string | null, extra: Record<string, any> = {}) => ({
		threadId,
		identityId: f.identity.id,
		ownerId: f.user.id,
		workspaceId: f.workspace.id,
		...extra,
	});

	console.log("# reply, Inbox aux seuls messages lus anterieurs : un job archive");
	{
		const t = await reply({ from: CLIENT, seen: true, date: BEFORE });
		const q = fakeQueues();
		const r = await archiveAfterSend(
			{ row: row("ledger-1", rendered(t.threadId)), messageRowId: t.messageRowId },
			{ queues: q.queues, ownAddresses: own, enabled: on },
		);
		assert(r === "queued", `queued (${r})`);
		assert(q.smtp.length === 1 && q.smtp[0].name === "mail:move", `un seul job mail:move (${q.smtp.map((c) => c.name)})`);
		const d = q.smtp[0].data;
		assert(d.op === "archive" && d.mailboxId === f.inbox.id && d.threadIds.length === 1 && d.threadIds[0] === t.threadId, "op archive, Inbox source, fil");
		assert(d.moveImap === false, "Inbox sans mailbox_sync : pas de MOVE IMAP");
		assert(d.sentArchive?.acceptedAt === ACCEPTED.toISOString(), `sentArchive.acceptedAt (${JSON.stringify(d.sentArchive)})`);
		const o = q.smtp[0].opts;
		assert(o.jobId === sentArchiveJobId({ cause: "send", ref: "ledger-1", mailboxId: f.inbox.id, threadId: t.threadId }), `jobId (${o.jobId})`);
		assert(!String(o.jobId).includes(":"), "jobId sans « : »");
		assert(o.attempts >= 3 && o.backoff?.type === "exponential" && o.removeOnComplete?.age === 86_400 && o.removeOnFail === false, `rejeu du job, termine garde 24 h pour la garde B (${JSON.stringify(o)})`);
		// F1, defaut 4 : pas de refresh-thread sur delai fixe ici ; l'index est rafraichi par le worker
		// smtp apres l'execution de chaque job mail:move (le fil a alors vraiment change de dossier).
		assert(q.search.length === 0, `aucun refresh-thread a la mise en file (${q.search.length})`);
		const worker = readFileSync(new URL("../server/plugins/smtp-worker.ts", import.meta.url), "utf8");
		const run = worker.indexOf("await moveMail(job.data, imapInstances)");
		assert(run > 0 && /finally \{[\s\S]*?"refresh-thread"/.test(worker.slice(run, run + 400)), "smtp-worker : refresh-thread dans le finally du job mail:move");

		// Le worker execute le job : le fil part, un second appel identique ne trouve plus de ligne Inbox.
		await moveMail(d, new Map());
		assert(!(await hasRow(t.threadId, f.inbox.id)) && (await hasRow(t.threadId, archive.id)), "fil en Archive apres moveMail");
		const q2 = fakeQueues();
		const r2 = await archiveAfterSend(
			{ row: row("ledger-1", rendered(t.threadId)), messageRowId: t.messageRowId },
			{ queues: q2.queues, ownAddresses: own, enabled: on },
		);
		assert(r2 === "skipped" && q2.smtp.length === 0 && q2.search.length === 0, `second appel : skipped, aucun job (${r2})`);
	}

	// F1, defaut 5 : l'etape d'envoi n'attend jamais la creation du dossier Archive (file d'envoi bloquee
	// jusqu'a 15 s) : mailbox:add-new est poste, mail:move est retarde, le fil reste en Inbox jusque-la.
	console.log("# dossier Archive absent, Inbox synchronisee : creation postee sans attente, job retarde, rien d'attendu");
	{
		const g = await createUserFixture("sent-archive-send-nowait");
		await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: g.inbox.id, uidValidity: 1n });
		const c = await msgIn(g, g.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		const s = await msgIn(g, g.sent.id, { from: g.email, seen: true, date: ACCEPTED, thread: c.threadId });
		const q = fakeQueues();
		let waited = 0;
		const smtpQueue = {
			add: async (name: string, data: any, opts?: any) => {
				q.smtp.push({ name, data, opts });
				return { waitUntilFinished: async () => void waited++ };
			},
		};
		const r = await archiveAfterSend(
			{
				row: row("ledger-nowait", { threadId: c.threadId, identityId: g.identity.id, ownerId: g.user.id, workspaceId: g.workspace.id }),
				messageRowId: s.id,
			},
			{ queues: { ...q.queues, smtpQueue }, ownAddresses: async () => [g.email], enabled: on },
		);
		assert(r === "queued" && waited === 0, `queued sans attente (${r}, ${waited} attente)`);
		assert(q.smtp.map((x) => x.name).join() === "mailbox:add-new,mail:move", `creation puis move (${q.smtp.map((x) => x.name)})`);
		const o = q.smtp[1].opts;
		assert(o.delay >= 3000 && o.attempts >= 5 && !String(o.jobId).includes(":"), `mail:move retarde, rejoue, jobId sans « : » (${JSON.stringify(o)})`);
	}

	console.log("# fil reel = celui du message envoye (fil fusionne), pas rendered.threadId");
	{
		const t = await reply({ from: CLIENT, seen: true, date: BEFORE });
		const q = fakeQueues();
		const r = await archiveAfterSend(
			{ row: row("ledger-merge", rendered("00000000-0000-0000-0000-000000000000")), messageRowId: t.messageRowId },
			{ queues: q.queues, ownAddresses: own, enabled: on },
		);
		assert(r === "queued" && q.smtp[0].data.threadIds[0] === t.threadId, `fil du message envoye (${r})`);
	}

	console.log("# rien a faire : sans threadId, autoMail, sans identite, reglage inactif, sans Inbox -> skipped, aucun job");
	{
		const t = await reply({ from: CLIENT, seen: true, date: BEFORE });
		const cases: [string, Record<string, any> | null, typeof on][] = [
			["sans threadId", rendered(null), on],
			["rendered nul", null, on],
			["autoMail", rendered(t.threadId, { autoMail: true }), on],
			["sans identityId", rendered(t.threadId, { identityId: undefined }), on],
			["reglage inactif", rendered(t.threadId), async () => false],
		];
		for (const [label, rd, enabled] of cases) {
			const q = fakeQueues();
			const r = await archiveAfterSend({ row: row(`ledger-${label}`, rd), messageRowId: t.messageRowId }, { queues: q.queues, ownAddresses: own, enabled });
			assert(r === "skipped" && q.smtp.length === 0 && q.search.length === 0, `${label} : skipped, aucun job (${r})`);
		}
		const lone = await createUserFixture("sent-archive-send-noinbox");
		await db.delete(mailboxes).where(and(eq(mailboxes.identityId, lone.identity.id), eq(mailboxes.kind, "inbox")));
		const q = fakeQueues();
		const r = await archiveAfterSend(
			{ row: row("ledger-noinbox", { ...rendered(t.threadId), identityId: lone.identity.id }), messageRowId: t.messageRowId },
			{ queues: q.queues, ownAddresses: own, enabled: on },
		);
		assert(r === "skipped" && q.smtp.length === 0, `sans dossier Inbox : skipped (${r})`);
	}

	console.log("# garde A : message tiers non lu en Inbox -> kept, aucun job");
	{
		const t = await reply({ from: CLIENT, seen: false, date: BEFORE });
		const q = fakeQueues();
		const r = await archiveAfterSend(
			{ row: row("ledger-kept", rendered(t.threadId)), messageRowId: t.messageRowId },
			{ queues: q.queues, ownAddresses: own, enabled: on },
		);
		assert(r === "kept" && q.smtp.length === 0 && q.search.length === 0, `kept, aucun job (${r})`);
		assert(await hasRow(t.threadId, f.inbox.id), "ligne Inbox intacte");
	}

	console.log("# reglage lu pour senderUserId (identite partagee), dans le workspace et pour l'identite d'envoi");
	{
		const t = await reply({ from: CLIENT, seen: true, date: BEFORE });
		const seen: any[][] = [];
		const q = fakeQueues();
		await archiveAfterSend(
			{ row: row("ledger-shared", rendered(t.threadId, { senderUserId: "user-colleague" })), messageRowId: t.messageRowId },
			{ queues: q.queues, ownAddresses: own, enabled: async (...a) => (seen.push(a), true) },
		);
		assert(
			seen.length === 1 && seen[0][0] === f.workspace.id && seen[0][1] === "user-colleague" && seen[0][2] === f.identity.id,
			`enabled(workspaceId, senderUserId, identityId) (${JSON.stringify(seen)})`,
		);
		const seen2: any[][] = [];
		await archiveAfterSend(
			{ row: row("ledger-owner", rendered(t.threadId)), messageRowId: t.messageRowId },
			{ queues: fakeQueues().queues, ownAddresses: own, enabled: async (...a) => (seen2.push(a), true) },
		);
		assert(seen2[0][1] === f.user.id, `sans senderUserId : le proprietaire (${seen2[0]?.[1]})`);
	}

	console.log("# reglage reel par defaut : valeur posee pour l'utilisateur et l'identite, honoree");
	{
		const t = await reply({ from: CLIENT, seen: true, date: BEFORE });
		const setting = (v: boolean) =>
			db.update(workspaces).set({ metaData: { [ARCHIVE_ON_SEND_META_KEY]: { [f.user.id]: { [f.identity.id]: v } } } }).where(eq(workspaces.id, f.workspace.id));
		assert((await archiveOnSendEnabled(f.workspace.id, f.user.id, f.identity.id)) === true, "identite non Gmail sans valeur : actif (Samuel 01/12)");
		const off = fakeQueues();
		await setting(false);
		assert((await archiveAfterSend({ row: row("ledger-set-off", rendered(t.threadId)), messageRowId: t.messageRowId }, { queues: off.queues, ownAddresses: own })) === "skipped", "reglage faux : skipped");
		const onQ = fakeQueues();
		await setting(true);
		assert((await archiveAfterSend({ row: row("ledger-set-on", rendered(t.threadId)), messageRowId: t.messageRowId }, { queues: onQ.queues, ownAddresses: own })) === "queued", "reglage vrai : queued");
	}

	console.log("# send-mail.ts : step archive apres le bloc if (inserted), avant le nettoyage du brouillon");
	{
		const src = readFileSync(new URL("../server/plugins/send-mail.ts", import.meta.url), "utf8");
		const step = src.indexOf('step("archive"');
		const recipients = src.indexOf('step("recipient stats"');
		const draft = src.indexOf("const draftMessageId = row.payload?.draftMessageId");
		assert(step > recipients && recipients > 0 && draft > step, `ordre des steps (archive ${step}, recipient stats ${recipients}, draft ${draft})`);
		assert(src.includes("archiveAfterSend({ row, messageRowId }"), "appel archiveAfterSend avec row et messageRowId");
		// hors de if (inserted) : l'accolade fermante du bloc precede le step.
		assert(/\}\s*\n\s*\/\/[^\n]*\n(\s*\/\/[^\n]*\n)*\s*await step\("archive"/.test(src) || /\}\s*\n\s*await step\("archive"/.test(src), "step archive hors du bloc if (inserted)");
	}
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());
