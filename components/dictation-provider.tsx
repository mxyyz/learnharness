"use client";

import { useEffect, useRef, useState } from "react";
import { STT_PROVIDERS, type SttProviderId } from "@/src/core";
import { MenuShell } from "@/components/menu-shell";
import { useInteractionLayers } from "@/components/interaction-layers";
import { Hint } from "@/components/ui/hint";
import { SettingsMenuTrigger, SettingsRow } from "@/components/settings/controls";
import { useDictationActive } from "@/components/dictation-state";
import { useDictationLanguage } from "@/components/dictation-preference";
import { useDictationStatus } from "@/components/dictation-status";

/** The dictation provider pin row (custom STT endpoint change, task 5.1),
 *  mirroring the search-engine row: a collapsed menu (Automatic / the
 *  providers), the resolved provider's live reason line as the row hint,
 *  and per-provider availability marks. The pin composes the whole
 *  `{language, provider}` section through the shared dictation store — the
 *  section is replace-whole, so no writer may send a partial body. */
export function DictationProviderSetting({ deepgramKeyPresent, endpointConfigured }: {
	deepgramKeyPresent: boolean;
	endpointConfigured: boolean;
}) {
	const preference = useDictationLanguage();
	const { status } = useDictationStatus();
	const active = useDictationActive();
	const anyProvider = deepgramKeyPresent || endpointConfigured;
	return (
		<SettingsRow
			label="Provider"
			testid="row-dictation-provider"
			hint={status?.reason ?? undefined}
			dimmed={active || !anyProvider}
		>
			<DictationProviderPicker
				preference={preference}
				disabled={active || !anyProvider}
				deepgramKeyPresent={deepgramKeyPresent}
				endpointConfigured={endpointConfigured}
			/>
		</SettingsRow>
	);
}

type Preference = ReturnType<typeof useDictationLanguage>;

/** The pinned provider id's trigger label, or "Automatic" (the search
 *  row's empty label; unpinned = auto, Deepgram first). */
function pinLabel(pin: SttProviderId | undefined): string {
	return STT_PROVIDERS.find(({ id }) => id === pin)?.label ?? "Automatic";
}

function DictationProviderPicker({ preference, disabled, deepgramKeyPresent, endpointConfigured }: {
	preference: Preference;
	disabled: boolean;
	deepgramKeyPresent: boolean;
	endpointConfigured: boolean;
}) {
	const { provider, saving, error, load, savePin } = preference;
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const interactions = useInteractionLayers();

	useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			const popup = interactions.getTopLayer();
			if (popup?.kind !== "popup" || popup.anchorRef?.current !== triggerRef.current || !interactions.isElementEligible(popup.rootRef.current)) return;
			const target = event.target as Element;
			if (target instanceof Element && target.closest('[data-testid="dictation-provider-menu"]')) return;
			if (!triggerRef.current?.contains(target)) setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, interactions]);

	const pick = async (pin: SttProviderId | null) => {
		if (disabled || saving || preference.language === undefined) return;
		if (await savePin(pin)) {
			setOpen(false);
			if (interactions.isElementEligible(triggerRef.current) || interactions.isPopupOrigin(triggerRef.current)) triggerRef.current?.focus();
		}
	};

	/** The search menu's mark discipline, honestly worded (owner follow-up,
	 *  2026-12-14): the marks say CONFIGURED — they only reflect what is
	 *  stored, never reachability; the endpoint editor's Test button is the
	 *  reachability truth. */
	const mark = (id: SttProviderId) => {
		const live = id === "deepgram" ? deepgramKeyPresent : endpointConfigured;
		return live ? "✓ configured" : "· not configured";
	};

	return <>
		<Hint label={error ?? `Dictation provider: ${pinLabel(provider)}`} side="top">
			<SettingsMenuTrigger
				ref={triggerRef}
				value={pinLabel(provider)}
				data-testid="dictation-provider"
				aria-label={`Dictation provider: ${pinLabel(provider)}`}
				aria-expanded={open && !disabled}
				disabled={disabled || saving}
				onClick={() => {
					setOpen((value) => !value);
					if (preference.language === undefined) void load().catch(() => {});
				}}
				className="min-w-20 max-w-[65%]"
			/>
		</Hint>
		{open && !disabled && <MenuShell
			anchorRef={triggerRef}
			testid="dictation-provider-menu"
			onClose={(reason) => { setOpen(false); if (reason === "escape") triggerRef.current?.focus(); return "closed"; }}
			preferredSide="down"
			menuClass="flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-0.5 rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
		>
			{error && <div role="alert" className="mb-1.5 text-destructive">{error}</div>}
			<button
				type="button"
				data-testid="dictation-provider-auto"
				onClick={() => void pick(null)}
				className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted ${
					provider === undefined ? "bg-muted/60 text-card-foreground" : "text-card-foreground"
				}`}
			>
				<span>Automatic</span>
				<span className="text-muted-foreground">{provider === undefined && <span aria-hidden>✓</span>}</span>
			</button>
			{STT_PROVIDERS.map(({ id, label }) => (
				<button
					key={id}
					type="button"
					data-testid={`dictation-provider-${id}`}
					onClick={() => void pick(id)}
					className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted ${
						provider === id ? "bg-muted/60 text-card-foreground" : "text-card-foreground"
					}`}
				>
					<span>{label}</span>
					<span className="text-muted-foreground">{mark(id)}</span>
				</button>
			))}
		</MenuShell>}
	</>;
}
