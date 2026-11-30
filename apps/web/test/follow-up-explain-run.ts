// Reponse attendue (docs/plans/archive-apres-envoi.md, MT38), cote web : explication du prochain cas manque par
// le LLM, prise unique, jugement du motif propose. Orchestration testee avec des dependances factices (aucune
// base, aucun reseau) ; l'action serveur par lecture du source. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-explain-run.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runFollowUpExplain } from "../lib/follow-up-explain-run";

let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${name}\n${(e as Error).stack}`);
	}
}

const WEB = join(__dirname, "..");
const src = (p: string) => readFileSync(join(WEB, p), "utf8");
const code = (p: string) => src(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

type Patch = Record<string, unknown>;
function fakes(o: {
	claim?: { id: string; excerpt: string } | null;
	explain?: { explanation: string; pattern: string | null; lang: "fr" | "en" } | null | "throw";
	learned?: string[];
	falsePositives?: string[];
}) {
	const calls = { explain: 0, finish: [] as { id: string; patch: Patch }[], explainInput: null as any };
	const deps = {
		claim: async () => (o.claim === undefined ? { id: "c1", excerpt: "Tu me dis ça demain ?" } : o.claim),
		learned: async () => o.learned ?? [],
		falsePositives: async () => o.falsePositives ?? [],
		explain: async (input: any) => {
			calls.explain++;
			calls.explainInput = input;
			if (o.explain === "throw") throw new Error("boom");
			return o.explain === undefined ? null : o.explain;
		},
		finish: async (id: string, patch: Patch) => {
			calls.finish.push({ id, patch });
		},
	};
	return { deps, calls };
}

(async () => {
	await test("aucun cas a prendre : none, explain jamais appele", async () => {
		const { deps, calls } = fakes({ claim: null });
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "none" });
		assert.equal(calls.explain, 0);
		assert.equal(calls.finish.length, 0);
	});

	await test("explain rend null : failed", async () => {
		const { deps, calls } = fakes({ explain: null });
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "failed" });
		assert.deepEqual(calls.finish, [{ id: "c1", patch: { llmState: "failed" } }]);
		assert.equal(calls.explain, 1);
	});

	await test("explain leve : failed, aucune exception", async () => {
		const { deps, calls } = fakes({ explain: "throw" });
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "failed" });
		assert.deepEqual(calls.finish, [{ id: "c1", patch: { llmState: "failed" } }]);
		assert.equal(calls.explain, 1);
	});

	await test("motif valide sur l'extrait : active", async () => {
		const { deps, calls } = fakes({
			claim: { id: "c1", excerpt: "Tu me dis ça demain" },
			explain: { explanation: "Il demande une date", pattern: "tu me dis * demain", lang: "fr" },
			learned: ["j'attends * reponse"],
		});
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "active", pattern: "tu me dis * demain" });
		assert.equal(calls.explain, 1);
		assert.deepEqual(calls.explainInput.learned, ["j'attends * reponse"]);
		assert.equal(calls.explainInput.text, "Tu me dis ça demain");
		assert.ok(calls.explainInput.ruleLabels.length > 0, "labels des regles integrees");
		assert.equal(calls.finish.length, 1);
		assert.equal(calls.finish[0].id, "c1");
		assert.deepEqual(calls.finish[0].patch, {
			llmState: "done",
			explanation: "Il demande une date",
			rulePattern: "tu me dis * demain",
			ruleLang: "fr",
			ruleState: "active",
			ruleNote: null,
		});
	});

	await test("motif qui touche un faux positif fourni : review, note negative:", async () => {
		const { deps, calls } = fakes({
			claim: { id: "c1", excerpt: "Tu me dis ça demain" },
			explain: { explanation: "x", pattern: "tu me dis * demain", lang: "fr" },
			falsePositives: ["Si tu me dis ça demain, merci"],
		});
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "review", pattern: "tu me dis * demain" });
		const p = calls.finish[0].patch;
		assert.equal(p.llmState, "done");
		assert.equal(p.ruleState, "review");
		assert.match(String(p.ruleNote), /^negative:/);
	});

	await test("motif qui ne touche pas l'extrait : review, note no-match", async () => {
		const { deps, calls } = fakes({
			claim: { id: "c1", excerpt: "Voici le devis" },
			explain: { explanation: "x", pattern: "tu me dis * demain", lang: "fr" },
		});
		assert.equal((await runFollowUpExplain(deps)).outcome, "review");
		assert.equal(calls.finish[0].patch.ruleNote, "no-match");
	});

	await test("motif qui ne compile pas : explained, rulePattern nul, note syntax", async () => {
		const { deps, calls } = fakes({
			explain: { explanation: "Il demande", pattern: "*", lang: "fr" },
		});
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "explained" });
		const p = calls.finish[0].patch;
		assert.equal(p.llmState, "done");
		assert.equal(p.explanation, "Il demande");
		assert.equal(p.rulePattern, null);
		assert.equal(p.ruleState, "none");
		assert.equal(p.ruleNote, "syntax");
	});

	await test("pas de motif : explained, explication gardee", async () => {
		const { deps, calls } = fakes({ explain: { explanation: "Demande implicite", pattern: null, lang: "en" } });
		assert.deepEqual(await runFollowUpExplain(deps), { outcome: "explained" });
		assert.equal(calls.finish[0].patch.rulePattern, null);
		assert.equal(calls.finish[0].patch.ruleNote, null);
		assert.equal(calls.finish[0].patch.ruleLang, "en");
	});

	await test("finish qui leve : aucune exception ne sort de l'orchestration", async () => {
		const { deps } = fakes({ explain: null });
		deps.finish = async () => {
			throw new Error("db");
		};
		await assert.doesNotReject(runFollowUpExplain(deps));
	});

	// Action serveur : lecture du source.
	const LIB = "lib/follow-up-explain-run.ts";
	const ACTION = "lib/actions/follow-up-explain.ts";

	await test("l'orchestration n'est pas une action serveur", () => {
		assert.ok(!/^"use server"/.test(src(LIB)));
	});

	await test("action serveur : \"use server\", un seul export explainNextFollowUpCase", () => {
		assert.match(src(ACTION), /^"use server";/);
		const s = code(ACTION);
		assert.match(s, /export async function explainNextFollowUpCase\(/);
		assert.equal((s.match(/^export /gm) ?? []).length, 1, "fichier \"use server\" : un seul export");
	});

	await test("action : retour avant claim quand l'utilisateur ou la cle manque", () => {
		const s = code(ACTION);
		assert.match(s, /ANTHROPIC_API_KEY\?\.trim\(\)/);
		assert.match(s, /outcome: "none"/);
		const guard = s.indexOf('outcome: "none"');
		assert.ok(guard >= 0 && guard < s.indexOf("for update skip locked"), "retour avant la prise");
		assert.ok(guard < s.indexOf("runFollowUpExplain("), "retour avant l'orchestration");
	});

	await test("action : prise unique par update ... for update skip locked, sous RLS", () => {
		const s = code(ACTION);
		assert.match(s, /rlsClient\(\)/);
		assert.match(s, /llm_state = 'running'/);
		assert.match(s, /llm_claimed_at = now\(\)/);
		assert.match(s, /kind = 'missed'/);
		assert.match(s, /llm_state = 'todo'/);
		assert.match(s, /order by created_at/);
		assert.match(s, /limit 1\s+for update skip locked/);
		assert.match(s, /returning id, excerpt/);
	});

	await test("action : jamais de retour vers todo, aucun nouvel essai", () => {
		const s = code(ACTION);
		assert.ok(!/\bset\s+llm_state = 'todo'|llm_state = 'todo',/.test(s), "aucun passage vers todo");
		assert.ok(!/\b(for|while)\s*\(/.test(s), "aucune boucle");
		assert.equal((s.match(/explainFollowUpMiss\(/g) ?? []).length, 1, "un seul appel du LLM");
		assert.match(s, /llm_state = 'running'/);
		assert.match(s, /where id = [^`]*and llm_state = 'running'/, "finish garde running");
	});

	await test("action : learned par db apres context(), faux positifs sous RLS, minuterie du plan", () => {
		const s = code(ACTION);
		assert.match(s, /await context\(\)/);
		assert.match(s, /ruleState, "active"|rule_state = 'active'/);
		assert.match(s, /followUpCases\.kind, "false-positive"/);
		assert.match(s, /limit\(50\)/);
		assert.match(s, /timeoutMs: FOLLOW_UP_LLM_TIMEOUT_MS/);
		assert.match(s, /catch/);
	});

	if (failed) {
		console.error(`${failed} test(s) en echec`);
		process.exit(1);
	}
})();
