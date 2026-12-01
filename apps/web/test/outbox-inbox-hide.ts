// Fil masque de l'Inbox des que sa reponse est en Boite d'envoi (Samuel le 01/12/2026 : « tout pendant le
// temps ou j'attends qu'il s'envoie, il reste dans ma boite de reception, et c'est pas une reception,
// c'est un envoi »). L'archivage apres envoi (docs/plans/archive-apres-envoi.md) ne range le fil
// qu'une fois l'envoi accepte, soit apres le delai d'annulation : pendant ce delai, et jusqu'au move,
// la liste de l'Inbox ne montre plus le fil. Annuler l'envoi le fait revenir (la ligne ledger n'est
// plus en attente). Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/outbox-inbox-hide.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { hiddenByPendingSend, hidesPendingSends, PENDING_SEND_GRACE_SECONDS } from "../lib/outbox-inbox-hide";

let failed = 0;
function test(name: string, fn: () => void) {
	try {
		fn();
		console.log(`ok   ${name}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${name}\n${(e as Error).stack}`);
	}
}

const WEB = join(__dirname, "..");
const code = (p: string) =>
	readFileSync(join(WEB, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const rendered = new PgDialect().sqlToQuery(hiddenByPendingSend()).sql.replace(/\s+/g, " ");

test("condition : NOT EXISTS sur une ligne ledger du meme fil et de la meme identite", () => {
	assert.match(rendered, /^\s*not exists \(/i);
	assert.match(rendered, /from "draft_messages"/i);
	// Jointure sur l'uuid (index de cle primaire), jamais id::text (parcours complet de messages).
	assert.doesNotMatch(rendered, /"om"\."id"::text/);
	assert.match(rendered, /join "messages" "om" on "om"\."id" = case when "dm"\."payload" ->> 'originalMessageId' ~\* '\^\[0-9a-f\]\{8\}-.*\$' then \("dm"\."payload" ->> 'originalMessageId'\)::uuid end/i);
	assert.match(rendered, /"om"\."thread_id" = "mailbox_threads"\."thread_id"/);
	assert.match(rendered, /"dm"\."identity_id" = "mailbox_threads"\."identity_id"/);
});

test("condition : envoi en attente ou en cours, et envoi accepte depuis moins du delai de grace", () => {
	assert.match(rendered, /"dm"\."status" in \('scheduled', 'sending'\)/);
	assert.match(rendered, new RegExp(`"dm"\\."status" = 'sent' and "dm"\\."accepted_at" > now\\(\\) - interval '${PENDING_SEND_GRACE_SECONDS} seconds'`));
	assert.ok(PENDING_SEND_GRACE_SECONDS >= 60 && PENDING_SEND_GRACE_SECONDS <= 600);
});

test("condition : un message arrive apres le clic sur Envoyer garde le fil visible, sauf la copie du message envoye", () => {
	// Pas last_activity_at : la copie Envoyes le remonte dans l'Inbox (packages/common/src/mail.ts),
	// le fil reapparaitrait entre l'acceptation et le move.
	assert.doesNotMatch(rendered, /last_activity_at/);
	assert.match(rendered, /not exists \( select 1 from "messages" "nm" where "nm"\."thread_id" = "om"\."thread_id" and "nm"\."draft" = false and "nm"\."created_at" > "dm"\."created_at" and "nm"\."message_id" is distinct from "dm"\."message_id"/);
});

test("portee : Inbox seulement, et seulement si l'archivage apres envoi est actif", () => {
	assert.equal(hidesPendingSends("inbox", true), true);
	assert.equal(hidesPendingSends("inbox", false), false);
	assert.equal(hidesPendingSends("sent", true), false);
	assert.equal(hidesPendingSends("archive", true), false);
});

test("cablage : liste et compte de pages de l'Inbox passent par la condition", () => {
	const src = code("lib/actions/mailbox.ts");
	assert.match(src, /from "@\/lib\/outbox-inbox-hide"/);
	const list = src.slice(src.indexOf("export const fetchMailboxThreads ="), src.indexOf("export type FetchMailboxThreadsResult"));
	assert.match(list, /hidesPendingSends\(mailboxSlug, await archiveOnSendEnabled\(/);
	assert.match(list, /hiddenByPendingSend\(\)/);
	const count = src.slice(src.indexOf("const [messagesCountRow, sync]"), src.indexOf("mailboxSync.mailboxId, activeMailbox.id"));
	assert.match(count, /hiddenByPendingSend\(\)/);
});

if (failed) {
	console.error(`\n${failed} test(s) en echec`);
	process.exit(1);
}
console.log("\ntous les tests passent");
