"use client";
import { useState } from "react";
import { Badge, Button } from "@mantine/core";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import SectionCard from "@/components/mailbox/settings/settings-section-card";
import {
	activateFollowUpRule,
	deactivateFollowUpRule,
	deleteFollowUpCase,
} from "@/lib/actions/follow-up-cases";
import { followUpDayLabel } from "@common/follow-up";
import { useK } from "@/components/k/ui-context";

type FollowUpCase = {
	id: string;
	kind: string;
	excerpt: string;
	builtinReason: string | null;
	llmState: string;
	explanation: string | null;
	rulePattern: string | null;
	ruleLang: string | null;
	ruleState: string;
	ruleNote: string | null;
	createdAt: string;
};

type LearnedRule = { id: string; pattern: string; lang: "fr" | "en"; createdAt: string; mine: boolean };

// ss2i : cas ou l'utilisateur a corrige le bouton « Reponse attendue ? » (demande manquee, faux positif) et
// regles apprises du workspace (docs/plans/archive-apres-envoi.md, MT41). Une action a la fois par ligne : la cle
// `action:id` est celle du bouton qui tourne.
export default function SettingsFollowUpCases({ cases, rules }: { cases: FollowUpCase[]; rules: LearnedRule[] }) {
	const router = useRouter();
	const k = useK();
	const [busy, setBusy] = useState<string | null>(null);

	// Codes rendus par lib/actions/follow-up-cases.ts ; « failed » et tout code inconnu : pas de precision.
	const errorLabel = (code?: string) => {
		if (code === "auth") return k("You are not signed in.", "Vous n'êtes pas connecté.");
		if (code === "invalid") return k("The rule pattern is invalid.", "Le motif de la règle est invalide.");
		if (code === "not-review") return k("This rule is no longer pending review.", "La règle n'est plus à revoir.");
		if (code === "not-active") return k("This rule is no longer active.", "La règle n'est plus active.");
		if (code === "not-found") return k("This case no longer exists.", "Ce cas n'existe plus.");
		return "";
	};

	const run = async (
		key: string,
		action: () => Promise<{ ok: boolean; error?: string }>,
		done: string,
		failed: string,
	) => {
		setBusy(key);
		try {
			const r = await action();
			if (!r.ok) {
				const why = errorLabel(r.error);
				toast.error(why ? `${failed} (${why})` : failed);
				return;
			}
			toast.success(done);
			router.refresh();
		} catch {
			toast.error(failed);
		} finally {
			setBusy(null);
		}
	};

	const noteLabel = (note: string | null) => {
		if (!note) return "";
		if (note === "no-match") return k("does not match this message", "ne déclenche pas sur ce message");
		if (note.startsWith("negative:")) {
			const x = note.slice("negative:".length);
			return k(`also matches: ${x}`, `déclenche aussi sur : ${x}`);
		}
		if (note === "disabled") return k("disabled", "désactivée");
		if (note === "false-positive") return k("disabled after a false positive", "désactivée après un faux positif");
		return note;
	};

	const kindLabel = (c: FollowUpCase) =>
		c.kind === "false-positive"
			? k(`False positive: ${c.builtinReason ?? ""}`, `Faux positif : ${c.builtinReason ?? ""}`)
			: k("Missed request", "Demande manquée");

	const empty = (
		<p className="text-sm text-neutral-600 dark:text-neutral-400">{k("No case yet.", "Aucun cas pour l'instant.")}</p>
	);

	return (
		<SectionCard
			title={k("Undetected cases", "Cas non détectés")}
			description={k(
				'Messages where you corrected the "Reply expected?" button.',
				"Messages où vous avez corrigé le bouton « Réponse attendue ? ».",
			)}
		>
			{!cases.length ? (
				empty
			) : (
				<ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
					{cases.map((c) => (
						<li key={c.id} className="flex items-start justify-between gap-3 py-3">
							<div className="min-w-0 space-y-1 text-sm">
								<div className="flex flex-wrap items-center gap-2">
									<span className="text-xs text-neutral-500">{followUpDayLabel(c.createdAt)}</span>
									<Badge size="sm" variant="light" color={c.kind === "false-positive" ? "orange" : "gray"}>
										{kindLabel(c)}
									</Badge>
									{c.ruleState === "active" && (
										<Badge size="sm" variant="light" color="green">
											{k("Active rule", "Règle active")}
										</Badge>
									)}
									{c.ruleState === "review" && (
										<Badge size="sm" variant="light" color="yellow">
											{k("To review", "À revoir")}
											{c.ruleNote ? ` : ${noteLabel(c.ruleNote)}` : ""}
										</Badge>
									)}
									{(c.llmState === "todo" || c.llmState === "running") && (
										<Badge size="sm" variant="light" color="blue">
											{k("Analysis pending", "Analyse en attente")}
										</Badge>
									)}
									{c.llmState === "failed" && (
										<Badge size="sm" variant="light" color="red">
											{k("Analysis unavailable", "Analyse indisponible")}
										</Badge>
									)}
								</div>
								<p className="whitespace-pre-line break-words text-neutral-800 dark:text-neutral-200">{c.excerpt}</p>
								{c.explanation && <p className="text-neutral-600 dark:text-neutral-400">{c.explanation}</p>}
								{c.rulePattern && <code className="block break-words font-mono text-xs">{c.rulePattern}</code>}
							</div>
							<div className="flex shrink-0 gap-2">
								{c.ruleState === "review" && (
									<Button
										size="compact-xs"
										variant="light"
										loading={busy === `activate:${c.id}`}
										disabled={busy !== null}
										onClick={() =>
											run(
												`activate:${c.id}`,
												() => activateFollowUpRule(c.id),
												k("Rule activated.", "Règle activée."),
												k("Could not activate the rule", "Impossible d'activer la règle"),
											)
										}
									>
										{k("Activate", "Activer")}
									</Button>
								)}
								<Button
									size="compact-xs"
									variant="light"
									color="red"
									loading={busy === `delete:${c.id}`}
									disabled={busy !== null}
									onClick={() =>
										run(
											`delete:${c.id}`,
											() => deleteFollowUpCase(c.id),
											k("Case deleted.", "Cas supprimé."),
											k("Could not delete the case", "Impossible de supprimer le cas"),
										)
									}
								>
									{k("Delete", "Supprimer")}
								</Button>
							</div>
						</li>
					))}
				</ul>
			)}
			<h3 className="mt-6 text-sm font-semibold">{k("Learned rules of the workspace", "Règles apprises du workspace")}</h3>
			{!rules.length ? (
				<div className="mt-2">{empty}</div>
			) : (
				<ul className="mt-2 divide-y divide-neutral-200 dark:divide-neutral-800">
					{rules.map((r) => (
						<li key={r.id} className="flex items-center justify-between gap-3 py-2">
							<div className="flex min-w-0 items-center gap-2 text-sm">
								<code className="break-words font-mono text-xs">{r.pattern}</code>
								<Badge size="sm" variant="light" color="gray">
									{r.lang.toUpperCase()}
								</Badge>
								<span className="text-xs text-neutral-500">{followUpDayLabel(r.createdAt)}</span>
							</div>
							<Button
								size="compact-xs"
								variant="light"
								loading={busy === `disable:${r.id}`}
								disabled={busy !== null}
								onClick={() =>
									run(
										`disable:${r.id}`,
										() => deactivateFollowUpRule(r.id),
										k("Rule disabled.", "Règle désactivée."),
										k("Could not disable the rule", "Impossible de désactiver la règle"),
									)
								}
							>
								{k("Disable", "Désactiver")}
							</Button>
						</li>
					))}
				</ul>
			)}
		</SectionCard>
	);
}
