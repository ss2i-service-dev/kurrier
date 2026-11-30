// Reponse attendue (docs/plans/archive-apres-envoi.md, MT37), cote web : configuration de l'editeur, liste des
// cas de l'utilisateur, regles apprises du workspace. Test par lecture du source, aucune base, aucun reseau.
// Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-cases.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

if (failed) {
	console.error(`${failed} test(s) en echec`);
	process.exit(1);
}
