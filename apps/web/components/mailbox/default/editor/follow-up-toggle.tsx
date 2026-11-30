"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button, Tooltip } from "@mantine/core";
import { Check, Pin, X as IconX } from "lucide-react";
import { useK } from "@/components/k/ui-context";
import { followUpComposeConfig } from "@/lib/actions/follow-up-cases";
import { detectFollowUp } from "@common/follow-up-detect";
import { FOLLOW_UP_TEXT_MAX, type FollowUpForce, type LearnedFollowUpRule } from "@common/follow-up-learn";
import type { FollowUpVerdict } from "@common/follow-up";
import { followUpToggleView, nextFollowUpForce } from "@/lib/follow-up-toggle";

// Bouton « Reponse attendue ? » (docs/plans/archive-apres-envoi.md, partie 18) : vert quand la detection attend une
// reponse, rouge sinon ; un clic force l'etat contraire et le fige pour ce brouillon (champ followUpForce, lu par
// readForm puis juge par le worker). Le verdict vient du meme detectFollowUp que le worker, sur le meme texte (le
// champ `text`, 4000 caracteres au plus) : le bouton ne dit pas rouge quand le worker arme.

type Config = { enabled: boolean; llm: boolean; rules: LearnedFollowUpRule[] };

const CONFIG_TTL_MS = 5 * 60 * 1000;
const DEBOUNCE_MS = 400;
const NO_REPLY: FollowUpVerdict = { expectsReply: false, dueDate: null, reason: "" };

// Une lecture par identite et par tranche de 5 minutes, partagee par les editeurs ouverts.
const configs = new Map<string, { at: number; promise: Promise<Config> }>();
function loadConfig(identityId: string | undefined): Promise<Config> {
	const key = identityId ?? "";
	const hit = configs.get(key);
	if (hit && Date.now() - hit.at < CONFIG_TTL_MS) return hit.promise;
	const promise = followUpComposeConfig(identityId);
	configs.set(key, { at: Date.now(), promise });
	promise.catch(() => configs.delete(key));
	return promise;
}

export default function FollowUpToggle({
	bodyText,
	initialForce,
	compose,
	identityId,
}: {
	bodyText: string;
	initialForce: FollowUpForce | null;
	compose: boolean;
	identityId?: string;
}) {
	const t = useK();
	const [config, setConfig] = useState<Config | null>(null);
	const [force, setForce] = useState<FollowUpForce | null>(initialForce);
	const [verdict, setVerdict] = useState<FollowUpVerdict>(NO_REPLY);
	const judged = useRef(false);
	const field = useRef<HTMLInputElement>(null);
	const mounted = useRef(false);

	// Un clic change le champ cache sans frappe : le meme evenement input qu'une frappe remonte au conteneur de
	// l'editeur (onInput), qui relit alors le formulaire et enregistre le brouillon. Rien au premier rendu.
	useEffect(() => {
		if (!mounted.current) {
			mounted.current = true;
			return;
		}
		field.current?.dispatchEvent(new Event("input", { bubbles: true }));
	}, [force]);

	useEffect(() => {
		let live = true;
		loadConfig(identityId)
			.then((c) => live && setConfig(c))
			.catch(() => live && setConfig({ enabled: false, llm: false, rules: [] }));
		return () => {
			live = false;
		};
	}, [identityId]);

	// Verdict recalcule 400 ms apres la derniere frappe (jamais a chaque touche : 50 regles apprises et 4 000
	// caracteres coutent environ 20 ms) ; le dernier etat reste affiche entre-temps. Le premier calcul, a l'arrivee
	// de la configuration, est immediat : un brouillon repris montre tout de suite son etat.
	useEffect(() => {
		if (!config) return;
		const run = () => {
			judged.current = true;
			setVerdict(detectFollowUp(bodyText.slice(0, FOLLOW_UP_TEXT_MAX), new Date(), { learned: config.rules }));
		};
		if (!judged.current) {
			run();
			return;
		}
		const timer = setTimeout(run, DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [bodyText, config]);

	const view = useMemo(
		() =>
			followUpToggleView({
				verdict,
				force,
				compose,
				llm: !!config?.llm,
				enabled: config?.enabled ?? true,
			}),
		[verdict, force, compose, config],
	);

	return (
		<>
			<input ref={field} type="hidden" name="followUpForce" value={force ?? ""} readOnly />
			{config ? (
				<Tooltip label={t(view.tip.en, view.tip.fr)} multiline w={280} withArrow fz="xs">
					<Button
						type="button"
						size="compact-sm"
						variant="light"
						color={view.tone}
						className="ml-1"
						aria-pressed={view.expected}
						leftSection={view.expected ? <Check size={14} /> : <IconX size={14} />}
						rightSection={view.forced ? <Pin size={12} aria-label={t("Forced", "Forcé")} /> : null}
						onClick={() => setForce(nextFollowUpForce({ expected: view.expected, force }))}
					>
						{t("Reply expected?", "Réponse attendue ?")}
					</Button>
				</Tooltip>
			) : null}
		</>
	);
}
