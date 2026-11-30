// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT5) : garde B, rearchiveOwnCopy
// (lib/sent-archive.ts, appelee par parseAndStoreEmail). La copie d'un envoi courrier qui revient en
// Inbox par une liste ou un alias est rangee par un job mail:move op archive marque sentArchive
// (delay 3000, jobId de cause « copy »), puis refresh-thread. File factice ; lignes du ledger
// draft_messages inserees par le test.
// Base de test : voir mcp-test-env.ts, ou dans le service node de compose.tools.yml :
//   scripts/test.sh worker apps/worker/test/sent-archive-copy.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, draftMessages, mailboxes, messages, threads } from "@db";
import { sentArchiveJobId, SENT_ARCHIVE_COPY_MAX_AGE_MS, upsertMailboxThreadItem } from "@common";
import { and, eq } from "drizzle-orm";
import { rearchiveOwnCopy } from "../lib/sent-archive";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const NOW = new Date();
const ACCEPTED = new Date(NOW.getTime() - 60_000);
const BEFORE = new Date(ACCEPTED.getTime() - 3_600_000);
const CLIENT = "client@example.org";

const addr = (address: string) => ({ value: [{ address, name: "" }], html: "", text: "" });
const none = { value: [], html: "", text: "" };

// Un message dans `mailboxId` (nouveau fil, ou fil `thread`) ; ligne de fil du dossier recalculee.
async function msgIn(
	f: Fixture,
	mailboxId: string,
	o: { from: string; to?: string; cc?: string; seen: boolean; date: Date; thread?: string; messageId?: string },
) {
	const threadId =
		o.thread ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: o.date }).returning())[0].id;
	const messageId = o.messageId ?? `<sent-archive-copy-${Math.random().toString(36).slice(2)}@x>`;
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
			from: addr(o.from),
			to: addr(o.to ?? CLIENT),
			cc: o.cc ? addr(o.cc) : none,
			date: o.date,
			createdAt: o.date,
			seen: o.seen,
			metaData: {},
		} as any)
		.returning();
	await upsertMailboxThreadItem(m.id);
	return { threadId, id: m.id, messageId };
}

// Ligne du ledger d'un envoi accepte de l'identite donnee.
async function ledger(f: Fixture, identityId: string, messageId: string, o: { acceptedAt?: Date | null; rendered?: Record<string, any> } = {}) {
	await db.insert(draftMessages).values({
		ownerId: f.user.id,
		workspaceId: f.workspace.id,
		mailboxId: f.sent.id,
		identityId,
		status: "sent",
		origin: "direct",
		messageId,
		acceptedAt: o.acceptedAt === undefined ? ACCEPTED : o.acceptedAt,
		payload: {},
		rendered: o.rendered ?? {},
	} as any);
}

