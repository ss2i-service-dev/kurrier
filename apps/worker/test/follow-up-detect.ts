// ss2i : relance sans reponse, detection par regles (cf. docs/plans/archive-apres-envoi.md, MT16 revisee section 17).
// Pure et synchrone : aucun reseau, aucune cle, aucune base. Table de phrases francais et anglais.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/follow-up-detect.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { followUpDueAt, parseFollowUpVerdict } from "../../../packages/common/src/follow-up";
import { FOLLOW_UP_NEGATIVE_CORPUS } from "../../../packages/common/src/follow-up-corpus";
import { detectFollowUp, followUpBody } from "../../../packages/common/src/follow-up-detect";

let failures = 0;
const test = (label: string, fn: () => void) => {
	try {
		fn();
		console.log(`ok    ${label}`);
	} catch (e) {
		failures++;
		console.log(`FAIL  ${label}\n      ${(e as Error).message}`);
	}
};

// Lundi 30/11/2026, 10:00 a Paris.
const SENT = new Date("2026-11-30T09:00:00Z");

// [texte, reponse attendue, echeance citee]
type Row = [text: string, expects: boolean, dueDate?: string | null];

const POSITIFS: Row[] = [
	["Peux-tu m'envoyer le devis ?", true],
	["Bonjour,\nPouvez-vous me confirmer la date de livraison ?\nCordialement", true],
	["Est-ce que vous avez reçu le dossier ?", true],
	["Quand pourriez-vous intervenir", true],
	["Pourriez-vous me renvoyer le contrat signé.", true],
	["Merci de me confirmer votre présence.", true],
	["Merci de bien vouloir valider le bon de commande.", true],
	["Je vous remercie de me faire parvenir les pièces manquantes.", true],
	["Dans l'attente de votre retour, bien cordialement.", true],
	["J'attends vos disponibilités pour caler le rendez-vous.", true],
	["Tenez-moi au courant de l'avancement.", true],
	["Dites-moi si cela vous convient.", true],
	["Je souhaiterais savoir si le serveur est disponible.", true],
	["En attente de votre confirmation pour lancer la commande.", true],
	["Je te mets la proposition en pièce jointe pour validation.", true],
	["Pourrait-on se voir cette semaine", true],
	["Could you send me the invoice by email?", true],
	["Can you confirm the delivery address", true],
	["Please confirm that you received my message.", true],
	["Please let me know what you think.", true],
	["Let me know when the files are ready.", true],
	["Looking forward to hearing from you.", true],
	["I am awaiting your feedback on the draft.", true],
	["Keep me posted.", true],
	["Hi Anna, attaching the proposal for your review.", true],
	["I need your approval before we ship.", true],
	["Do you want the report in PDF", true],
	// Echeances citees (lundi 30/11/2026)
	["Pouvez-vous me répondre avant vendredi ?", true, "2026-12-04"],
	["Merci de me confirmer d'ici mercredi.", true, "2026-12-02"],
	["Peux-tu me renvoyer le devis pour demain ?", true, "2026-12-01"],
	["Merci de me répondre d'ici la fin de la semaine.", true, "2026-12-04"],
	["Merci de me confirmer avant le 12/12.", true, "2026-12-12"],
	["Merci de me confirmer pour le 15 janvier.", true, "2027-01-15"],
	["Merci de me confirmer d'ici le 5.", true, "2026-12-05"],
	["Merci de me confirmer avant le 2/1.", true, "2027-01-02"],
	["Could you reply by Friday?", true, "2026-12-04"],
	["Please confirm no later than Tuesday.", true, "2026-12-01"],
	["Please let me know before next Monday.", true, "2026-12-07"],
	["Could you send it by December 18?", true, "2026-12-18"],
	["Please confirm by 18 December.", true, "2026-12-18"],
	["Please confirm by the end of the week.", true, "2026-12-04"],
	["Merci de me confirmer avant le 31/02.", true, null],
	["Merci de me confirmer avant 18h.", true, null],
	// Date numerique : JJ/MM derriere un marqueur francais ; en anglais, jamais devinee quand elle est ambigue
	["Could you reply by 12/04?", true, null],
	["Please confirm before 03/12.", true, null],
	["Please confirm by 25/12.", true, "2026-12-25"],
	["Please confirm by 12/25.", true, "2026-12-25"],
	["Merci de me confirmer d'ici le 03/12.", true, "2026-12-03"],
	// « for » anglais n'est pas un marqueur d'echeance ; « pour le » francais en est un
	["Could you send the file for the 12/04?", true, null],
	["Merci de me confirmer pour le 12/12.", true, "2026-12-12"],
	["Il me le faut pour le 03/12, peux-tu confirmer ?", true, "2026-12-03"],
	// Deux echeances : la plus proche
	["Merci de me confirmer avant le 20 décembre, idéalement d'ici mardi.", true, "2026-12-01"],
];

// Corpus partage avec l'apprentissage (motif refuse s'il en touche un) : les anciens NEGATIFS et CITES a faux y sont.
const NEGATIFS: Row[] = FOLLOW_UP_NEGATIVE_CORPUS.map((t) => [t, false]);

