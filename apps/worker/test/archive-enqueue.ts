// ss2i : archivage apres envoi, helper d'archivage partage (cf. docs/plans/archive-apres-envoi.md, MT1).
// Le bloc « dossier Archive s'il manque, puis job mail:move op archive » sort de moveThreads (MCP) :
// ensureArchiveMailbox et enqueueArchiveMove, testes avec une file factice (aucun Redis).
// Lancement : voir mcp-test-env.ts.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, mailboxSync, mailboxes } from "@db";
import { and, eq } from "drizzle-orm";
import { enqueueArchiveMove, ensureArchiveMailbox, inboxImapSynced } from "../lib/archive-enqueue";

type Added = { name: string; data: any; opts: any };

// File factice : enregistre les jobs ; onWait simule le worker qui cree le dossier pendant l'attente.
function fakeQueues(onWait?: () => Promise<void>) {
	const added: Added[] = [];
	const waits: Array<{ events: unknown; ms: unknown }> = [];
	const smtpEvents = { fake: "events" };
	const smtpQueue = {
		async add(name: string, data: any, opts: any) {
			added.push({ name, data, opts });
			return {
				async waitUntilFinished(events: unknown, ms?: number) {
					waits.push({ events, ms });
					await onWait?.();
				},
			};
		},
	};
	return { queues: { smtpQueue, smtpEvents } as any, added, waits, smtpEvents };
}

const archiveRows = (identityId: string) =>
	db.select().from(mailboxes).where(and(eq(mailboxes.identityId, identityId), eq(mailboxes.kind, "archive")));

