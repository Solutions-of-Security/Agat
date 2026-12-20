// The migration gate and the coordinator both validate the same cell.
// Only the identity of the bucket is needed for this PostgreSQL check.
export const REGION_LOSS_LOCK_ID = 867_530_906;
export const POSTGRES_CELL_MARKER = `
  SELECT c.active_region, c.residency_domain, c.write_epoch, c.activation_id,
    a.status AS activation_status, a.target_region, a.residency_domain AS activation_residency_domain,
    a.write_epoch AS activation_write_epoch, a.target_bucket,
    EXISTS (SELECT 1 FROM region_loss_dr_activations) AS has_activations
  FROM agat_cell_runtime c
  LEFT JOIN region_loss_dr_activations a ON a.id = c.activation_id
  WHERE c.id = 'current'`;

type CellConfig = {
  region: string;
  residencyDomain: string;
  regionLossDrWriteEpoch: number;
  regionLossDrActivationId: string;
  recoveryBucket: string | null;
};

export function validatePostgresCell(marker: Record<string, unknown> | undefined, config: CellConfig): void {
  if (!marker) throw new Error("PostgreSQL cell runtime marker отсутствует");
  if (marker.active_region !== config.region || marker.residency_domain !== config.residencyDomain) {
    throw new Error("PostgreSQL cell runtime marker не совпадает с configured region/residency");
  }
  const writeEpoch = Number(marker.write_epoch);
  if (writeEpoch !== config.regionLossDrWriteEpoch) {
    throw new Error("PostgreSQL cell write epoch не совпадает с configured region-loss DR epoch");
  }
  const activationId = typeof marker.activation_id === "string" ? marker.activation_id : "";
  if (!activationId) {
    if (config.regionLossDrActivationId || writeEpoch !== 1 || marker.has_activations !== false) {
      throw new Error("Primary cell marker не допускает region-loss DR activation config");
    }
    return;
  }
  if (!config.regionLossDrActivationId || activationId !== config.regionLossDrActivationId) {
    throw new Error("Region-loss recovered cell требует exact activation ID");
  }
  if (marker.activation_status !== "active"
    || marker.target_region !== config.region
    || marker.activation_residency_domain !== config.residencyDomain
    || Number(marker.activation_write_epoch) !== writeEpoch) {
    throw new Error("Region-loss DR activation marker повреждён или superseded");
  }
  if (!config.recoveryBucket) {
    throw new Error("Recovered cell требует S3 Artifact Store из DR activation");
  }
  if (marker.target_bucket !== config.recoveryBucket) {
    throw new Error("Recovered cell настроена на object bucket, не совпадающий с DR activation");
  }
}
