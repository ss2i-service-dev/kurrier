// Dans un mail ouvert, « b » ouvre la fenetre « Bloquer l'expediteur » du dernier message du fil
// qui ne vient pas de soi (Samuel le 30/11/2026 : « un raccourci clavier pour bloquer un expediteur
// avec la touche b »). L'entree « Bloquer » vit dans le menu du message, qui n'est pas rendu tant
// qu'il est ferme : chaque message porte donc un bouton cache marque data-ss2i-shortcut="block-sender"
// que le script clique, dans les deux interfaces. La fenetre de confirmation reste : rien n'est
// bloque sans un second geste.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

test("catalogue : blockSender, touche b par defaut, groupe organize", () => {
	const c = code("components/k/shortcuts-catalog.ts");
	assert.match(c, /\|\s*"blockSender"/);
	assert.match(c, /id: "blockSender", group: "organize"[^}]*defaults: \["b"\]/);
});

test("script : entree blockSender sur b", () => {
	const sh = code("public/ss2i-shortcuts.js");
	assert.match(sh, /\["blockSender", \["b"\], "[^"]+", \(\) => bloquerExpediteur\(\)\]/);
});

test("script : bloquerExpediteur, dans un mail, sans fenetre ouverte, dernier bouton marque visible", () => {
	const sh = code("public/ss2i-shortcuts.js");
	const m = sh.match(/const bloquerExpediteur = \(\) => \{([\s\S]*?)\n  \};/);
	assert.ok(m, "fonction bloquerExpediteur");
	const f = m![1];
	assert.match(f, /dansUnMail\(\)/);
	assert.match(f, /\[role="dialog"\]/, "jamais par-dessus une fenetre ou un menu ouvert");
	assert.match(f, /data-ss2i-shortcut="block-sender"/);
	assert.match(f, /visible\(b\.parentElement\)/, "bouton cache : on juge la visibilite du message qui le porte");
	assert.match(f, /\.sort\(\(x, y\) => Number\(x\.dataset\.threadIndex\) - Number\(y\.dataset\.threadIndex\)\)\s*\.pop\(\)/, "le plus recent par index chronologique, jamais par position (ordre du fil au choix)");
});

for (const fichier of ["components/mailbox/default/email-renderer.tsx", "components/k/message.tsx"]) {
	test(`${fichier} : bouton cache block-sender, adresse de l'expediteur, jamais pour soi`, () => {
		const r = code(fichier);
		const m = r.match(/\{([^{}]*)&&\s*\(\s*<button[^\n]*data-ss2i-shortcut="block-sender"[^\n]*\/>/);
		assert.ok(m, "bouton conditionnel marque block-sender");
		assert.match(m![1], /!fromMe/);
		assert.match(m![0], /hidden/);
		assert.match(m![0], /data-thread-index=\{threadIndex\}/);
		assert.match(m![0], /setBlockTarget\(\{ kind: "address", value: senderAddress \}\)/);
	});
}

test("k/message.tsx : un message replie porte aussi le bouton, qui le deplie", () => {
	const r = code("components/k/message.tsx");
	const m = r.match(/if \(!expanded\) \{([\s\S]*?)\n\t\}/);
	assert.ok(m, "branche repliee");
	assert.match(m![1], /data-ss2i-shortcut="block-sender"[^\n]*setExpanded\(true\); setBlockTarget/);
});

if (failed) {
	console.error(`${failed} test(s) en echec`);
	process.exit(1);
}
