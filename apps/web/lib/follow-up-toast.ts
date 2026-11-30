// SS2i : quand annoncer une relance posee d'apres le pouls (kInboxPulse.followUp), sans dependance serveur
// pour rester testable. La detection est asynchrone (docs/plans/archive-apres-envoi.md partie 9) : aucun toast
// possible a l'envoi, le pouls le porte au plus 20 s apres la pose.
//  - prevKey `undefined` : premier pouls de la page, on ne rejoue pas une relance posee avant l'ouverture ;
//  - prevKey `null` : le pouls precedent n'avait aucune relance recente ;
//  - cle inchangee : deja annoncee.
// Annonce du resultat de l'apprentissage declenche par le clic « Reponse attendue ? » (MT38/MT39, explainNextFollowUpCase) :
// regle apprise, ou cas range dans les reglages. Un echec ou l'absence de cas reste silencieux.
export function followUpLearnToast(o: { outcome: string; pattern?: string }): { en: string; fr: string } | null {
	if (o.outcome === "active") {
		return {
			en: `Rule learned: "${o.pattern ?? ""}". This kind of request will be detected next time.`,
			fr: `Règle apprise : « ${o.pattern ?? ""} ». Ce type de demande sera détecté la prochaine fois.`,
		};
	}
	if (o.outcome === "review" || o.outcome === "explained") {
		return {
			en: "Undetected request saved under Settings, Compose, Undetected cases.",
			fr: "Demande non détectée enregistrée dans Paramètres, Rédaction, Cas non détectés.",
		};
	}
	return null;
}

export function followUpToastDue(prevKey: string | null | undefined, next: { key: string } | null): boolean {
	if (!next) return false;
	if (prevKey === undefined) return false;
	return next.key !== prevKey;
}
