import { createContextPart } from "./context-value";

/**
 * Only acknowledged values with good (or omitted legacy) quality are authoritative.
 *
 * @param state State to validate.
 */
export function hasGoodStateQuality(state: ioBroker.State | null | undefined): state is ioBroker.State {
	return state?.ack === true && (state.q === undefined || state.q === 0);
}

/**
 * Missing or invalid observations must not be used for learning.
 *
 * @param state Measurement to validate.
 */
export function isMeasuredNumber(state: ioBroker.State | null | undefined): state is ioBroker.State & { val: number } {
	return hasGoodStateQuality(state) && typeof state.val === "number" && Number.isFinite(state.val);
}

/** Event and snapshot ordering for a bounded set of configured foreign state IDs. */
export class OrderedStateInputs {
	private readonly entries = new Map<string, { revision: number; timestamp?: number; deleted: boolean }>();

	/**
	 * Capture before awaiting a snapshot, so a newer event cannot be replaced by that snapshot.
	 *
	 * @param id Foreign state identifier.
	 */
	public revision(id: string): number {
		return this.entries.get(id)?.revision ?? 0;
	}

	/**
	 * Ignore unacknowledged writes, reject older observations, honor deletion in arrival order.
	 *
	 * @param id Foreign state identifier.
	 * @param state Incoming observation or missing state.
	 * @param snapshotRevision Revision captured before reading a snapshot.
	 * @param isDeletion Whether a missing observation represents an actual deletion.
	 */
	public accept(
		id: string,
		state: ioBroker.State | null | undefined,
		snapshotRevision?: number,
		isDeletion = state == null,
	): boolean {
		const previous = this.entries.get(id);
		if (snapshotRevision !== undefined && snapshotRevision !== (previous?.revision ?? 0)) {
			return false;
		}
		if (state && state.ack !== true) {
			return false;
		}
		const timestamp = typeof state?.ts === "number" && Number.isFinite(state.ts) ? state.ts : undefined;
		if (
			timestamp !== undefined &&
			previous?.timestamp !== undefined &&
			(timestamp < previous.timestamp || (previous.deleted && timestamp === previous.timestamp))
		) {
			return false;
		}
		this.entries.set(id, {
			revision: (previous?.revision ?? 0) + 1,
			timestamp: timestamp ?? previous?.timestamp,
			deleted: isDeletion,
		});
		return true;
	}
}

/**
 * Context values have the same acknowledgement and quality requirements as source values.
 *
 * @param id Foreign context state identifier.
 * @param state Incoming context observation.
 */
export function contextValue(id: string, state: ioBroker.State | null | undefined): ioBroker.StateValue | undefined {
	return hasGoodStateQuality(state) && createContextPart(id, state.val) !== undefined ? state.val : undefined;
}

/**
 * Retrain commands are accepted only from this instance's exact generated state path.
 *
 * @param namespace Current adapter instance namespace.
 * @param id Full incoming state identifier.
 */
export function ownRetrainSourceId(namespace: string, id: string): string | undefined {
	const prefix = `${namespace}.sources.`;
	return id.startsWith(prefix) ? /^([^.]+)\.retrain$/.exec(id.slice(prefix.length))?.[1] : undefined;
}

/**
 * Cached observations only; a Health request never performs an external read.
 *
 * @param missing Known missing sources and first missing timestamps.
 * @param ids Source identifiers mapped to generated object IDs.
 * @param namespace Current adapter instance namespace.
 * @param now Current timestamp for duration checks.
 */
export function missingSourceHealthFindings(
	missing: ReadonlyMap<string, number>,
	ids: ReadonlyMap<string, string>,
	namespace: string,
	now: number,
): Array<{
	check: "configuredSourceMissing";
	severity: "warning";
	lens: "config";
	subject: string;
	title: { en: string; de: string };
	message: { en: string; de: string };
}> {
	return [...missing].flatMap(([id, since]) => {
		const safeId = ids.get(id);
		if (!safeId || now - since < 60_000) {
			return [];
		}
		return [
			{
				check: "configuredSourceMissing",
				severity: "warning",
				lens: "config",
				subject: `${namespace}.sources.${safeId}`,
				title: { en: "Configured source unavailable", de: "Konfigurierte Quelle nicht verfügbar" },
				message: {
					en: "A configured numerical source has no state. Check the source selection and the providing adapter.",
					de: "Eine konfigurierte numerische Quelle hat keinen Datenpunktwert. Prüfe die Quellenauswahl und den bereitstellenden Adapter.",
				},
			},
		];
	});
}
