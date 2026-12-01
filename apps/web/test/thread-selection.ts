// Selection de fils par plage (Maj+clic) dans les listes de mails, interface classique et
// nouvelle. Samuel le 05/11/2026 : « je peux plus faire de la selection de masse [...] en
// faisant Shift [...] tu le mets dans la suite de tests pour verifier que ca ne regresse
// pas ». Ce test est lance par Dockerfile.web avant le build : rouge = pas d'image.
//   1) logique de plage (lib/thread-selection.ts) ;
//   2) cablage : toute liste qui rend une ligne de fil (WebmailListItem, KThreadRow) lui
//      passe orderedThreadIds, sinon Maj+clic ne coche qu'une ligne (regression du
//      05/11 : recherche, libelles, clients, orphelins) ;
//   3) Maj+clic ne surligne pas le texte des lignes : chaque ligne de fil bloque la
//      selection de texte native sur un appui souris avec Maj (preventShiftTextSelection) ;
//   4) mode selection : un fil coche, un clic sur la ligne coche au lieu d'ouvrir (rowClickAction).
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx apps/web/test/thread-selection.ts
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { preventShiftTextSelection, rowClickAction, toggleThreadSelection } from "../lib/thread-selection";

let failures = 0;
const test = (label: string, fn: () => void) => {
	try {
		fn();
		console.log(`ok    ${label}`);
	} catch (err: any) {
		failures++;
		console.log(`ECHEC ${label}\n      ${err?.message ?? err}`);
	}
};

const ids = ["a", "b", "c", "d", "e", "f"];
const sel = (s: { selectedThreadIds: Set<string> }) => [...s.selectedThreadIds].sort();

test("clic simple : coche une seule ligne et pose l'ancre", () => {
	const s = toggleThreadSelection(undefined, "b", false, ids);
	assert.deepEqual(sel(s), ["b"]);
	assert.equal(s.lastSelectedThreadId, "b");
});

test("Maj+clic plus bas : coche toute la plage depuis l'ancre", () => {
	let s = toggleThreadSelection(undefined, "b", false, ids);
	s = toggleThreadSelection(s, "e", true, ids);
	assert.deepEqual(sel(s), ["b", "c", "d", "e"]);
	assert.equal(s.lastSelectedThreadId, "e");
});

test("Maj+clic plus haut : plage dans l'autre sens", () => {
	let s = toggleThreadSelection(undefined, "e", false, ids);
	s = toggleThreadSelection(s, "b", true, ids);
	assert.deepEqual(sel(s), ["b", "c", "d", "e"]);
});

test("Maj+clic sur une case cochee : decoche la plage, garde le reste", () => {
	let s = toggleThreadSelection(undefined, "a", false, ids);
	s = toggleThreadSelection(s, "f", true, ids);
	s = toggleThreadSelection(s, "b", false, ids); // decoche b, ancre b
	s = toggleThreadSelection(s, "d", true, ids); // d coche -> decoche b..d
	assert.deepEqual(sel(s), ["a", "e", "f"]);
});

test("Maj+clic sans ancre : une seule ligne", () => {
	const s = toggleThreadSelection(undefined, "c", true, ids);
	assert.deepEqual(sel(s), ["c"]);
});

test("ancre disparue de la liste : une seule ligne", () => {
	let s = toggleThreadSelection(undefined, "zz", false, ["zz", ...ids]);
	s = toggleThreadSelection(s, "d", true, ids);
	assert.deepEqual(sel(s), ["d", "zz"]);
});

test("les autres cles du contexte sont conservees", () => {
	const prev = { selectedThreadIds: new Set<string>(), lastSelectedThreadId: undefined, activeMailbox: "inbox" };
	const s = toggleThreadSelection(prev, "a", false, ids);
	assert.equal((s as any).activeMailbox, "inbox");
	assert.equal(prev.selectedThreadIds.size, 0, "l'etat precedent n'est pas modifie");
});

test("meme fil dans deux dossiers (recherche) : plage correcte", () => {
	const dup = ["a", "b", "a", "c", "d"];
	let s = toggleThreadSelection(undefined, "b", false, dup);
	s = toggleThreadSelection(s, "d", true, dup);
	assert.deepEqual(sel(s), ["a", "b", "c", "d"]);
});

test("appui souris avec Maj : selection de texte native bloquee", () => {
	let prevented = 0;
	preventShiftTextSelection({ shiftKey: true, preventDefault: () => prevented++ });
	assert.equal(prevented, 1);
});

test("appui souris sans Maj : rien n'est bloque (texte selectionnable, glisser possible)", () => {
	let prevented = 0;
	preventShiftTextSelection({ shiftKey: false, preventDefault: () => prevented++ });
	assert.equal(prevented, 0);
});

// Chaque composant de ligne branche preventShiftTextSelection sur son <li>.
for (const rel of ["components/mailbox/default/webmail-list-item.tsx", "components/k/thread-row.tsx"]) {
	test(`la ligne ${rel} ne surligne pas le texte au Maj+clic`, () => {
		const src = readFileSync(join(__dirname, "..", rel), "utf8");
		const li = src.search(/<li\s/);
		assert.ok(li >= 0, "aucun <li> dans le composant");
		assert.match(src.slice(li, li + 600), /onMouseDown=\{preventShiftTextSelection\}/, "onMouseDown={preventShiftTextSelection} absent du <li>");
	});
}

// Mode selection (Samuel le 01/12/2026) : des qu'un fil est coche, un clic sur la ligne
// coche ou decoche au lieu d'ouvrir (Maj+clic = plage) ; Ctrl/Cmd+clic reste natif.
const base = { selectionActive: false, shiftKey: false, metaKey: false, ctrlKey: false };

