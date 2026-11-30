"use client";
// ss2i : bandeau de relance dans le fil ouvert (plan archive-apres-envoi.md, MT26) : « Relance le JJ/MM a 07:00 si
// personne ne repond » avec « Changer la date » (trois jours proposes plus une saisie libre) et « Annuler la
// relance » ; une fois le fil revenu en Inbox, « Pas de reponse depuis le JJ/MM ». Etat visible : bouton en
// attente, puis toast et rafraichissement du fil ; echec : le message reste a l'ecran et en toast.
import React, { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Loader, TextInput, Tooltip } from "@mantine/core";
import { BellRing, Check, MailQuestion } from "lucide-react";
import { toast } from "sonner";
import { useK, useNouvelle } from "@/components/k/ui-context";
import { cancelFollowUp, rescheduleFollowUp } from "@/lib/actions/follow-up";
import { followUpDayLabel } from "@common/follow-up";
import { FOLLOW_UP_FORCED_REASON, FOLLOW_UP_LEARNED_PREFIX } from "@common/follow-up-learn";
import { followUpPresets } from "@/lib/follow-up-presets";

export default function KFollowUpNotice({
	pending,
	noReplySince,
	className = "mx-4 mt-3 lg:mx-7",
}: {
	pending: { id: string; dueAt: string; sentAt: string; reason: string | null } | null;
	noReplySince: string | null;
	/** Marges du conteneur, au choix de l'appelant. */
	className?: string;
}) {
	const k = useK();
	// Les jetons --k-* n'existent que dans la nouvelle interface : couleurs Tailwind standard en classique.
	const nouvelle = useNouvelle();
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const [custom, setCustom] = useState("");
	// Action en cours : le jour demande (bouton du preset ou « custom ») ou « cancel ».
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [gone, setGone] = useState(false);
	const presets = useMemo(() => (open ? followUpPresets() : []), [open]);
	const shown = pending && !gone ? pending : null;
	const since = noReplySince && !Number.isNaN(new Date(noReplySince).getTime()) ? followUpDayLabel(noReplySince) : null;
	if (!shown && !since) return null;

	const fail = (msg: string) => {
		setError(msg);
		toast.error(msg, { position: "bottom-center" });
	};

	const reschedule = async (id: string, day: string, key: string) => {
		setBusy(key);
		setError(null);
		try {
			const res = await rescheduleFollowUp(id, day);
			if (!res.ok) {
				fail(
					res.error === "weekday"
						? k("Pick a weekday, Monday to Friday.", "Choisissez un jour du lundi au vendredi.")
						: res.error === "range"
							? k("The date must be in the future, within a year.", "La date doit être à venir, à un an au plus.")
							: res.error === "auth"
								? k("You are not signed in.", "Vous n'êtes pas connecté.")
								: res.error === "gone"
									? k("This follow-up is no longer pending.", "Cette relance n'est plus en attente.")
									: k("The update failed", "La mise à jour a échoué"),
				);
				return;
			}
			setOpen(false);
			toast.success(k(`Follow-up moved to ${followUpDayLabel(res.dueAt)}.`, `Relance déplacée au ${followUpDayLabel(res.dueAt)}.`), {
				position: "bottom-center",
			});
			router.refresh();
		} catch {
			fail(k("The update failed", "La mise à jour a échoué"));
		} finally {
			setBusy(null);
		}
	};

	const cancel = async (id: string) => {
		setBusy("cancel");
		setError(null);
		try {
			const res = await cancelFollowUp(id);
			if (!res.ok) {
				fail(
					res.error === "gone"
						? k("This follow-up is no longer pending.", "Cette relance n'est plus en attente.")
						: res.error === "auth"
							? k("You are not signed in.", "Vous n'êtes pas connecté.")
							: k("The update failed", "La mise à jour a échoué"),
				);
				return;
			}
			setGone(true);
			toast.success(k("Follow-up cancelled.", "Relance annulée."), { position: "bottom-center" });
			router.refresh();
		} catch {
			fail(k("The update failed", "La mise à jour a échoué"));
		} finally {
			setBusy(null);
		}
	};

	const button = `k-focus inline-flex h-7 items-center gap-1.5 px-2.5 text-[12.5px] font-medium disabled:opacity-50 ${
		nouvelle ? "rounded-k-sm text-k-accent hover:bg-k-accent-soft" : "rounded text-primary hover:bg-muted"
	}`;
	// Infobulle de la pastille : d'ou vient la relance (choix de l'utilisateur, regle apprise ou regle integree).
	const reason = shown?.reason ?? "";
	const tip =
		reason === FOLLOW_UP_FORCED_REASON
			? k("As you asked when sending.", "À votre demande, à l'envoi.")
			: reason.startsWith(FOLLOW_UP_LEARNED_PREFIX)
				? k(`Learned rule: ${reason.slice(FOLLOW_UP_LEARNED_PREFIX.length)}`, `Règle apprise : ${reason.slice(FOLLOW_UP_LEARNED_PREFIX.length)}`)
				: k(`Request detected: ${reason}`, `Demande détectée : ${reason}`);

	return (
		<div
			role="status"
			className={`${className} flex flex-col gap-1.5 px-3 py-2 text-[13px] ${
				nouvelle ? "rounded-k bg-k-accent-soft text-k-ink-2" : "rounded-md bg-blue-50 text-blue-900 dark:bg-blue-950/40 dark:text-blue-200"
			}`}
		>
			{shown && (
				<>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
						<BellRing className={`h-4 w-4 shrink-0 ${nouvelle ? "text-k-accent" : "text-blue-600 dark:text-blue-400"}`} />
						{/* Meme signal que le bouton « Reponse attendue ? » de l'editeur (vert, coche), avec sa raison. */}
						<Tooltip label={tip} multiline w={280} withArrow fz="xs">
							<Badge variant="light" color="green" tabIndex={0} leftSection={<Check size={12} />}>
								{k("Reply expected", "Réponse attendue")}
							</Badge>
						</Tooltip>
						<span className="min-w-0 flex-1">
							{k(
								`Follow-up on ${followUpDayLabel(shown.dueAt)} at 07:00 if nobody replies.`,
								`Relance le ${followUpDayLabel(shown.dueAt)} à 07:00 si personne ne répond.`,
							)}
							{error && <span className={`mt-0.5 block ${nouvelle ? "text-k-danger" : "text-destructive"}`}>{error}</span>}
						</span>
						<button type="button" onClick={() => setOpen((o) => !o)} disabled={busy !== null} aria-expanded={open} className={button}>
							{k("Change the date", "Changer la date")}
						</button>
						<button type="button" onClick={() => cancel(shown.id)} disabled={busy !== null} className={button}>
							{busy === "cancel" && <Loader size={12} color="gray" />}
							{k("Cancel the follow-up", "Annuler la relance")}
						</button>
					</div>
					{open && (
						<div className="flex flex-wrap items-end gap-x-2 gap-y-1.5 pl-7">
							{presets.map((p) => (
								<button key={p.key} type="button" onClick={() => reschedule(shown.id, p.day, p.day)} disabled={busy !== null} className={button}>
									{busy === p.day && <Loader size={12} color="gray" />}
									{k(p.en, p.fr)} ({followUpDayLabel(`${p.day}T12:00:00Z`)})
								</button>
							))}
							<TextInput
								size="xs"
								type="date"
								aria-label={k("Pick a day", "Choisir un jour")}
								min={presets[0]?.day}
								value={custom}
								onChange={(e) => setCustom(e.currentTarget.value)}
								disabled={busy !== null}
							/>
							<button
								type="button"
								onClick={() => reschedule(shown.id, custom, "custom")}
								disabled={busy !== null || !custom}
								className={button}
							>
								{busy === "custom" && <Loader size={12} color="gray" />}
								{k("Apply", "Valider")}
							</button>
						</div>
					)}
				</>
			)}
			{since && (
				<div className="flex items-center gap-x-3">
					<MailQuestion className={`h-4 w-4 shrink-0 ${nouvelle ? "text-k-accent" : "text-blue-600 dark:text-blue-400"}`} />
					<span>{k(`No reply since ${since}.`, `Pas de réponse depuis le ${since}.`)}</span>
				</div>
			)}
		</div>
	);
}