const CITES: [label: string, text: string, expects: boolean][] = [
	[
		"question dans le texte cite (attribution Gmail) ignoree",
		"Merci, c'est noté.\n\nLe lun. 30 nov. 2026 à 08:12, Jean Dupont <jean@exemple.fr> a écrit :\n> Pouvez-vous me confirmer la date ?\n> Merci",
		false,
	],
	[
		"attribution coupee sur deux lignes",
		"Parfait.\n\nLe lun. 30 nov. 2026 à 08:12, Jean Dupont\n<jean@exemple.fr> a écrit :\nPouvez-vous me confirmer la date ?",
		false,
	],
	["lignes > ignorees en tete", "> Peux-tu me confirmer ?\nOk, c'est fait.", false],
	[
		"On ... wrote",
		"Done.\n\nOn Mon, Nov 30, 2026 at 8:12 AM John Doe <john@example.com> wrote:\n> Could you confirm the date?",
		false,
	],
	[
		"Original Message Outlook",
		"Merci.\n\n-----Original Message-----\nFrom: Jean\nSent: lundi\nSubject: RE: devis\n\nPouvez-vous me renvoyer le devis ?",
		false,
	],
	[
		"en-tete De / Envoye sans separateur",
		"Bien reçu.\n\nDe : Jean Dupont\nEnvoyé : lundi 30 novembre 2026 08:12\nÀ : Sam\nObjet : devis\n\nPouvez-vous me confirmer ?",
		false,
	],
	[
		"signature apres -- ignoree",
		"Merci, c'est bon.\n-- \nSam LEGROS\nVous avez une question ? Appelez le 0800 000 000.",
		false,
	],
	[
		"signature apres Cordialement ignoree",
		"Ok, merci.\n\nBien cordialement,\nSam\nUne question ? support@exemple.fr",
		false,
	],
	[
		"signature mobile ignoree",
		"Ok.\nSent from my iPhone\nCould you call me back?",
		false,
	],
	[
		"vraie question au-dessus de la citation conservee",
		"Peux-tu me renvoyer le fichier ?\n\nLe 30 nov. 2026, Jean <j@x.fr> a écrit :\n> Voici le fichier.",
		true,
	],
	[
		"salutation en tete ne coupe pas la demande",
		"Bonjour,\nPouvez-vous me renvoyer le fichier\nBonne journée,\nSam",
		true,
	],
	["tout en citation : vide, donc faux", "> Pouvez-vous me confirmer ?\n> Merci", false],
];

const SEUIL = 30;

test("la table compte au moins 30 phrases", () => {
	assert.ok(POSITIFS.length + NEGATIFS.length + CITES.length >= SEUIL);
});

for (const [text, expects, dueDate] of [...POSITIFS, ...NEGATIFS]) {
	test(`${expects ? "attend" : "n'attend pas"} : ${JSON.stringify(text)}${dueDate ? ` -> ${dueDate}` : ""}`, () => {
		const v = detectFollowUp(text, SENT);
		assert.equal(v.expectsReply, expects, `reason=${JSON.stringify(v.reason)}`);
		assert.equal(v.dueDate, dueDate ?? null);
		if (expects) assert.ok(v.reason.length > 0 && v.reason.length <= 200);
		else assert.equal(v.reason, "");
	});
}

for (const [label, text, expects] of CITES) {
	test(`citation et signature : ${label}`, () => {
		const v = detectFollowUp(text, SENT);
		assert.equal(v.expectsReply, expects, `body=${JSON.stringify(followUpBody(text))} reason=${JSON.stringify(v.reason)}`);
	});
}

test("une echeance sans demande ne fait pas attendre une reponse", () => {
	const v = detectFollowUp("Je vous envoie le fichier avant vendredi.", SENT);
	assert.deepEqual(v, { expectsReply: false, dueDate: null, reason: "" });
});

test("la reason nomme la regle declenchee", () => {
	assert.equal(detectFollowUp("Peux-tu venir ?", SENT).reason, "question");
	assert.match(detectFollowUp("Please let me know.", SENT).reason, /please/);
});

test("followUpBody : citation, signature et URL retirees", () => {
	assert.equal(followUpBody("Salut\nvoir https://x.fr/a?b=1\n-- \nSam"), "salut\nvoir");
	assert.equal(followUpBody("A\n> cite\nB"), "a\nb");
});

test("un jour de semaine cite le jour meme de l'envoi donne ce jour, pas le suivant", () => {
	const vendredi = new Date("2026-12-04T09:00:00Z");
	const v = detectFollowUp("Merci de me confirmer d'ici vendredi.", vendredi);
	assert.equal(v.dueDate, "2026-12-04");
	assert.equal(detectFollowUp("Could you reply by Friday?", vendredi).dueDate, "2026-12-04");
	assert.equal(detectFollowUp("Could you reply before next Friday?", vendredi).dueDate, "2026-12-11");
	assert.equal(followUpDueAt(vendredi, v.dueDate, vendredi).dueAt.toISOString(), "2026-12-07T06:00:00.000Z");
});

test("le verdict respecte le contrat de MT14 et se branche sur followUpDueAt", () => {
	const v = detectFollowUp("Merci de me confirmer avant vendredi.", SENT);
	assert.deepEqual(parseFollowUpVerdict(v), v);
	const r = followUpDueAt(SENT, v.dueDate, SENT);
	assert.equal(r.source, "mail");
	assert.equal(r.dueAt.toISOString(), "2026-12-07T06:00:00.000Z");
	assert.equal(followUpDueAt(SENT, detectFollowUp("Peux-tu venir ?", SENT).dueDate, SENT).source, "default");
});

// index.ts tire @db (variables d'environnement) : l'export se verifie sur le texte, pas par import.
test("exporte par @common, synchrone", () => {
	const index = readFileSync(new URL("../../../packages/common/src/index.ts", import.meta.url), "utf8");
	assert.match(index, /export \* from "\.\/follow-up-detect";/);
	assert.equal(typeof detectFollowUp("Peux-tu venir ?", SENT).expectsReply, "boolean");
});

if (failures) {
	console.log(`\n${failures} echec(s)`);
	process.exit(1);
}
console.log("\ntout passe");
