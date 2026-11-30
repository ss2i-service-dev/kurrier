// Lecture du reglage « archiver apres envoi » cote worker (lib/sent-archive.ts) : actif par
// defaut, desactive par utilisateur dans workspaces.meta.ss2iArchiveOnSend[<userId>], et
// `false` (on ne range pas sans certitude) quand le workspace est introuvable.
// Base de test : voir mcp-test-env.ts pour le lancement :
//   MCP_TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55434/kurrier_test \
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/sent-archive-setting.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, workspaces } from "@db";
import { eq } from "drizzle-orm";
import { ARCHIVE_ON_SEND_META_KEY } from "@common";
import { archiveOnSendEnabled } from "../lib/sent-archive";

async function main() {
	const a = await createUserFixture("arch-set-a");
	const b = await createUserFixture("arch-set-b");
	const ws = a.workspace.id;
	const setMeta = (meta: Record<string, unknown>) =>
		db.update(workspaces).set({ metaData: meta }).where(eq(workspaces.id, ws));

	// 1. Cle absente : actif par defaut.
	await setMeta({});
	assert((await archiveOnSendEnabled(ws, a.user.id)) === true, "cle absente -> true");

	// 2. false enregistre pour l'utilisateur.
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [a.user.id]: false } });
	assert((await archiveOnSendEnabled(ws, a.user.id)) === false, "false enregistre -> false");

	// 3. true enregistre.
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [a.user.id]: true } });
	assert((await archiveOnSendEnabled(ws, a.user.id)) === true, "true enregistre -> true");

	// 4. Le false d'un autre utilisateur du workspace est sans effet.
	await setMeta({ [ARCHIVE_ON_SEND_META_KEY]: { [b.user.id]: false } });
	assert((await archiveOnSendEnabled(ws, a.user.id)) === true, "false d'un autre utilisateur sans effet");
	assert((await archiveOnSendEnabled(ws, b.user.id)) === false, "false de l'autre utilisateur, pour lui");

	// 5. Workspace inconnu : false.
	const errors: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => errors.push(args.join(" "));
	try {
		const unknown = await archiveOnSendEnabled("00000000-0000-0000-0000-000000000000", a.user.id);
		assert(unknown === false, "workspace inconnu -> false");
		// Erreur de lecture (identifiant non uuid) : false et trace [sent-archive].
		const broken = await archiveOnSendEnabled("pas-un-uuid", a.user.id);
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
