// Samuel le 01/12/2026 : « sur l'inbox, il faudrait qu'a droite de la ligne, a cote de l'heure, on ait
// une puce avec le nom du client concerne. » Une seule requete par liste (fetchClientsForThreads),
// les lignes lisent le resultat dans un contexte (thread-clients-context.tsx).
//   1) regroupement des lignes thread_clients + crm_companies par fil, ordre stable ;
//   2) puce affichee : le premier client + « +N », sans le client du dossier ouvert ;
//   3) cablage : la ligne classique lit le contexte avant l'heure, les listes le fournissent, le dossier
//      d'un client ne repete pas son client.
// Lancement : docker compose -f compose.tools.yml exec -T node scripts/test.sh web apps/web/test/thread-client-chips.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chipsForThread, groupClientsByThread } from "../lib/thread-client-chips";

// 1) Un fil, plusieurs clients : tri par nom puis par id, quel que soit l'ordre des lignes.
const grouped = groupClientsByThread([
	{ threadId: "t1", companyId: 9, name: "Zeta" },
	{ threadId: "t2", companyId: 4, name: "Antellia" },
	{ threadId: "t1", companyId: 7, name: "Alpha" },
	{ threadId: "t1", companyId: 3, name: "Alpha" },
]);
assert.deepEqual(grouped, {
	t1: [
		{ companyId: 3, name: "Alpha" },
		{ companyId: 7, name: "Alpha" },
		{ companyId: 9, name: "Zeta" },
	],
	t2: [{ companyId: 4, name: "Antellia" }],
});

// 2) Un meme client deux fois pour un fil (deux identites, jointure en double) : une seule puce.
assert.deepEqual(
	groupClientsByThread([
		{ threadId: "t1", companyId: 4, name: "Antellia" },
		{ threadId: "t1", companyId: 4, name: "Antellia" },
	]),
	{ t1: [{ companyId: 4, name: "Antellia" }] },
);

// 3) Aucune ligne -> objet vide ; nom vide ignore (jamais une puce sans texte).
assert.deepEqual(groupClientsByThread([]), {});
assert.deepEqual(groupClientsByThread([{ threadId: "t1", companyId: 1, name: "  " }]), {});

// 4) Puce : fil sans client ou client inconnu du contexte -> rien.
assert.equal(chipsForThread(undefined), null);
assert.equal(chipsForThread([]), null);

// 5) Un client -> une puce sans « +N » ; plusieurs -> le premier et le nombre des autres.
assert.deepEqual(chipsForThread([{ companyId: 4, name: "Antellia" }]), {
	first: { companyId: 4, name: "Antellia" },
	more: 0,
	title: "Antellia",
});
assert.deepEqual(
	chipsForThread([
		{ companyId: 3, name: "Alpha" },
		{ companyId: 9, name: "Zeta" },
		{ companyId: 12, name: "Omega" },
	]),
	{ first: { companyId: 3, name: "Alpha" }, more: 2, title: "Alpha, Zeta, Omega" },
);

// 6) Dossier d'un client : son propre client n'est pas repete, les autres restent.
assert.equal(chipsForThread([{ companyId: 4, name: "Antellia" }], 4), null);
assert.deepEqual(
	chipsForThread(
		[
			{ companyId: 4, name: "Antellia" },
			{ companyId: 9, name: "Zeta" },
		],
		4,
	),
	{ first: { companyId: 9, name: "Zeta" }, more: 0, title: "Zeta" },
);

// 7) Cablage.
const root = join(__dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const item = read("components/mailbox/default/webmail-list-item.tsx");
assert.match(item, /useThreadClients\(/, "WebmailListItem lit les clients du fil dans le contexte");
assert.ok(
	item.indexOf("<ThreadClientRowChip") > 0 && item.indexOf("<ThreadClientRowChip") < item.indexOf("{timeLabel.text}"),
	"la puce client est avant l'heure",
);
const ctx = read("components/mailbox/default/thread-clients-context.tsx");
assert.match(ctx, /fetchClientsForThreads\(/, "le contexte charge les clients en une requete par liste");
assert.match(read("components/mailbox/default/webmail-list.tsx"), /<ThreadClientsProvider/, "Inbox et dossiers");
const search = read("components/mailbox/default/webmail-list-label-search.tsx");
assert.match(search, /<ThreadClientsProvider/, "recherche, libelles, snoozed, expiring, clients, sans client");
assert.match(search, /excludeCompanyId=\{hideClientId\}/, "le dossier d'un client ne repete pas son client");
const clientPage = read("app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/clients/[clientId]/page.tsx");
assert.match(clientPage, /hideClientId=\{companyId\}/, "page du dossier client");
const action = read("lib/actions/thread-clients.ts");
const fn = action.slice(action.indexOf("export async function fetchClientsForThreads"));
assert.match(fn.slice(0, 900), /isSignedIn\(\)/, "fetchClientsForThreads verifie la session");
assert.match(fn.slice(0, 900), /isUuid/, "fetchClientsForThreads filtre les ids");
assert.match(fn.slice(0, 900), /visibleProIdentity\(/, "fetchClientsForThreads verifie l'identite");

console.log("thread-client-chips : ok");