async function main() {
	// 1. Archive presente : un seul job mail:move aux donnees attendues, rien d'autre.
	{
		const f = await createUserFixture("enq-present");
		await db.insert(mailboxes).values({
			ownerId: f.user.id, workspaceId: f.workspace.id, identityId: f.identity.id,
			kind: "archive", name: "Archive", slug: "archive", isDefault: false, metaData: {},
		});
		const q = fakeQueues();
		const out = await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id, "t2"], imapSynced: true, queues: q.queues, create: true,
			expiresAt: "2027-01-01T00:00:00.000Z", sentArchive: { acceptedAt: "2026-11-30T08:00:00.000Z" },
			jobOpts: { jobId: "j1", attempts: 3 },
		});
		assert(out === "queued", "archive presente : rend queued");
		assert(q.added.length === 1 && q.added[0].name === "mail:move", "archive presente : un seul job mail:move");
		assert(q.waits.length === 0, "archive presente : aucune attente");
		const d = q.added[0].data;
		assert(
			d.threadId === f.thread.id && d.threadIds.length === 2 && d.mailboxId === f.inbox.id && d.op === "archive" &&
				d.moveImap === true && d.expiresAt === "2027-01-01T00:00:00.000Z" &&
				d.sentArchive?.acceptedAt === "2026-11-30T08:00:00.000Z",
			"archive presente : donnees du job",
		);
		assert(q.added[0].opts.jobId === "j1" && q.added[0].opts.attempts === 3, "archive presente : options du job transmises");
	}

	// 2. Sans expiresAt ni sentArchive : champs absents (comme le MCP aujourd'hui).
	{
		const f = await createUserFixture("enq-bare");
		await db.insert(mailboxes).values({
			ownerId: f.user.id, workspaceId: f.workspace.id, identityId: f.identity.id,
			kind: "archive", name: "Archive", slug: "archive", isDefault: false, metaData: {},
		});
		const q = fakeQueues();
		await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id], imapSynced: false, queues: q.queues, create: true, jobOpts: {},
		});
		const d = q.added[0].data;
		assert(!("expiresAt" in d) && !("sentArchive" in d) && d.moveImap === false, "sans option : ni expiresAt ni sentArchive");
	}

	// 3. Archive absente, non synchronise, create : dossier insere puis job.
	{
		const f = await createUserFixture("enq-insert");
		const q = fakeQueues();
		const out = await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id], imapSynced: false, queues: q.queues, create: true, jobOpts: {},
		});
		const rows = await archiveRows(f.identity.id);
		assert(out === "queued" && rows.length === 1, "absente, non synchronise, create : dossier insere");
		assert(
			rows[0].ownerId === f.user.id && rows[0].workspaceId === f.workspace.id && rows[0].name === "Archive" &&
				rows[0].slug === "archive" && rows[0].parentId === null && rows[0].isDefault === false,
			"absente, non synchronise : dossier identique a l'actuel",
		);
		assert(q.added.length === 1 && q.added[0].name === "mail:move" && q.waits.length === 0, "absente, non synchronise : seul mail:move est poste");
	}

	// 4. Archive absente, create: false : no-archive, aucun job, aucun dossier.
	{
		const f = await createUserFixture("enq-nocreate");
		const q = fakeQueues();
		const out = await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id], imapSynced: true, queues: q.queues, create: false, jobOpts: {},
		});
		assert(out === "no-archive", "absente, create false : no-archive");
		assert(q.added.length === 0 && q.waits.length === 0, "absente, create false : aucun job");
		assert((await archiveRows(f.identity.id)).length === 0, "absente, create false : aucun dossier cree");
	}

	// 5. Archive absente, synchronise : mailbox:add-new avant mail:move, waitUntilFinished avec waitMs.
	{
		const f = await createUserFixture("enq-sync");
		const q = fakeQueues(async () => {
			// Le worker de la file cree le dossier pendant l'attente.
			await db.insert(mailboxes).values({
				ownerId: f.user.id, workspaceId: f.workspace.id, identityId: f.identity.id,
				kind: "archive", name: "Archive", slug: "archive", isDefault: false, metaData: {},
			});
		});
		const out = await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id], imapSynced: true, queues: q.queues, create: true, waitMs: 15000, jobOpts: {},
		});
		assert(out === "queued", "absente, synchronise : rend queued");
		assert(q.added.length === 2 && q.added[0].name === "mailbox:add-new" && q.added[1].name === "mail:move", "absente, synchronise : mailbox:add-new avant mail:move");
		assert(
			JSON.stringify(q.added[0].data) ===
				JSON.stringify({ name: "Archive", parentId: null, identityId: f.identity.id, ownerId: f.user.id, kind: "archive", slug: "archive" }) &&
				q.added[0].opts.attempts === 1 && q.added[0].opts.removeOnComplete === true && q.added[0].opts.removeOnFail === true,
			"absente, synchronise : donnees et options de mailbox:add-new",
		);
		assert(q.waits.length === 1 && q.waits[0].ms === 15000 && q.waits[0].events === q.smtpEvents, "absente, synchronise : waitUntilFinished(smtpEvents, waitMs)");
	}

	// 6. Synchronise mais le dossier n'apparait pas : no-archive, pas de mail:move.
	{
		const f = await createUserFixture("enq-late");
		const q = fakeQueues();
		const out = await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id], imapSynced: true, queues: q.queues, create: true, waitMs: 5, jobOpts: {},
		});
		assert(out === "no-archive" && q.added.every((a) => a.name !== "mail:move"), "dossier jamais cree : no-archive, aucun mail:move");
	}

	// 6b. F1, defaut 5 : wait false (etape d'envoi) : mailbox:add-new poste sans attente, mail:move retarde
	// et rejoue plus longtemps (moveMail echoue tant que le dossier manque) ; Archive deja la : rien de change.
	{
		const f = await createUserFixture("enq-nowait");
		const q = fakeQueues();
		const out = await enqueueArchiveMove({
			src: f.inbox, threadIds: [f.thread.id], imapSynced: true, queues: q.queues, create: true, wait: false,
			jobOpts: { attempts: 3, backoff: { type: "exponential", delay: 1500 } },
		});
		assert(out === "queued" && q.waits.length === 0, `wait false : aucune attente, queued (${out}, ${q.waits.length})`);
		assert(q.added.length === 2 && q.added[0].name === "mailbox:add-new" && q.added[1].name === "mail:move", "wait false : mailbox:add-new puis mail:move");
		const o = q.added[1].opts;
		assert(o.delay >= 3000 && o.attempts >= 5 && o.backoff?.type === "exponential", `wait false : mail:move retarde, rejoue plus longtemps (${JSON.stringify(o)})`);

		const g = await createUserFixture("enq-nowait-present");
		await db.insert(mailboxes).values({
			ownerId: g.user.id, workspaceId: g.workspace.id, identityId: g.identity.id,
			kind: "archive", name: "Archive", slug: "archive", isDefault: false, metaData: {},
		});
		const p = fakeQueues();
		await enqueueArchiveMove({
			src: g.inbox, threadIds: [g.thread.id], imapSynced: true, queues: p.queues, create: true, wait: false,
			jobOpts: { attempts: 3 },
		});
		assert(p.added.length === 1 && p.added[0].opts.delay === undefined && p.added[0].opts.attempts === 3, "wait false, Archive presente : job inchange, sans delai");
	}

	// 7. ensureArchiveMailbox : existence sans filtre utilisateur, rend true sans rien poster.
	{
		const f = await createUserFixture("enq-ensure");
		const q = fakeQueues();
		const src = { identityId: f.identity.id, ownerId: f.user.id, workspaceId: f.workspace.id };
		assert((await ensureArchiveMailbox(src, { imapSynced: false, queues: q.queues, create: false })) === false, "ensure : absent et create false -> false");
		assert((await ensureArchiveMailbox(src, { imapSynced: false, queues: q.queues, create: true })) === true, "ensure : absent et create -> true");
		assert((await ensureArchiveMailbox(src, { imapSynced: false, queues: q.queues, create: true })) === true && (await archiveRows(f.identity.id)).length === 1, "ensure : deja present -> true, pas de doublon");
		assert(q.added.length === 0, "ensure : aucun job poste");
	}

	// 8. inboxImapSynced : une ligne mailbox_sync pour ce dossier.
	{
		const f = await createUserFixture("enq-synced");
		assert((await inboxImapSynced(f.inbox.id)) === false, "inboxImapSynced : sans ligne -> false");
		await db.insert(mailboxSync).values({ identityId: f.identity.id, mailboxId: f.inbox.id, uidValidity: 1n });
		assert((await inboxImapSynced(f.inbox.id)) === true, "inboxImapSynced : avec ligne -> true");
	}
}

main()
	.then(() => process.exit(process.exitCode ?? 0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
