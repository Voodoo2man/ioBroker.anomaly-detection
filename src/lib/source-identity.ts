import { createHash } from "node:crypto";

/**
 * The original ID formula is retained for existing installations and non-colliding sources.
 *
 * @param sourceId Original configured foreign state identifier.
 */
export function legacySourceId(sourceId: string): string {
	const normalized =
		sourceId
			.replace(/[^A-Za-z0-9_-]+/g, "_")
			.replace(/^_+|_+$/g, "")
			.slice(0, 48) || "source";
	const hash = [...sourceId]
		.reduce((value, character) => (value * 31 + character.charCodeAt(0)) >>> 0, 0)
		.toString(36);
	return `${normalized}_${hash}`;
}

function collisionSourceId(sourceId: string, attempt = 0): string {
	const suffix = createHash("sha256").update(sourceId).digest("hex").slice(0, 16);
	return `${legacySourceId(sourceId)}_${suffix}${attempt ? `_${attempt}` : ""}`;
}

/**
 * Recognize only the canonical legacy or explicitly collision-resolved generated IDs.
 *
 * @param sourceId Original configured foreign state identifier.
 * @param safeId Generated object identifier segment.
 */
export function isGeneratedSourceId(sourceId: string, safeId: string): boolean {
	const collisionId = collisionSourceId(sourceId);
	return (
		safeId === legacySourceId(sourceId) ||
		safeId === collisionId ||
		(safeId.startsWith(`${collisionId}_`) && /^\d+$/.test(safeId.slice(collisionId.length + 1)))
	);
}

/** Persisted device identity used to verify ownership. */
export interface SourceDeviceIdentity {
	/** Existing generated object ID segment. */
	safeId: string;
	/** Original source ID obtained from object metadata. */
	sourceId?: string;
}
interface OwnedSnapshot {
	configuredSourceId?: string;
	identityUnassigned?: boolean;
}

/**
 * Establish ownership before cleanup or model restoration. Conflicting legacy snapshots are moved by their provenance.
 *
 * @param configured Current configured source IDs.
 * @param devices Existing generated device identities.
 * @param models Previously persisted anomaly model snapshots.
 * @param predictive Previously persisted forecast snapshots.
 */
