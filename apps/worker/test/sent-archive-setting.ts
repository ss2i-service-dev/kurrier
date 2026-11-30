// Lecture du reglage « archiver apres envoi » cote worker (lib/sent-archive.ts) : par utilisateur ET
// par identite dans workspaces.meta.ss2iArchiveOnSend[<userId>][<identityId>] ; valeur absente -> vrai
// pour une identite Gmail (une de ses boites a un chemin [Gmail] ou le special-use \All, lu dans
// mailboxes.meta.imap, sans appel IMAP), faux sinon ; booleen a plat [<userId>] lu pour toutes les
// identites ; `false` (on ne range pas sans certitude) quand le workspace est introuvable.
// Base de test : voir mcp-test-env.ts pour le lancement :
//   MCP_TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55434/kurrier_test \
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/sent-archive-setting.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, identities, mailboxes, workspaces } from "@db";
import { eq } from "drizzle-orm";
import { ARCHIVE_ON_SEND_META_KEY } from "@common";
import { archiveOnSendEnabled } from "../lib/sent-archive";

async function main() {
	const a = await createUserFixture("arch-set-a");
	const b = await createUserFixture("arch-set-b");
	const ws = a.workspace.id;
	const plain = a.identity.id;
	const setMeta = (meta: Record<string, unknown>) =>
		db.update(workspaces).set({ metaData: meta }).where(eq(workspaces.id, ws));

	// Identite Gmail du meme utilisateur : une boite « Tous les messages » decouverte par la synchro.
	const addGmail = async (value: string, imap: Record<string, unknown>) => {
		const [identity] = await db
			.insert(identities)
			.values({ ownerId: a.user.id, workspaceId: ws, kind: "email", value, status: "verified" })
			.returning();
		await db.insert(mailboxes).values({
			ownerId: a.user.id,
			workspaceId: ws,
			identityId: identity.id,
			kind: "archive",
			name: String(imap.name),
			slug: "archive",
			metaData: { imap },
		});
		return identity;
	};
	const gmail = await addGmail(`g-${Date.now()}@gmail.test`, {
		path: "[Gmail]/All Mail",
		name: "All Mail",
		specialUse: "\\All",
	});
	// Reconnue au seul special-use \All (dossier localise, hors [Gmail]).
	const gmailAll = await addGmail(`ga-${Date.now()}@gmail.test`, { path: "Tous", name: "Tous", specialUse: "\\All" });
	const on = (id: string, user = a.user.id, w = ws) => archiveOnSendEnabled(w, user, id);

	// 1. Cle absente : defaut selon l'identite (Gmail oui, les autres non).
	await setMeta({});
	assert((await on(plain)) === false, "cle absente, identite non Gmail -> false");
	assert((await on(gmail.id)) === true, "cle absente, chemin [Gmail] -> true");
	assert((await on(gmailAll.id)) === true, "cle absente, special-use \\All -> true");

	// 2. Valeur par identite : elle bat le defaut dans les deux sens.
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [a.user.id]: { [plain]: true, [gmail.id]: false } } });
	assert((await on(plain)) === true, "true enregistre pour l'identite -> true");
	assert((await on(gmail.id)) === false, "false enregistre pour l'identite Gmail -> false");
	assert((await on(gmailAll.id)) === true, "identite sans valeur : defaut Gmail");

	// 3. Le reglage d'un autre utilisateur du workspace est sans effet.
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [b.user.id]: { [gmail.id]: false, [plain]: true } } });
	assert((await on(gmail.id)) === true, "autre utilisateur sans effet (Gmail)");
	assert((await on(plain)) === false, "autre utilisateur sans effet (non Gmail)");
	assert((await on(gmail.id, b.user.id)) === false, "le reglage de l'autre utilisateur, pour lui");

	// 4. Ancien booleen a plat [userId] : valeur de toutes les identites.
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [a.user.id]: false } });
	assert((await on(gmail.id)) === false && (await on(plain)) === false, "booleen a plat false -> toutes les identites");
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [a.user.id]: true } });
	assert((await on(gmail.id)) === true && (await on(plain)) === true, "booleen a plat true -> toutes les identites");

	// 5. Workspace inconnu : false.
	const errors: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => errors.push(args.join(" "));
	try {
		const unknown = await on(gmail.id, a.user.id, "00000000-0000-0000-0000-000000000000");
		assert(unknown === false, "workspace inconnu -> false");
		// Erreur de lecture (identifiant non uuid) : false et trace [sent-archive].
		const broken = await on(gmail.id, a.user.id, "pas-un-uuid");
		assert(broken === false, "erreur de lecture -> false");
	} finally {
		console.error = origError;
	}
	assert(errors.some((e) => e.startsWith("[sent-archive]")), "erreur de lecture tracee par [sent-archive]");

	if (process.exitCode) process.exit(process.exitCode);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((err) => {
	console.error(err);
	process.exit(1);
});
