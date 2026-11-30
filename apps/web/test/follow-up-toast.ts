// Relance sans reponse (docs/plans/archive-apres-envoi.md, MT27) : la detection est asynchrone, le toast
// « relance posee » est porte par le pouls (kInboxPulse.followUp), au plus 20 s apres la pose. Une cle
// nouvelle (relance, date d'envoi) declenche un toast ; le premier pouls d'une page ne rejoue jamais une relance
// posee avant l'ouverture.
// Lancement : docker compose -f compose.tools.yml exec -T node scripts/test.sh web apps/web/test/follow-up-toast.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { followUpLearnToast, followUpToastDue } from "../lib/follow-up-toast";

assert.equal(followUpToastDue(undefined, { key: "a" }), false, "premier pouls de la page : rien");
assert.equal(followUpToastDue(null, { key: "a" }), true, "aucune relance puis une relance");
assert.equal(followUpToastDue("a", { key: "a" }), false, "cle inchangee");
assert.equal(followUpToastDue("a", { key: "b" }), true, "autre relance");
assert.equal(followUpToastDue("a", null), false, "relance disparue");
assert.equal(followUpToastDue(undefined, null), false);
assert.equal(followUpToastDue(null, null), false);

// MT39 : annonce de ce que le clic « Reponse attendue ? » a donne (apprentissage asynchrone).
assert.deepEqual(followUpLearnToast({ outcome: "active", pattern: "tu me dis * demain" }), {
	en: 'Rule learned: "tu me dis * demain". This kind of request will be detected next time.',
	fr: "Règle apprise : « tu me dis * demain ». Ce type de demande sera détecté la prochaine fois.",
});
const saved = {
	en: "Undetected request saved under Settings, Compose, Undetected cases.",
	fr: "Demande non détectée enregistrée dans Paramètres, Rédaction, Cas non détectés.",
};
assert.deepEqual(followUpLearnToast({ outcome: "review", pattern: "x" }), saved);
assert.deepEqual(followUpLearnToast({ outcome: "explained" }), saved);
assert.equal(followUpLearnToast({ outcome: "failed" }), null, "echec silencieux");
assert.equal(followUpLearnToast({ outcome: "none" }), null);
assert.equal(followUpLearnToast({ outcome: "autre" }), null);

const root = join(__dirname, "..");
const pulse = readFileSync(join(root, "lib/actions/k-pulse.ts"), "utf8");
assert.match(pulse, /followUp: \{ key: string; dueAt: string; subject: string \| null \} \| null/);
assert.match(pulse, /from thread_followups/);
assert.match(pulse, /state = 'pending'/);
assert.match(pulse, /interval '2 minutes'/);
assert.match(pulse, /due_source <> 'user'/);
assert.match(pulse, /sent_at/);
assert.match(pulse, /followUpCaseTodo: boolean/);
assert.match(pulse, /llm_state = 'todo'/);
assert.match(pulse, /ANTHROPIC_API_KEY/);

const notifier = readFileSync(join(root, "components/k/new-mail-notifier.tsx"), "utf8");
assert.match(notifier, /followUpToastDue\(/);
assert.match(notifier, /Fil archivé, relance le/);
assert.match(notifier, /Conversation archived, follow-up on/);
assert.match(notifier, /followUpDayLabel\(/);
assert.match(notifier, /followUpCaseTodo/);
assert.match(notifier, /explainNextFollowUpCase\(/);
assert.match(notifier, /followUpLearnToast\(/);
assert.match(notifier, /explaining\.current/, "garde d'appel en cours par onglet");
assert.match(notifier, /finally/);

console.log("follow-up-toast : ok");
