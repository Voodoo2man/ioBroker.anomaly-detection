/** Identifies which model families require historical training. */
export interface BootstrapNeeds {
	/** Whether anomaly training must be bootstrapped. */
	anomaly: boolean;
	/** Whether predictive training must be bootstrapped. */
	predictive: boolean;
}

/** State values published for the anomaly bootstrap lifecycle. */
export interface AnomalyBootstrapStateUpdate {
	/** Machine-readable monitoring or training status. */
	status: string;
	/** Human-readable bootstrap progress or outcome. */
	bootstrapStatus: string;
}

export type AnomalyBootstrapPhase = "started" | "completed" | "failed";

/**
 * Derives anomaly status updates without changing predictive-only runs.
 *
 * @param needs Model families selected for historical training.
 * @param phase Current bootstrap lifecycle phase.
 * @param hasSufficientData Whether the anomaly model has enough samples.
 * @param autoStartMonitoring Whether completed training should enable monitoring.
 * @param importedSamples Number of imported historical samples.
 */
export function anomalyBootstrapStateUpdate(
	needs: BootstrapNeeds,
	phase: AnomalyBootstrapPhase,
	hasSufficientData: boolean,
	autoStartMonitoring = true,
	importedSamples = 0,
): AnomalyBootstrapStateUpdate | undefined {
	if (!needs.anomaly) {
		return undefined;
	}
	if (phase === "started") {
		return { status: "importingHistory", bootstrapStatus: "Importing historical data" };
	}
	if (phase === "completed") {
		return {
			status: hasSufficientData && autoStartMonitoring ? "monitoring" : "learning",
			bootstrapStatus: `Historical training completed (${importedSamples} samples)`,
		};
	}
	return {
		status: hasSufficientData ? "monitoring" : "learning",
		bootstrapStatus: "Insufficient historical data, continuing live learning",
	};
}

/**
 * Checks all prerequisites for predictive historical training.
 *
 * @param initialTrainingIsHistory Whether historical initialization is configured.
 * @param hasHistoryInstance Whether a history instance is available.
 * @param modelEnabled Whether forecasting is enabled for this source.
 * @param modelNeedsBootstrap Whether the forecast model needs initial training.
 */
export function shouldBootstrapPredictiveHistory(
	initialTrainingIsHistory: boolean,
	hasHistoryInstance: boolean,
	modelEnabled: boolean,
	modelNeedsBootstrap: boolean,
): boolean {
	return initialTrainingIsHistory && hasHistoryInstance && modelEnabled && modelNeedsBootstrap;
}

/**
 * Determines which models to bootstrap after a manual retrain request.
 *
 * @param initialTrainingIsHistory Whether historical initialization is configured.
 * @param hasHistoryInstance Whether a history instance is available.
 * @param predictiveEnabled Whether forecasting is enabled.
 * @param predictiveModelNeedsBootstrap Whether the predictive model needs historical training.
 */
export function manualRetrainBootstrapNeeds(
	initialTrainingIsHistory: boolean,
	hasHistoryInstance: boolean,
	predictiveEnabled: boolean,
	predictiveModelNeedsBootstrap: boolean,
): BootstrapNeeds {
	return {
		anomaly: true,
		predictive: shouldBootstrapPredictiveHistory(
			initialTrainingIsHistory,
			hasHistoryInstance,
			predictiveEnabled,
			predictiveModelNeedsBootstrap,
		),
	};
}