type Call = { name: string; data: any; opts: any };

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
	const f = await createUserFixture("sent-archive-copy");
	await db.insert(mailboxes).values({
		ownerId: f.user.id,
		workspaceId: f.workspace.id,
		identityId: f.identity.id,
		kind: "archive",
		name: "Archive",
		slug: "archive",
		isDefault: true,
		metaData: {},
	});
	const own = [f.email];
	const on = async () => true;

	// Fil du client (lu, anterieur) puis sa propre copie revenue en Inbox ; la ligne du ledger est posee
	// sauf `ledgered: false`.
	const copy = async (o: { to?: string; cc?: string; seen?: boolean; ledgered?: boolean; acceptedAt?: Date | null; rendered?: Record<string, any>; mailboxId?: string } = {}) => {
		const client = await msgIn(f, f.inbox.id, { from: CLIENT, to: f.email, seen: o.seen ?? true, date: BEFORE });
		const mine = await msgIn(f, o.mailboxId ?? f.inbox.id, { from: f.email, to: o.to, cc: o.cc, seen: true, date: ACCEPTED, thread: client.threadId });
		if (o.ledgered !== false) await ledger(f, f.identity.id, mine.messageId, { acceptedAt: o.acceptedAt, rendered: o.rendered });
		return {
			threadId: client.threadId,
			m: {
				id: mine.id,
				threadId: client.threadId,
				mailboxId: o.mailboxId ?? f.inbox.id,
				messageId: mine.messageId as string | null,
				to: addr(o.to ?? CLIENT),
				cc: o.cc ? addr(o.cc) : none,
			},
		};
	};
	const run = (m: any, q: ReturnType<typeof fakeQueues>, extra: { enabled?: any; ownAddresses?: string[] } = {}) =>
		rearchiveOwnCopy(m, { queues: q.queues, ownAddresses: extra.ownAddresses ?? own, now: NOW, enabled: extra.enabled ?? on });

	console.log("# copie d'un envoi accepte il y a une minute, hors To et Cc : un job archive retarde, puis refresh-thread");
	{
		const c = await copy();
		const q = fakeQueues();
		const r = await run(c.m, q);
		assert(r === "queued", `queued (${r})`);
		assert(q.smtp.length === 1 && q.smtp[0].name === "mail:move", `un seul job mail:move (${q.smtp.map((x) => x.name)})`);
		const d = q.smtp[0].data;
		assert(d.op === "archive" && d.mailboxId === f.inbox.id && d.threadIds.length === 1 && d.threadIds[0] === c.threadId, "op archive, Inbox source, fil");
		assert(d.sentArchive?.acceptedAt === ACCEPTED.toISOString(), `sentArchive.acceptedAt du ledger (${JSON.stringify(d.sentArchive)})`);
		const o = q.smtp[0].opts;
		assert(o.delay === 3000, `delay 3000 (${o.delay})`);
		assert(o.jobId === sentArchiveJobId({ cause: "copy", ref: c.m.id, mailboxId: f.inbox.id, threadId: c.threadId }), `jobId de cause copy (${o.jobId})`);
		assert(String(o.jobId).startsWith("sent-archive-copy-") && !String(o.jobId).includes(":"), "jobId copy sans « : »");
		assert(o.attempts >= 3 && o.backoff?.type === "exponential" && o.removeOnComplete === true && o.removeOnFail === false, `rejeu du job (${JSON.stringify(o)})`);
		assert(q.search.length === 1 && q.search[0].name === "refresh-thread" && q.search[0].data.threadId === c.threadId, "refresh-thread du fil");
		assert(q.search[0].opts.jobId === `ss2i-refresh-thread-${c.threadId}` && q.search[0].opts.delay === 5_000, `options de refresh-thread (${JSON.stringify(q.search[0].opts)})`);
	}

	console.log("# adresse de l'identite en To ou en Cc : un envoi a soi-meme reste en Inbox");
	{
		for (const [label, o] of [["Cc", { cc: f.email.toUpperCase() }], ["To", { to: f.email }]] as const) {
			const c = await copy(o);
			const q = fakeQueues();
			const r = await run(c.m, q);
			assert(r === "skipped" && q.smtp.length === 0 && q.search.length === 0, `${label} : skipped, aucun job (${r})`);
		}
	}

	console.log("# Message-ID absent du ledger, vide, ou ledger d'une identite d'un autre proprietaire : aucun job");
	{
		const c = await copy({ ledgered: false });
		const q = fakeQueues();
		assert((await run(c.m, q)) === "skipped" && q.smtp.length === 0, "Message-ID absent du ledger : skipped");
		const empty = fakeQueues();
		const c2 = await copy();
		assert((await run({ ...c2.m, messageId: null }, empty)) === "skipped" && empty.smtp.length === 0, "Message-ID nul : skipped");
		assert((await run({ ...c2.m, messageId: "" }, empty)) === "skipped" && empty.smtp.length === 0, "Message-ID vide : skipped");

		const other = await createUserFixture("sent-archive-copy-other");
		const c3 = await copy({ ledgered: false });
		await ledger(other, other.identity.id, c3.m.messageId!);
		const q3 = fakeQueues();
		assert((await run(c3.m, q3)) === "skipped" && q3.smtp.length === 0, "ledger d'un autre proprietaire : skipped");
	}

	console.log("# envoi accepte il y a 25 h, ou jamais accepte : aucun job");
	{
		for (const [label, acceptedAt] of [["25 h", new Date(NOW.getTime() - SENT_ARCHIVE_COPY_MAX_AGE_MS - 3_600_000)], ["acceptedAt nul", null]] as const) {
			const c = await copy({ acceptedAt });
			const q = fakeQueues();
			const r = await run(c.m, q);
			assert(r === "skipped" && q.smtp.length === 0, `${label} : skipped (${r})`);
		}
	}

	console.log("# copie arrivee hors Inbox, mail automatique, reglage inactif : aucun job");
	{
		const c = await copy({ mailboxId: f.sent.id });
		const q = fakeQueues();
		assert((await run(c.m, q)) === "skipped" && q.smtp.length === 0, "dossier d'arrivee non Inbox : skipped");

		const auto = await copy({ rendered: { autoMail: true } });
		const qa = fakeQueues();
		assert((await run(auto.m, qa)) === "skipped" && qa.smtp.length === 0, "autoMail : skipped");

		const off = await copy();
		const qo = fakeQueues();
		assert((await run(off.m, qo, { enabled: async () => false })) === "skipped" && qo.smtp.length === 0, "reglage faux : skipped");
	}

	console.log("# reglage lu pour rendered.senderUserId ?? proprietaire du dossier, dans son workspace, pour son identite");
	{
		const shared = await copy({ rendered: { senderUserId: "user-colleague" } });
		const seen: any[][] = [];
		await run(shared.m, fakeQueues(), { enabled: async (...a: any[]) => (seen.push(a), true) });
		assert(
			seen.length === 1 && seen[0][0] === f.workspace.id && seen[0][1] === "user-colleague" && seen[0][2] === f.identity.id,
			`enabled(workspaceId, senderUserId, identityId) (${JSON.stringify(seen)})`,
		);
		const plain = await copy();
		const seen2: any[][] = [];
		await run(plain.m, fakeQueues(), { enabled: async (...a: any[]) => (seen2.push(a), true) });
		assert(seen2[0]?.[1] === f.user.id, `sans senderUserId : le proprietaire (${seen2[0]?.[1]})`);
	}

	console.log("# garde A : message tiers non lu dans le fil en Inbox -> kept, aucun job");
	{
		const c = await copy({ seen: false });
		const q = fakeQueues();
		const r = await run(c.m, q);
		assert(r === "kept" && q.smtp.length === 0 && q.search.length === 0, `kept, aucun job (${r})`);
	}

	console.log("# dossier Archive absent : no-archive, aucun dossier cree, aucun job");
	{
		const g = await createUserFixture("sent-archive-copy-noarchive");
		const client = await msgIn(g, g.inbox.id, { from: CLIENT, to: g.email, seen: true, date: BEFORE });
		const mine = await msgIn(g, g.inbox.id, { from: g.email, seen: true, date: ACCEPTED, thread: client.threadId });
		await ledger(g, g.identity.id, mine.messageId);
		const q = fakeQueues();
		const r = await rearchiveOwnCopy(
			{ id: mine.id, threadId: client.threadId, mailboxId: g.inbox.id, messageId: mine.messageId, to: addr(CLIENT), cc: none },
			{ queues: q.queues, ownAddresses: [g.email], now: NOW, enabled: on },
		);
		assert(r === "no-archive" && q.smtp.length === 0 && q.search.length === 0, `no-archive, aucun job (${r})`);
		const boxes = await db.select().from(mailboxes).where(and(eq(mailboxes.identityId, g.identity.id), eq(mailboxes.kind, "archive")));
		assert(boxes.length === 0, "aucun dossier Archive cree");
	}
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());
