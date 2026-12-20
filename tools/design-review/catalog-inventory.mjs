// M-FE W01: the catalog states what the conformance scan actually found, in the
// categories the scan distinguishes, instead of a single reassuring "exceptions" count.
export function catalogInventorySummary(report){
  const summary=report.summary;
  const historical=report.inventoryReconciliation??[];
  const count=status=>historical.filter(item=>item.status===status).length;
  return {
    findings:summary.findings,
    ordinaryNativeActions:summary.ordinaryNativeActions,
    unreviewedNativeFields:summary.unreviewedNativeFields,
    ordinaryPending:summary.inventoryPendingOrdinaryActions,
    exceptions:summary.exceptionsMatched,
    exceptionsStale:summary.exceptionsUnmatched+summary.interactionExceptionsUnmatched,
    historicalPositions:historical.length,
    historicalAdoptionUnproved:count('source-changed-needs-adoption-proof'),
    historicalStillNative:count('pending-native-adoption'),
    sharedUses:summary.sharedControls,
  };
}
