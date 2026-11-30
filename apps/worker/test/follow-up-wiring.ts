// Relance sans reponse (docs/plans/archive-apres-envoi.md, sections 11, 17 et 20, MT21 et MT34) : branchement
// de followUpAfterSend dans le step « follow-up » d'envoi (send-mail.ts) et du tick de relance dans le
// common-worker, verifies sur les sources. Aucun job de detection (la detection est pure et synchrone) ; la
// panne de la relance ne fait jamais echouer ni rejouer l'envoi (step isole). Aucune base.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/follow-up-wiring.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let failures = 0;
const test = (label: string, fn: () => void) => {
	try {
		fn();
		console.log(`ok    ${label}`);
	} catch (err: any) {
		failures++;
		console.error(`FAIL  ${label}\n      ${String(err?.message ?? err)}`);
	}
};

const send = readFileSync(join(__dirname, "../server/plugins/send-mail.ts"), "utf8");
const common = readFileSync(join(__dirname, "../server/plugins/common-worker.ts"), "utf8");

// Corps du case `name` de common-worker.ts : de `case "name": {` au `case` ou `default` suivant.
function caseBody(name: string): string {
	const start = common.indexOf(`case "${name}": {`);
	assert.ok(start >= 0, `case ${name} absent`);
	const rest = common.slice(start + 1);
	const next = rest.search(/\n\t\t\t\t(case "|default:)/);
	return next < 0 ? rest : rest.slice(0, next);
}

// Appel upsertJobScheduler dont l'id est `id`, jusqu'au `);` de fin.
function schedulerCall(id: string): string {
	const start = common.indexOf(`"${id}"`);
	assert.ok(start >= 0, `scheduler ${id} absent`);
	const end = common.indexOf("\n\t);", start);
	return common.slice(start, end);
}

// Corps du step `label` de send-mail.ts : de `step("label"` au `await step(` ou `const draftMessageId` suivant.
function stepBody(label: string): string {
	const start = send.indexOf(`step("${label}"`);
	assert.ok(start >= 0, `step ${label} absent`);
	const rest = send.slice(start + 1);
	const next = rest.search(/\n\t*(await step\(|\/\/ ss2i : un envoi parti|const draftMessageId)/);
	return next < 0 ? rest : rest.slice(0, next);
}

test("step follow-up apres step archive et avant le nettoyage du brouillon", () => {
	const archive = send.indexOf(`step("archive"`);
	const followUp = send.indexOf(`step("follow-up"`);
	const draft = send.indexOf("const draftMessageId = row.payload?.draftMessageId");
	assert.ok(archive >= 0 && followUp > archive, "follow-up doit suivre archive");
	assert.ok(draft > followUp, "follow-up doit preceder draftMessageId");
});

test("archiveAfterSend reste appele dans step archive, son resultat range dans archived", () => {
	const body = stepBody("archive");
	assert.match(body, /archiveAfterSend\(\{ row, messageRowId \}/);
	assert.match(send, /let archived = false;/);
	assert.match(body, /archived = \(await archiveAfterSend\(.*\)\) === "queued"/);
	assert.ok(send.indexOf("let archived = false;") < send.indexOf(`step("archive"`), "archived declare avant le step");
});

test("step follow-up appelle followUpAfterSend avec archived, sans job ni cle", () => {
	const body = stepBody("follow-up");
	assert.match(body, /followUpAfterSend\(\{ row, messageRowId, archived \}\)/);
	assert.doesNotMatch(body, /enqueue|commonWorkerQueue|ANTHROPIC/);
	assert.match(send, /import \{ followUpAfterSend \} from "\.\.\/\.\.\/lib\/follow-up-arm"/);
});

test("le step follow-up passe par step (erreur journalisee, jamais relancee)", () => {
	assert.match(send, /await step\("follow-up", async \(\) => \{/);
	assert.match(send, /const step = async \(label: string, fn: \(\) => Promise<unknown>\) => \{\s*try \{[\s\S]*?catch \(err: any\) \{\s*console\.error/);
});

test("common-worker : case mail:followup-tick calque sur mail:expire-tick", () => {
	const body = caseBody("mail:followup-tick");
	assert.match(body, /runFollowUpTick\(/);
	assert.match(common, /import \{ runFollowUpTick \} from "\.\.\/\.\.\/lib\/mail-follow-up"/);
	assert.match(body, /const \{ smtpQueue \} = await getRedis\(\)/);
	assert.match(body, /now: new Date\(\)/);
	assert.match(body, /enqueue: \(name, data, opts\) => smtpQueue\.add\(name, data, opts\)/);
	assert.match(body, /return \{ success: true, \.\.\.res \}/);
});

test("followup-tick-scheduler : mail:followup-tick toutes les 15 min, attempts 1", () => {
	const call = schedulerCall("followup-tick-scheduler");
	assert.match(call, /every: 15 \* 60 \* 1000/);
	assert.match(call, /"mail:followup-tick"/);
	assert.match(call, /attempts: 1/);
	assert.match(call, /removeOnComplete: true/);
	assert.match(call, /removeOnFail: false/);
	assert.match(call, /override: true/);
});

test("aucun job de detection : ni case, ni import, ni file", () => {
	assert.doesNotMatch(common, /followup-detect|runFollowUpDetect/);
	assert.doesNotMatch(send, /followup-detect|runFollowUpDetect/);
});

test("les ticks existants restent inchanges", () => {
	assert.match(caseBody("mail:expire-tick"), /runExpiryTick\(/);
	assert.match(caseBody("mail:cleanup-tick"), /runCleanupTick\(/);
	assert.match(schedulerCall("expire-tick-scheduler"), /"mail:expire-tick"/);
	assert.match(schedulerCall("cleanup-tick-scheduler"), /"mail:cleanup-tick"/);
});

// MT34 : l'objet rendered (fige sur la ligne a l'acceptation) porte l'etat force du bouton « Reponse
// attendue ? » et le texte redige, que followUpAfterSend relit.
function renderedBody(): string {
	const start = send.indexOf("rendered: {");
	assert.ok(start >= 0, "objet rendered absent");
	const end = send.indexOf("\n\t\t\t},", start);
	assert.ok(end > start, "fin de l'objet rendered introuvable");
	return send.slice(start, end);
}

test("rendered : followUpForce suit autoMail, passe par parseFollowUpForce", () => {
	const body = renderedBody();
	assert.match(body, /autoMail,\n(\t+\/\/[^\n]*\n)*\t+followUpForce: parseFollowUpForce\(decodedForm\.followUpForce\),/);
	assert.match(send, /import \{[^}]*\bparseFollowUpForce\b[^}]*\} from "@common"/);
});

test("rendered : followUpText = texte redige coupe a FOLLOW_UP_TEXT_MAX", () => {
	const body = renderedBody();
	assert.match(body, /followUpText: String\(data\.text \?\? ""\)\.slice\(0, FOLLOW_UP_TEXT_MAX\),/);
	assert.match(send, /import \{[^}]*\bFOLLOW_UP_TEXT_MAX\b[^}]*\} from "@common"/);
});

test("rendered : aucune autre cle de relance (ni job, ni cle d'API)", () => {
	const keys = [...renderedBody().matchAll(/\n\t+(followUp\w*):/g)].map((m) => m[1]);
	assert.deepEqual(keys, ["followUpForce", "followUpText"]);
});

if (failures) {
	console.error(`${failures} echec(s)`);
	process.exit(1);
}
console.log("tout passe");
