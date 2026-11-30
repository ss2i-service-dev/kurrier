// Reponse attendue (docs/plans/archive-apres-envoi.md, MT37), cote web : configuration de l'editeur, liste des
// cas de l'utilisateur, regles apprises du workspace. Test par lecture du source, aucune base, aucun reseau.
// Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-cases.ts
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compileLearnedRule } from "../../../packages/common/src/follow-up-learn";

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
const src = (p: string) => readFileSync(join(WEB, p), "utf8");
const code = (p: string) => src(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const FILE = "lib/actions/follow-up-cases.ts";

// Corps d'une fonction exportee, jusqu'au prochain export ou type de premier niveau.
function body(s: string, name: string) {
	const at = s.indexOf(`export async function ${name}`);
	assert.ok(at >= 0, `${name} introuvable`);
	const next = s.slice(at + 10).search(/\n(export|type) /);
	return s.slice(at, next < 0 ? undefined : at + 10 + next);
}

const NAMES = [
	"followUpComposeConfig",
	"listFollowUpCases",
	"listLearnedFollowUpRules",
	"activateFollowUpRule",
	"deactivateFollowUpRule",
	"deleteFollowUpCase",
];

test("action serveur : \"use server\" en tete", () => {
	assert.match(src(FILE), /^"use server";/);
});

test("les six exports existent, et seulement eux", () => {
	const s = code(FILE);
	for (const n of NAMES) assert.match(s, new RegExp(`export async function ${n}\\(`), n);
	assert.equal((s.match(/^export /gm) ?? []).length, NAMES.length, "aucun autre export (fichier \"use server\")");
});

test("context() copie de rfc-style.ts : utilisateur, workspace, appartenance", () => {
	const s = code(FILE);
	assert.match(s, /async function context\(\)/);
	assert.match(s, /isSignedIn\(\)/);
	assert.match(s, /getWorkspaceId\(\)/);
	assert.match(s, /workspaceMembers/);
});

test("lectures par db : passent par context() et ne lisent jamais l'extrait ni l'explication", () => {
	const s = code(FILE);
	for (const n of ["followUpComposeConfig", "listLearnedFollowUpRules"]) {
		const b = body(s, n);
		assert.match(b, /await context\(\)/, `${n} : context()`);
		assert.match(b, /\bdb\b/, `${n} : connexion db`);
		assert.ok(!/excerpt|explanation/.test(b), `${n} : ni excerpt ni explanation`);
		assert.match(b, /ruleState, "active"|rule_state = 'active'/, `${n} : regles actives seulement`);
		assert.match(b, /workspaceId/, `${n} : filtre du workspace`);
	}
	assert.match(body(s, "followUpComposeConfig"), /limit\(200\)/, "200 regles au plus");
	assert.ok(!/rlsClient/.test(body(s, "listLearnedFollowUpRules")), "pas de RLS : le propre de la lecture du workspace");
});

test("followUpComposeConfig : enabled, llm, rules, repli sur tout echec", () => {
	const b = body(code(FILE), "followUpComposeConfig");
	assert.match(b, /archiveOnSendEnabled\(/);
	assert.match(b, /followUpOnSendEnabled\(\)/);
	assert.match(b, /ANTHROPIC_API_KEY\?\.trim\(\)/);
	assert.match(b, /rulePattern/);
	assert.match(b, /ruleLang/);
	assert.match(b, /catch[\s\S]*enabled: false, llm: false, rules: \[\]/);
});

test("followUpComposeConfig : regles les plus recentes d'abord, 200 au plus, comme activeLearnedRules du worker", () => {
	const b = body(code(FILE), "followUpComposeConfig");
	assert.match(b, /\.orderBy\(desc\(followUpCases\.createdAt\)\)\s*\.limit\(200\)/);
	// Le worker, quand il est la : l'image web (Dockerfile.web) ne copie que packages et apps/web.
	const workerFile = join(WEB, "../worker/lib/follow-up-cases.ts");
	if (!existsSync(workerFile)) return;
	const worker = readFileSync(workerFile, "utf8");
	assert.match(worker, /const LEARNED_RULES_MAX = 200;/);
	assert.match(worker, /order by created_at desc limit \$\{LEARNED_RULES_MAX\}/);
});

test("listFollowUpCases : sous RLS, 100 plus recents, extrait coupe a 200", () => {
	const b = body(code(FILE), "listFollowUpCases");
	assert.match(b, /rlsClient\(\)/);
	assert.match(b, /limit\(100\)/);
	assert.match(b, /desc\(/);
	assert.match(b, /left\(\$\{followUpCases\.excerpt\}, 200\)|substring\(\$\{followUpCases\.excerpt\}[^)]*200/);
	for (const c of ["builtinReason", "llmState", "explanation", "rulePattern", "ruleLang", "ruleState", "ruleNote", "createdAt"]) {
		assert.ok(b.includes(c), c);
	}
});

test("listLearnedFollowUpRules : id, pattern, lang, createdAt, mine", () => {
	const b = body(code(FILE), "listLearnedFollowUpRules");
	for (const c of ["id", "pattern", "lang", "createdAt", "mine"]) assert.match(b, new RegExp(`\\b${c}\\b`), c);
	assert.match(b, /ownerId/, "mine vient du proprietaire du cas");
});

test("activateFollowUpRule : sous RLS, compile le motif, 'review' vers 'active'", () => {
	const b = body(code(FILE), "activateFollowUpRule");
	assert.match(b, /rlsClient\(\)/);
	assert.match(b, /compileLearnedRule\(/);
	assert.match(b, /ok: false, error/);
	assert.match(b, /rule_state = 'active'/);
	assert.match(b, /rule_note = null/);
	assert.match(b, /rule_state = 'review'/);
	assert.ok(b.indexOf("compileLearnedRule(") < b.indexOf("rule_state = 'active'"), "compilation avant l'ecriture");
});

test("deactivateFollowUpRule : par db, filtre workspace_id, 'active' vers 'review' note 'disabled'", () => {
	const b = body(code(FILE), "deactivateFollowUpRule");
	assert.match(b, /await context\(\)/);
	assert.match(b, /workspace_id = \$\{ctx\.workspaceId\}/);
	assert.match(b, /rule_state = 'review'/);
	assert.match(b, /rule_note = 'disabled'/);
	assert.match(b, /rule_state = 'active'/);
	assert.ok(!/rlsClient/.test(b), "la RLS proprietaire exclurait les collegues");
});

test("deleteFollowUpCase : sous RLS, delete", () => {
	const b = body(code(FILE), "deleteFollowUpCase");
	assert.match(b, /rlsClient\(\)/);
	assert.match(b, /delete from follow_up_cases/);
});

test("jamais d'insert sur follow_up_cases, jamais de revalidatePath", () => {
	const s = code(FILE);
	assert.ok(!/insert\s+into\s+follow_up_cases|\.insert\(\s*followUpCases/i.test(s), "pas d'insert");
	assert.ok(!/revalidatePath/.test(s));
});

test("les ecritures rendent { ok, error? } et ne laissent sortir aucune exception", () => {
	const s = code(FILE);
	for (const n of ["activateFollowUpRule", "deactivateFollowUpRule", "deleteFollowUpCase"]) {
		const b = body(s, n);
		assert.match(b, /Promise<\{ ok: boolean; error\?: string \}>/, `${n} : type de retour`);
		assert.match(b, /catch/, `${n} : try/catch`);
	}
});

test("un motif a compiler : l'activation refuse ce que compileLearnedRule refuse", () => {
	assert.ok(compileLearnedRule("tu me dis * demain"));
	assert.equal(compileLearnedRule("*"), null);
});

// MT41 : liste « Cas non detectes » et regles apprises dans les reglages (lecture des sources).
const LIST = "components/mailbox/settings/settings-follow-up-cases.tsx";
const PAGE = "app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/settings/page.tsx";

test("liste des cas : composant client, actions du serveur, router.refresh() en succes", () => {
	const s = code(LIST);
	assert.match(s, /^"use client";/);
	for (const n of ["activateFollowUpRule", "deactivateFollowUpRule", "deleteFollowUpCase"]) {
		assert.match(s, new RegExp(`import \\{[^}]*\\b${n}\\b[^}]*\\} from "@/lib/actions/follow-up-cases"`), n);
	}
	assert.match(s, /router\.refresh\(\)/);
	assert.match(s, /followUpDayLabel/, "date JJ/MM");
});

test("liste des cas : libelles francais du plan", () => {
	const s = src(LIST);
	for (const t of [
		"Cas non détectés",
		"Messages où vous avez corrigé le bouton « Réponse attendue ? ».",
		"Demande manquée",
		"Faux positif : ",
		"Règle active",
		"À revoir",
		"ne déclenche pas sur ce message",
		"déclenche aussi sur : ",
		"désactivée",
		"désactivée après un faux positif",
		"Analyse en attente",
		"Analyse indisponible",
		"Activer",
		"Supprimer",
		"Règles apprises du workspace",
		"Désactiver",
		"Aucun cas pour l'instant.",
	]) {
		assert.ok(s.includes(t), t);
	}
	for (const t of ["Undetected cases", "Missed request", "False positive: ", "Active rule", "To review", "Analysis pending", "Analysis unavailable", "Activate", "Delete", "Learned rules of the workspace", "Disable", "No case yet."]) {
		assert.ok(s.includes(t), t);
	}
});

test("liste des cas : Activer seulement pour l'etat 'review', motif en police a chasse fixe", () => {
	const s = code(LIST);
	assert.match(s, /ruleState === "review"/);
	assert.match(s, /font-mono/);
	assert.match(s, /llmState === "todo" \|\| [\w.]*llmState === "running"|"todo", "running"/);
	assert.match(s, /llmState === "failed"/);
});

test("liste des cas : chaque action a son etat en cours, try/catch/finally et toast d'echec", () => {
	const s = code(LIST);
	assert.match(s, /try \{/);
	assert.match(s, /catch/);
	assert.match(s, /finally/);
	assert.match(s, /toast\.error\(/);
	assert.match(s, /loading=\{/, "etat en cours visible sur le bouton");
});

test("liste des cas : la note d'une regle a revoir est traduite", () => {
	const s = code(LIST);
	for (const n of ["no-match", "negative:", "disabled", "false-positive"]) assert.ok(s.includes(n), n);
});

test("erreurs : des codes cote serveur, traduits par k() cote liste, jamais un code anglais brut", () => {
	const s = code(FILE);
	for (const t of ["Not authenticated", "Invalid pattern", "Rule not pending review", "Rule not active", "Case not found", '"Failed"'])
		assert.ok(!s.includes(t), `${t} : texte anglais rendu par le serveur`);
	for (const c of ["auth", "invalid", "not-review", "not-active", "not-found", "failed"]) assert.ok(s.includes(`error: "${c}"`), c);
	const l = code(LIST);
	assert.ok(!/\$\{r\.error\}/.test(l), "le code n'est pas concatene au toast");
	for (const c of ["auth", "invalid", "not-review", "not-active", "not-found"]) assert.ok(l.includes(`"${c}"`), c);
	for (const t of ["La règle n'est plus à revoir.", "This rule is no longer pending review.", "Le motif de la règle est invalide."])
		assert.ok(l.includes(t), t);
});

test("page des reglages : lit les cas et les regles, rend le composant sous SettingsComposeStyle", () => {
	const s = code(PAGE);
	assert.match(s, /listFollowUpCases\(\)/);
	assert.match(s, /listLearnedFollowUpRules\(\)/);
	assert.match(s, /<SettingsFollowUpCases cases=\{[^}]+\} rules=\{[^}]+\} \/>/);
	assert.ok(s.indexOf("<SettingsComposeStyle") < s.indexOf("<SettingsFollowUpCases"), "sous SettingsComposeStyle");
	assert.match(s, /<SettingsComposeStyle[^>]*followUpOnSend=\{followUpOnSend\}/, "le Switch de MT24 reste en place");
});

if (failed) {
	console.error(`${failed} test(s) en echec`);
	process.exit(1);
}