export function resolveSourceStorage<A extends OwnedSnapshot, P extends object>(
	configured: ReadonlySet<string>,
	devices: readonly SourceDeviceIdentity[],
	models: Readonly<Record<string, A>>,
	predictive: Readonly<Record<string, P>>,
): {
	ids: Map<string, string>;
	models: Record<string, A>;
	predictive: Record<string, P>;
	predictionCheckpoint: Record<string, P>;
	staleDeviceIds: string[];
} {
	const ids = new Map<string, string>();
	const reservations = new Map<string, string | undefined>();
	const deviceOwners = new Map<string, string>();
	const staleDeviceIds: string[] = [];
	const sortedSources = [...configured].sort();

	const explicitOwner = (data: object): string | undefined => {
		const configuredSource = (data as OwnedSnapshot).configuredSourceId;
		return typeof configuredSource === "string" ? configuredSource.trim() || undefined : undefined;
	};
	const unassigned = (data: object): boolean => (data as OwnedSnapshot).identityUnassigned === true;
	for (const device of devices) {
		const owner = device.sourceId?.trim();
		const recognized = owner && isGeneratedSourceId(owner, device.safeId) ? owner : undefined;
		reservations.set(device.safeId, recognized);
		if (recognized) {
			deviceOwners.set(device.safeId, recognized);
			if (!configured.has(recognized)) {
				staleDeviceIds.push(device.safeId);
			}
		}
	}
	const historicalSources = new Set([...sortedSources, ...deviceOwners.values()]);
	for (const snapshot of [...Object.values(models), ...Object.values(predictive)]) {
		const owner = !unassigned(snapshot) && explicitOwner(snapshot);
		if (owner) {
			historicalSources.add(owner);
		}
	}
	const configuredCandidates = (safeId: string): string[] =>
		[...historicalSources].filter(sourceId => isGeneratedSourceId(sourceId, safeId));
	const ambiguousModels = new Set<string>();
	const ambiguousPredictions = new Set<string>();
	const legacyOwner = (
		key: string,
		data: object,
		ambiguous: Set<string>,
		relatedOwner?: string,
	): string | undefined => {
		if (unassigned(data)) {
			return undefined;
		}
		const explicit = explicitOwner(data);
		if (explicit) {
			return explicit;
		}
		const candidates = new Set(
			[...configuredCandidates(key), deviceOwners.get(key), relatedOwner].filter(
				(candidate): candidate is string => !!candidate,
			),
		);
		if (candidates.size !== 1) {
			ambiguous.add(key);
			return undefined;
		}
		return [...candidates][0];
	};
	const modelOwner = (key: string, data: A): string | undefined =>
		legacyOwner(
			key,
			data,
			ambiguousModels,
			Object.hasOwn(predictive, key) && !unassigned(predictive[key]) ? explicitOwner(predictive[key]) : undefined,
		);
	const predictionOwner = (key: string, data: P): string | undefined =>
		legacyOwner(
			key,
			data,
			ambiguousPredictions,
			Object.hasOwn(models, key) && !unassigned(models[key]) ? explicitOwner(models[key]) : undefined,
		);
	for (const [key, data] of Object.entries(models)) {
		const owner = modelOwner(key, data);
		if (!reservations.has(key)) {
			reservations.set(key, owner);
		}
	}
	for (const [key, data] of Object.entries(predictive)) {
		const owner = predictionOwner(key, data);
		if (!reservations.has(key)) {
			reservations.set(key, owner);
		}
	}
	// Existing devices take precedence over a legacy model collision that may have overwritten the snapshot.
	for (const sourceId of sortedSources) {
		const candidates = [...reservations]
			.filter(([key, owner]) => owner === sourceId && isGeneratedSourceId(sourceId, key))
			.map(([key]) => key);
		const ownedDevices = candidates.filter(key => deviceOwners.get(key) === sourceId);
		const preferred = (ownedDevices.length ? ownedDevices : candidates).sort(
			(a, b) =>
				Number(b === legacySourceId(sourceId)) - Number(a === legacySourceId(sourceId)) || a.localeCompare(b),
		)[0];
		if (preferred) {
			ids.set(sourceId, preferred);
		}
	}
	for (const sourceId of sortedSources) {
		if (ids.has(sourceId)) {
			continue;
		}
		let key = legacySourceId(sourceId);
		if (reservations.has(key)) {
			let attempt = 0;
			do {
				key = collisionSourceId(sourceId, attempt++);
			} while (reservations.has(key));
		}
		reservations.set(key, sourceId);
		ids.set(sourceId, key);
	}
	function relocate<T extends object>(
		records: Readonly<Record<string, T>>,
		ownerOf: (key: string, data: T) => string | undefined,
		ambiguous: ReadonlySet<string>,
	): Record<string, T> {
		const result = Object.create(null) as Record<string, T>;
		// Prefer the snapshot with the selected persistent ID; do not overwrite a second snapshot.
		for (const [key, data] of Object.entries(records).sort(
			([ak, av], [bk, bv]) =>
				Number(ids.get(ownerOf(bk, bv) ?? "") === bk) - Number(ids.get(ownerOf(ak, av) ?? "") === ak),
		)) {
			const owner = ownerOf(key, data);
			if (owner && !configured.has(owner)) {
				continue;
			} // intentional removal of a configured source
			let destination = owner ? (ids.get(owner) ?? key) : key;
			if (Object.hasOwn(result, destination) && !Object.hasOwn(result, key) && ![...ids.values()].includes(key)) {
				destination = key;
			}
			const quarantine =
				ambiguous.has(key) ||
				(!owner && [...ids.values()].includes(destination)) ||
				(unassigned(data) && !key.startsWith("unassigned_"));
			if (quarantine || Object.hasOwn(result, destination)) {
				const suffix = createHash("sha256").update(key).digest("hex").slice(0, 16);
				let counter = 0;
				do {
					destination = `unassigned_${suffix}${counter ? `_${counter}` : ""}`;
					counter++;
				} while (
					Object.hasOwn(result, destination) ||
					[...ids.values()].includes(destination) ||
					Object.hasOwn(records, destination)
				);
			}
			result[destination] = quarantine
				? { ...data, identityUnassigned: true }
				: owner
					? { ...data, configuredSourceId: owner }
					: data;
		}
		return result;
	}
	return {
		ids,
		models: relocate(models, modelOwner, ambiguousModels),
		predictive: relocate(predictive, predictionOwner, ambiguousPredictions),
		// Stamp ownership without changing any key before the separately persisted anomaly migration.
		predictionCheckpoint: Object.fromEntries(
			Object.entries(predictive).map(([key, data]) => {
				const owner = predictionOwner(key, data);
				return [key, owner ? { ...data, configuredSourceId: owner } : { ...data, identityUnassigned: true }];
			}),
		),
		staleDeviceIds,
	};
}
