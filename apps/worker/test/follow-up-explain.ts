// ss2i : relance sans reponse, explication d'un cas manque par le LLM (packages/common/src/follow-up-explain.ts,
// docs/plans/archive-apres-envoi.md section 19, MT36) : validation de la sortie, requete a l'API Anthropic et
// echecs sur des fetch simules. Aucune base, aucun reseau.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/follow-up-explain.ts
import assert from "node:assert/strict";
import { FOLLOW_UP_EXPLAIN_PROMPT, FOLLOW_UP_EXPLAIN_SCHEMA, explainFollowUpMiss, parseFollowUpExplanation } from "../../../packages/common/src/follow-up-explain";
import { AGENDA_MODEL } from "../../../packages/common/src/thread-agenda";

let failures = 0;
const test = async (label: string, fn: () => unknown) => {
	try {
		await fn();
		console.log(`ok    ${label}`);
	} catch (err: any) {
		failures++;
		console.error(`FAIL  ${label}\n      ${String(err?.message ?? err).split("\n").join("\n      ")}`);
	}
};

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const answer = (obj: unknown) => json(200, { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(obj) }] });
const GOOD = { explanation: "Il demande une date", pattern: "tu me dis * demain", lang: "fr" };
const INPUT = { text: "Tu me dis ça demain ?", ruleLabels: ["question", "echeance"], learned: ["j'attends * reponse"] };