test("sans selection : le clic ouvre le fil", () => {
	assert.equal(rowClickAction(base), "open");
});

test("sans selection : Maj+clic ouvre aussi le fil (comme aujourd'hui)", () => {
	assert.equal(rowClickAction({ ...base, shiftKey: true }), "open");
});

test("avec selection : le clic coche ou decoche", () => {
	assert.equal(rowClickAction({ ...base, selectionActive: true }), "toggle");
});

test("avec selection : Maj+clic coche la plage (toggle, Maj transmis a toggleThreadSelection)", () => {
	assert.equal(rowClickAction({ ...base, selectionActive: true, shiftKey: true }), "toggle");
});

test("Ctrl+clic et Cmd+clic restent natifs, avec ou sans selection", () => {
	for (const selectionActive of [false, true]) {
		assert.equal(rowClickAction({ ...base, selectionActive, ctrlKey: true }), "native");
		assert.equal(rowClickAction({ ...base, selectionActive, metaKey: true }), "native");
	}
});

test("on decoche le dernier fil : le clic ouvre de nouveau", () => {
	let s = toggleThreadSelection(undefined, "b", false, ids);
	assert.equal(rowClickAction({ ...base, selectionActive: s.selectedThreadIds.size > 0 }), "toggle");
	s = toggleThreadSelection(s, "b", false, ids);
	assert.equal(rowClickAction({ ...base, selectionActive: s.selectedThreadIds.size > 0 }), "open");
});

// Cablage : chaque ligne decide du clic par rowClickAction, coche en mode selection et ne
// navigue pas (router.push, window.location, openTab, window.open) avant d'avoir regarde
// l'action ; la classique porte le clic sur le <li>, pas sur deux cellules seulement.
for (const rel of ["components/mailbox/default/webmail-list-item.tsx", "components/k/thread-row.tsx"]) {
	test(`la ligne ${rel} decide du clic par rowClickAction et ne navigue pas en mode selection`, () => {
		const src = readFileSync(join(__dirname, "..", rel), "utf8");
		const call = src.indexOf("rowClickAction(");
		assert.ok(call >= 0, "rowClickAction n'est pas appelee");
		assert.match(src, /rowClickAction\(\{[^}]*selectionActive/, "selectionActive non transmis");
		assert.match(src, /=== "toggle"/, "l'action toggle n'est pas traitee");
		const toggle = src.indexOf('=== "toggle"', call);
		const nav = src.slice(call).search(/router\.push|window\.location\.href|openTab\(|window\.open\(/);
		assert.ok(nav > toggle - call, "une navigation precede le traitement de toggle");
		assert.match(src.slice(toggle, toggle + 200), /toggleSelection\(/, "toggle ne coche pas");
		assert.match(src.slice(toggle, toggle + 300), /return;/, "toggle doit quitter avant toute navigation");
	});
}

test("classique : le clic de ligne est sur le <li>, plus sur deux cellules", () => {
	const src = readFileSync(join(__dirname, "../components/mailbox/default/webmail-list-item.tsx"), "utf8");
	const li = src.search(/<li\s/);
	assert.match(src.slice(li, li + 800), /onClick=\{openThread\}/, "onClick={openThread} absent du <li>");
	assert.doesNotMatch(src.slice(li + 800), /onClick=\{openThread\}/, "une cellule porte encore son propre clic");
});

test("classique : l'etoile garde son action (stopPropagation, pas d'ouverture ni de coche)", () => {
	const src = readFileSync(join(__dirname, "../components/mailbox/default/webmail-list-item.tsx"), "utf8");
	const star = src.indexOf('aria-label="Star"');
	assert.ok(star >= 0);
	assert.match(src.slice(star, star + 500), /stopPropagation\(\)/, "l'etoile laisse remonter le clic au <li>");
});

// Cablage : chaque <WebmailListItem ...> et <KThreadRow ...> recoit orderedThreadIds.
const webRoot = join(__dirname, "..");
const walk = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		if (name === "node_modules" || name === ".next" || name === "test") return [];
		const p = join(dir, name);
		return statSync(p).isDirectory() ? walk(p) : p.endsWith(".tsx") ? [p] : [];
	});
const ROWS = ["WebmailListItem", "KThreadRow"];
const usages: { file: string; tag: string; ok: boolean }[] = [];
for (const file of [...walk(join(webRoot, "components")), ...walk(join(webRoot, "app"))]) {
	const src = readFileSync(file, "utf8");
	for (const tag of ROWS) {
		const re = new RegExp(`<${tag}(?![\\w-])`, "g");
		let m: RegExpExecArray | null;
		while ((m = re.exec(src))) {
			const end = src.indexOf("/>", m.index);
			const props = src.slice(m.index, end === -1 ? undefined : end);
			usages.push({ file: relative(webRoot, file), tag, ok: /\borderedThreadIds\s*=/.test(props) });
		}
	}
}

test("au moins une liste de chaque interface est trouvee", () => {
	for (const tag of ROWS) assert.ok(usages.some((u) => u.tag === tag), `aucun <${tag}> trouve`);
});

for (const u of usages) {
	test(`<${u.tag}> recoit orderedThreadIds dans ${u.file}`, () => {
		assert.ok(u.ok, "Maj+clic ne coche qu'une ligne dans cette liste");
	});
}

if (failures) {
	console.log(`\n${failures} echec(s)`);
	process.exit(1);
}
console.log("\ntous les tests passent");