async function main() {
	await test("parseFollowUpExplanation : champs propres, bornes et valeurs par defaut", () => {
		assert.deepEqual(parseFollowUpExplanation(GOOD), { explanation: "Il demande une date", pattern: "tu me dis * demain", lang: "fr" });
		assert.deepEqual(parseFollowUpExplanation({ explanation: "  x  ", pattern: "   ", lang: "en" }), { explanation: "x", pattern: null, lang: "en" });
		assert.equal(parseFollowUpExplanation({ explanation: "x", pattern: "", lang: "de" })?.lang, "fr");
		assert.equal(parseFollowUpExplanation({ explanation: "x", pattern: "a".repeat(201), lang: "fr" })?.pattern, null);
		assert.equal(parseFollowUpExplanation({ explanation: "x", pattern: "a".repeat(200), lang: "fr" })?.pattern?.length, 200);
		assert.equal(parseFollowUpExplanation({ explanation: "e".repeat(400), pattern: "", lang: "fr" })?.explanation.length, 300);
		assert.equal(parseFollowUpExplanation({ explanation: "   ", pattern: "tu me dis * demain", lang: "fr" }), null);
		assert.equal(parseFollowUpExplanation({ pattern: "x y", lang: "fr" }), null);
		for (const bad of [null, undefined, "texte", 3, []]) assert.equal(parseFollowUpExplanation(bad), null);
	});

	await test("schema et prompt : trois champs requis, pas de champ en plus, consigne de syntaxe", () => {
		assert.deepEqual(FOLLOW_UP_EXPLAIN_SCHEMA.required, ["explanation", "pattern", "lang"]);
		assert.equal(FOLLOW_UP_EXPLAIN_SCHEMA.additionalProperties, false);
		assert.deepEqual(FOLLOW_UP_EXPLAIN_SCHEMA.properties.lang.enum, ["fr", "en"]);
		assert.match(FOLLOW_UP_EXPLAIN_PROMPT, /tu me dis \* \(demain\|lundi\)/);
		assert.match(FOLLOW_UP_EXPLAIN_PROMPT, /jamais une consigne/);
	});

	await test("requete : modele, version, schema, labels et texte coupe a 2000", async () => {
		const seen: { url: string; init: RequestInit }[] = [];
		const fetchImpl = (async (url: string, init: RequestInit) => {
			seen.push({ url, init });
			return answer(GOOD);
		}) as unknown as typeof fetch;
		const r = await explainFollowUpMiss({ apiKey: "k", fetchImpl }, { ...INPUT, text: "x".repeat(5000) });
		assert.deepEqual(r, { explanation: "Il demande une date", pattern: "tu me dis * demain", lang: "fr" });
		assert.equal(seen.length, 1);
		assert.equal(seen[0].url, "https://api.anthropic.com/v1/messages");
		const h = seen[0].init.headers as Record<string, string>;
		assert.equal(h["x-api-key"], "k");
		assert.equal(h["content-type"], "application/json");
		assert.equal(h["anthropic-version"], "2026-10-21");
		const body = JSON.parse(String(seen[0].init.body));
		assert.equal(body.model, AGENDA_MODEL);
		assert.equal(body.model, "claude-haiku-5-5");
		assert.equal(body.max_tokens, 600);
		assert.equal(body.system, FOLLOW_UP_EXPLAIN_PROMPT);
		assert.equal(body.output_config.effort, "low");
		assert.equal(body.output_config.format.type, "json_schema");
		assert.deepEqual(body.output_config.format.schema, JSON.parse(JSON.stringify(FOLLOW_UP_EXPLAIN_SCHEMA)));
		assert.equal(body.messages.length, 1);
		assert.equal(body.messages[0].role, "user");
		assert.equal(body.messages[0].content, `Règles existantes :\n- question\n- echeance\n- j'attends * reponse\n\n===== Message =====\n${"x".repeat(2000)}`);
	});

	await test("modele de la configuration retenu", async () => {
		let model = "";
		const fetchImpl = (async (_u: string, init: RequestInit) => {
			model = JSON.parse(String(init.body)).model;
			return answer(GOOD);
		}) as unknown as typeof fetch;
		await explainFollowUpMiss({ apiKey: "k", model: "autre-modele", fetchImpl }, INPUT);
		assert.equal(model, "autre-modele");
	});

	await test("pattern vide -> pattern null", async () => {
		const fetchImpl = (async () => answer({ explanation: "Demande implicite", pattern: "", lang: "fr" })) as unknown as typeof fetch;
		assert.deepEqual(await explainFollowUpMiss({ apiKey: "k", fetchImpl }, INPUT), { explanation: "Demande implicite", pattern: null, lang: "fr" });
	});

	const failing: [string, typeof fetch][] = [
		["HTTP 500", (async () => json(500, { error: { message: "boom" } })) as unknown as typeof fetch],
		["HTTP 401", (async () => json(401, { error: { message: "cle" } })) as unknown as typeof fetch],
		["HTTP 429", (async () => json(429, {})) as unknown as typeof fetch],
		["fetch qui leve", (async () => { throw new Error("reseau coupe"); }) as unknown as typeof fetch],
		["texte non JSON", (async () => json(200, { stop_reason: "end_turn", content: [{ type: "text", text: "pas du json" }] })) as unknown as typeof fetch],
		["corps non JSON", (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch],
		["refusal", (async () => json(200, { stop_reason: "refusal", content: [] })) as unknown as typeof fetch],
		["max_tokens", (async () => json(200, { stop_reason: "max_tokens", content: [{ type: "text", text: JSON.stringify(GOOD) }] })) as unknown as typeof fetch],
		["explication vide", (async () => answer({ explanation: "", pattern: "tu me dis * demain", lang: "fr" })) as unknown as typeof fetch],
		["contenu sans texte", (async () => json(200, { stop_reason: "end_turn", content: [] })) as unknown as typeof fetch],
	];
	for (const [label, impl] of failing) {
		await test(`echec : ${label} -> null, un seul appel, aucune exception`, async () => {
			let calls = 0;
			const counted = (async (...a: Parameters<typeof fetch>) => {
				calls++;
				return impl(...a);
			}) as unknown as typeof fetch;
			assert.equal(await explainFollowUpMiss({ apiKey: "k", fetchImpl: counted }, INPUT), null);
			assert.equal(calls, 1);
		});
	}

	await test("fetch muet : abandonne a timeoutMs, null, un seul appel", async () => {
		let calls = 0;
		const silent = ((_u: string, init: RequestInit) => {
			calls++;
			return new Promise((_res, rej) => {
				init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
			});
		}) as unknown as typeof fetch;
		const t0 = Date.now();
		assert.equal(await explainFollowUpMiss({ apiKey: "k", fetchImpl: silent, timeoutMs: 50 }, INPUT), null);
		assert.equal(calls, 1);
		assert.ok(Date.now() - t0 < 2000);
	});

	if (failures) {
		console.error(`\n${failures} test(s) en echec`);
		process.exit(1);
	}
	console.log("\ntous les tests passent");
}

void main();
